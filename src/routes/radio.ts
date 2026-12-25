import { Hono } from "hono";
import { env } from "../config/env.ts";
import { getAssetUrl, resolveSongLinks } from "../lib/cdn.ts";
import { formatSong } from "../lib/formatters.ts";
import { prisma } from "../lib/prisma.ts";
import { defaultSongInclude } from "./home.ts";

export const radioRouter = new Hono();

/**
 * GET /api/v1/radio/state
 * Returns current live radio streaming state
 */
radioRouter.get("/state", async (c) => {
  try {
    const nowMs = Date.now();
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

    const playlist = await prisma.radioPlaylist.findFirst({
      include: {
        tracks: {
          include: {
            song: {
              select: {
                id: true,
                slug: true,
                title: true,
                titleEn: true,
                artist: true,
                artistEn: true,
                coverArt: true,
                uri: true,
                filename: true,
                duration: true,
                lyrics: true,
                syncedLyrics: true,
                links: true,
                artists: true,
              },
            },
          },
          orderBy: {
            order: "asc",
          },
        },
      },
      orderBy: {
        date: "desc",
      },
    });

    if (!playlist) {
      return c.json({
        success: false,
        message: "رادیو خاموش است",
        code: "NO_PLAYLIST",
      });
    }

    const elapsedTime = Math.floor(
      (nowMs - playlist.startTime.getTime()) / 1000
    );

    if (elapsedTime < 0) {
      return c.json({
        success: false,
        message: "رادیو هنوز شروع نشده است",
        code: "NOT_STARTED_YET",
        startTime: playlist.startTime.toISOString(),
      });
    }

    if (elapsedTime >= playlist.totalDuration) {
      return c.json({
        success: false,
        message: "رادیو خاموش است",
        code: "PLAYLIST_ENDED",
      });
    }

    const currentTrackIndex = playlist.tracks.findIndex(
      (track) =>
        elapsedTime >= track.startOffset &&
        elapsedTime < track.startOffset + track.duration
    );

    if (currentTrackIndex === -1) {
      return c.json({
        success: false,
        message: "آهنگی در حال پخش نیست",
        code: "NO_ACTIVE_TRACK",
      });
    }

    const currentTrack = playlist.tracks[currentTrackIndex];
    const trackPosition = elapsedTime - currentTrack.startOffset;
    const nextTrack = playlist.tracks[currentTrackIndex + 1]?.song || null;

    return c.json({
      success: true,
      data: {
        serverTime: nowMs,
        elapsedTime,
        totalDuration: playlist.totalDuration,
        currentTrack: {
          ...currentTrack.song,
          coverArt: getAssetUrl(currentTrack.song.coverArt),
          uri: getAssetUrl(currentTrack.song.uri),
          links: resolveSongLinks(currentTrack.song.links as any),
          position: trackPosition,
          filename: currentTrack.song.filename,
        },
        nextTrack: nextTrack
          ? {
              ...nextTrack,
              coverArt: getAssetUrl(nextTrack.coverArt),
              uri: getAssetUrl(nextTrack.uri),
              links: resolveSongLinks(nextTrack.links as any),
            }
          : null,
        playlistId: playlist.id,
        timeZone,
      },
    });
  } catch (error) {
    console.error("Error fetching radio state:", error);
    return c.json({ success: false, message: "خطای سرور" }, 500);
  }
});

/**
 * GET /api/v1/radio/playlist/today
 * Returns today's full radio playlist with all tracks and their offsets for offline/local caching.
 */
radioRouter.get("/playlist/today", async (c) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const playlist = await prisma.radioPlaylist.findFirst({
      where: {
        date: {
          gte: today,
          lt: new Date(today.getTime() + 24 * 60 * 60 * 1000),
        },
      },
      include: {
        tracks: {
          orderBy: { order: "asc" },
          include: {
            song: {
              include: defaultSongInclude,
            },
          },
        },
      },
    });

    if (!playlist) {
      return c.json({ success: false, message: "پلی لیست پیدا نشد" }, 404);
    }

    return c.json({
      success: true,
      data: {
        id: playlist.id,
        date: playlist.date.toISOString(),
        startTime: playlist.startTime.toISOString(),
        totalDuration: playlist.totalDuration,
        serverTime: Date.now(),
        tracks: playlist.tracks.map((t) => ({
          id: t.id,
          playlistId: t.playlistId,
          songId: t.songId,
          order: t.order,
          duration: t.duration,
          startOffset: t.startOffset,
          song: {
            ...formatSong(t.song),
            albumName: t.song.albumName,
          },
        })),
      },
    });
  } catch (error) {
    console.error("Error fetching today's full radio playlist:", error);
    return c.json({ success: false, message: "خطای سرور" }, 500);
  }
});

/**
 * GET /api/v1/radio/history/today
 * Returns today's radio playlist with tracks played up to the current elapsed time
 * Supports optional pagination (?page=1&limit=20&search=...) for fast mobile loading.
 */
radioRouter.get("/history/today", async (c) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const playlistData = await prisma.radioPlaylist.findFirst({
      where: {
        date: {
          gte: today,
          lt: new Date(today.getTime() + 24 * 60 * 60 * 1000),
        },
      },
    });

    if (!playlistData) {
      return c.json({ success: false, message: "پلی لیست پیدا نشد" }, 404);
    }

    const now = new Date();
    const elapsedTime = Math.floor(
      (now.getTime() - playlistData.startTime.getTime()) / 1000
    );

    const pageParam = c.req.query("page");
    const limitParam = c.req.query("limit");
    const search = (c.req.query("search") || "").trim();
    const isPaginated =
      pageParam !== undefined || limitParam !== undefined || search.length > 0;

    const trackWhere: any = {
      playlistId: playlistData.id,
      startOffset: { lte: elapsedTime },
    };

    if (search) {
      trackWhere.song = {
        OR: [
          { title: { contains: search, mode: "insensitive" } },
          { titleEn: { contains: search, mode: "insensitive" } },
          { artist: { contains: search, mode: "insensitive" } },
          { artistEn: { contains: search, mode: "insensitive" } },
        ],
      };
    }

    const mapTrack = (t: any) => ({
      ...t,
      song: {
        ...t.song,
        coverArt: getAssetUrl(t.song.coverArt),
        uri: getAssetUrl(t.song.uri),
        artists: t.song.artists.map((a: any) => ({
          ...a,
          image: getAssetUrl(a.image),
        })),
        links: resolveSongLinks(t.song.links as any),
      },
    });

    if (isPaginated) {
      const page = Math.max(1, parseInt(pageParam || "1", 10) || 1);
      const limit = Math.min(
        100,
        Math.max(1, parseInt(limitParam || "20", 10) || 20)
      );
      const skip = (page - 1) * limit;

      const [total, tracks] = await Promise.all([
        prisma.radioTrack.count({ where: trackWhere }),
        prisma.radioTrack.findMany({
          where: trackWhere,
          skip,
          take: limit,
          orderBy: { order: "desc" },
          include: {
            song: {
              include: {
                artists: true,
              },
            },
          },
        }),
      ]);

      return c.json({
        success: true,
        data: {
          ...playlistData,
          tracks: tracks.map(mapTrack),
        },
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      });
    }

    const filteredTracks = await prisma.radioTrack.findMany({
      where: trackWhere,
      orderBy: { order: "asc" },
      include: {
        song: {
          include: {
            artists: true,
          },
        },
      },
    });

    return c.json({
      success: true,
      data: {
        ...playlistData,
        tracks: filteredTracks.map(mapTrack),
      },
    });
  } catch (error) {
    console.error("Error fetching today playlist:", error);
    return c.json({ success: false, message: "خطای سرور" }, 500);
  }
});

/**
 * GET /api/v1/radio/playlists
 * Historic radio playlists list.
 */
radioRouter.get("/playlists", async (c) => {
  const page = Math.max(1, parseInt(c.req.query("page") || "1", 10));
  const limit = Math.min(
    100,
    Math.max(1, parseInt(c.req.query("limit") || "20", 10))
  );
  const skip = (page - 1) * limit;

  const [total, playlists] = await Promise.all([
    prisma.radioPlaylist.count(),
    prisma.radioPlaylist.findMany({
      skip,
      take: limit,
      orderBy: { date: "desc" },
      include: {
        _count: {
          select: { tracks: true },
        },
      },
    }),
  ]);

  return c.json({
    success: true,
    data: playlists.map((p) => ({
      id: p.id,
      date: p.date.toISOString(),
      startTime: p.startTime.toISOString(),
      totalDuration: p.totalDuration,
      trackCount: p._count.tracks,
      createdAt: p.createdAt.getTime(),
    })),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  });
});

/**
 * GET /api/v1/radio/playlists/:id
 * Specific radio playlist tracks.
 */
radioRouter.get("/playlists/:id", async (c) => {
  const id = c.req.param("id");

  const playlist = await prisma.radioPlaylist.findUnique({
    where: { id },
    include: {
      tracks: {
        orderBy: { order: "asc" },
        include: {
          song: {
            include: defaultSongInclude,
          },
        },
      },
    },
  });

  if (!playlist) {
    return c.json({ success: false, message: "پلی‌لیست رادیو یافت نشد." }, 404);
  }

  return c.json({
    success: true,
    data: {
      id: playlist.id,
      date: playlist.date.toISOString(),
      startTime: playlist.startTime.toISOString(),
      totalDuration: playlist.totalDuration,
      createdAt: playlist.createdAt.getTime(),
      updatedAt: playlist.updatedAt.getTime(),
      tracks: playlist.tracks.map((t) => ({
        id: t.id,
        playlistId: t.playlistId,
        songId: t.songId,
        order: t.order,
        duration: t.duration,
        startOffset: t.startOffset,
        song: {
          ...formatSong(t.song),
          albumName: t.song.albumName,
        },
      })),
    },
  });
});

/**
 * POST & GET /api/v1/radio/generateRadio
 * POST & GET /api/v1/radio/generate
 *
 * Generates a 24-hour randomized radio playlist.
 * Query Parameters:
 *   - replace: if "yes" or "true", regenerates TODAY's playlist instead of tomorrow's.
 *   - password: (optional in query, or passed in JSON body / Authorization header)
 */
const handleGenerateRadio = async (c: any) => {
  try {
    const replaceParam = c.req.query("replace");
    let isReplace =
      replaceParam === "yes" || replaceParam === "true" || replaceParam === "1";

    let password = c.req.query("password");

    if (!password && c.req.method === "POST") {
      try {
        const body = await c.req.json();
        if (body) {
          if (body.password) password = body.password;
          if (body.replace !== undefined && !replaceParam) {
            isReplace = body.replace === true || body.replace === "yes";
          }
        }
      } catch {
        // body might not be JSON or empty
      }
    }

    if (!password) {
      const authHeader = c.req.header("Authorization");
      if (authHeader) {
        password = authHeader.replace(/^Bearer\s+/i, "");
      }
    }

    if (!password) {
      password = c.req.header("x-radio-password");
    }

    if (!env.RADIO_PASSWORD || password !== env.RADIO_PASSWORD) {
      return c.json({ success: false, message: "رمز عبور اشتباه است" }, 401);
    }

    // Determine target date:
    // If replace=yes: Today at 00:00:00 local time
    // Default: Tomorrow at 00:00:00 local time
    const targetDate = new Date();
    if (isReplace) {
      targetDate.setHours(0, 0, 0, 0);
    } else {
      targetDate.setDate(targetDate.getDate() + 1);
      targetDate.setHours(0, 0, 0, 0);
    }

    // Fetch active songs
    const activeSongs = await prisma.song.findMany({
      where: {
        isActive: true,
        isDisabled: false,
      },
      select: {
        id: true,
        duration: true,
      },
    });

    if (activeSongs.length === 0) {
      return c.json(
        { success: false, message: "هیچ آهنگ فعالی یافت نشد" },
        400
      );
    }

    // Shuffle songs (Fisher-Yates)
    const shuffledSongs = [...activeSongs];
    for (let i = shuffledSongs.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffledSongs[i], shuffledSongs[j]] = [
        shuffledSongs[j],
        shuffledSongs[i],
      ];
    }

    let totalDuration = 0;
    const tracksToCreate: {
      songId: string;
      order: number;
      duration: number;
      startOffset: number;
    }[] = [];

    for (let i = 0; i < shuffledSongs.length; i++) {
      const song = shuffledSongs[i];
      tracksToCreate.push({
        songId: song.id,
        order: i,
        duration: song.duration,
        startOffset: totalDuration,
      });
      totalDuration += song.duration;

      // Stop once we exceed 24 hours (86,400 seconds)
      if (totalDuration >= 86400) break;
    }

    // Delete existing playlist for that date if any
    const dayStart = new Date(targetDate);
    dayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

    await prisma.radioPlaylist.deleteMany({
      where: {
        OR: [
          { date: targetDate },
          {
            date: {
              gte: dayStart,
              lt: dayEnd,
            },
          },
        ],
      },
    });

    // Cleanup playlists older than 5 days
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 5);
    cutoff.setHours(0, 0, 0, 0);

    await prisma.radioPlaylist.deleteMany({
      where: {
        date: {
          lt: cutoff,
        },
      },
    });

    // Create new playlist
    const playlist = await prisma.radioPlaylist.create({
      data: {
        date: targetDate,
        startTime: targetDate,
        totalDuration,
        tracks: {
          create: tracksToCreate.map((track) => ({
            songId: track.songId,
            order: track.order,
            duration: track.duration,
            startOffset: track.startOffset,
          })),
        },
      },
      include: {
        tracks: {
          orderBy: {
            order: "asc",
          },
        },
      },
    });

    return c.json({
      success: true,
      message: isReplace
        ? `لیست پخش رادیو برای تاریخ امروز ${
            targetDate.toISOString().split("T")[0]
          } مجدداً ایجاد و جایگزین شد`
        : `لیست پخش رادیو برای تاریخ فردا ${
            targetDate.toISOString().split("T")[0]
          } ایجاد شد`,
      data: {
        id: playlist.id,
        date: playlist.date,
        startTime: playlist.startTime,
        isReplaced: isReplace,
        trackCount: playlist.tracks.length,
        totalDuration: playlist.totalDuration,
      },
    });
  } catch (error) {
    console.error("Error generating radio:", error);
    return c.json({ success: false, message: "خطای سرور" }, 500);
  }
};

radioRouter.post("/generateRadio", handleGenerateRadio);
radioRouter.post("/generate", handleGenerateRadio);
radioRouter.get("/generateRadio", handleGenerateRadio);
radioRouter.get("/generate", handleGenerateRadio);
