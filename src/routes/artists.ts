import { Hono } from "hono";
import { prisma } from "../lib/prisma.ts";
import { formatArtist, formatSong, formatAlbum } from "../lib/formatters.ts";
import { authMiddleware, optionalAuthMiddleware } from "../middleware/auth.ts";
import { defaultSongInclude } from "./home.ts";

export const artistsRouter = new Hono();

/**
 * GET /api/v1/artists
 * Returns all artists with optional sorting. If the authenticated user is an artist
 * and ?all=true / ?scope=all is not passed, returns their own artist record.
 */
artistsRouter.get("/", optionalAuthMiddleware, async (c) => {
  const user = c.get("user");
  const page = Math.max(1, parseInt(c.req.query("page") || "1", 10));
  const limit = Math.min(
    100,
    Math.max(1, parseInt(c.req.query("limit") || "50", 10))
  );
  const includeAll =
    c.req.query("all") === "true" || c.req.query("scope") === "all";
  const sortBy = c.req.query("sortBy") || "name";
  const sortOrderParam = c.req.query("sortOrder");
  const sortOrder =
    sortOrderParam === "desc" || sortOrderParam === "asc"
      ? sortOrderParam
      : sortBy === "name"
        ? "asc"
        : "desc";
  const skip = (page - 1) * limit;

  // If user is an artist and requests their own artist profile
  if (!includeAll && user?.isUserAnArtist && user.artistId) {
    const artist = await prisma.artist.findUnique({
      where: { id: user.artistId },
      include: {
        _count: { select: { followers: true, songs: true, albums: true } },
      },
    });

    if (artist) {
      return c.json({
        success: true,
        data: [formatArtist(artist)],
        isMyArtistProfile: true,
        pagination: { page: 1, limit: 1, total: 1, totalPages: 1 },
      });
    }
  }

  const orderBy =
    sortBy === "followers"
      ? { followers: { _count: sortOrder as "asc" | "desc" } }
      : sortBy === "createdAt"
        ? { createdAt: sortOrder as "asc" | "desc" }
        : { name: sortOrder as "asc" | "desc" };

  const [total, artistsRaw] = await Promise.all([
    prisma.artist.count(),
    prisma.artist.findMany({
      skip,
      take: limit,
      orderBy,
      include: {
        _count: { select: { followers: true, songs: true, albums: true } },
      },
    }),
  ]);

  return c.json({
    success: true,
    data: artistsRaw.map(formatArtist),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  });
});

/**
 * Helper to find artist by ID or Name
 */
async function findArtistByIdOrName(idOrName: string) {
  const decoded = decodeURIComponent(idOrName);
  return prisma.artist.findFirst({
    where: {
      OR: [
        { id: decoded },
        { name: { equals: decoded, mode: "insensitive" as const } },
        { nameEn: { equals: decoded, mode: "insensitive" as const } },
      ],
    },
    include: {
      _count: { select: { followers: true, songs: true, albums: true } },
      albums: {
        where: { isActive: true },
        include: {
          _count: { select: { songs: true } },
        },
        orderBy: { createdAt: "desc" },
      },
    },
  });
}

/**
 * Helper to build deterministic Prisma orderBy for artist songs.
 */
function getArtistSongOrderBy(sortByParam?: string, sortOrderParam?: string) {
  const allowedSortFields = ["createdAt", "playCount", "downloads", "title", "year"];
  const orderField =
    sortByParam && allowedSortFields.includes(sortByParam)
      ? sortByParam
      : "createdAt";
  const order: "asc" | "desc" =
    sortOrderParam === "asc"
      ? "asc"
      : sortOrderParam === "desc"
        ? "desc"
        : orderField === "title"
          ? "asc"
          : "desc";

  return [{ [orderField]: order }, { id: "asc" as const }];
}

/**
 * GET /api/v1/artists/:id
 * Fetches artist profile, follower count, list of albums, and paginated songs.
 */
artistsRouter.get("/:id", optionalAuthMiddleware, async (c) => {
  const user = c.get("user");
  const idOrName = c.req.param("id");
  const page = Math.max(1, parseInt(c.req.query("page") || "1", 10) || 1);
  const limit = Math.min(
    100,
    Math.max(1, parseInt(c.req.query("limit") || "20", 10) || 20)
  );
  const skip = (page - 1) * limit;
  const orderBy = getArtistSongOrderBy(
    c.req.query("sortBy"),
    c.req.query("sortOrder")
  );

  const artist = await findArtistByIdOrName(idOrName);

  if (!artist) {
    return c.json({ success: false, message: "هنرمند یافت نشد." }, 404);
  }

  const songWhere = {
    isActive: true,
    isDisabled: false,
    artists: { some: { id: artist.id } },
  };

  const [totalSongs, songsRaw, follow] = await Promise.all([
    prisma.song.count({ where: songWhere }),
    prisma.song.findMany({
      where: songWhere,
      skip,
      take: limit,
      orderBy,
      include: defaultSongInclude,
    }),
    user
      ? prisma.follow.findUnique({
          where: {
            userId_artistId: {
              userId: user.id,
              artistId: artist.id,
            },
          },
          select: { id: true },
        })
      : Promise.resolve(null),
  ]);

  return c.json({
    success: true,
    data: {
      artist: formatArtist(artist),
      albums: artist.albums.map(formatAlbum),
      songs: songsRaw.map(formatSong),
      isFollowing: Boolean(follow),
      pagination: {
        page,
        limit,
        total: totalSongs,
        totalPages: Math.ceil(totalSongs / limit),
      },
    },
  });
});

/**
 * GET /api/v1/artists/:id/songs
 * Returns active songs for an artist. Supports optional ?page=&limit= pagination;
 * when omitted, returns all active songs (for instant queue/radio playback).
 */
artistsRouter.get("/:id/songs", async (c) => {
  const idOrName = c.req.param("id");
  const artist = await findArtistByIdOrName(idOrName);

  if (!artist) {
    return c.json({ success: false, message: "هنرمند یافت نشد." }, 404);
  }

  const songWhere = {
    isActive: true,
    isDisabled: false,
    artists: { some: { id: artist.id } },
  };

  const pageParam = c.req.query("page");
  const limitParam = c.req.query("limit");
  const orderBy = getArtistSongOrderBy(
    c.req.query("sortBy"),
    c.req.query("sortOrder")
  );

  if (pageParam !== undefined || limitParam !== undefined) {
    const page = Math.max(1, parseInt(pageParam || "1", 10) || 1);
    const limit = Math.min(
      100,
      Math.max(1, parseInt(limitParam || "20", 10) || 20)
    );
    const skip = (page - 1) * limit;

    const [total, songs] = await Promise.all([
      prisma.song.count({ where: songWhere }),
      prisma.song.findMany({
        where: songWhere,
        skip,
        take: limit,
        orderBy,
        include: defaultSongInclude,
      }),
    ]);

    return c.json({
      success: true,
      data: songs.map(formatSong),
      total,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  }

  const songs = await prisma.song.findMany({
    where: songWhere,
    orderBy,
    include: defaultSongInclude,
  });

  return c.json({
    success: true,
    data: songs.map(formatSong),
    total: songs.length,
  });
});

/**
 * GET /api/v1/artists/:id/follow
 * Checks if current user follows this artist.
 */
artistsRouter.get("/:id/follow", authMiddleware, async (c) => {
  const user = c.get("user")!;
  const idOrName = c.req.param("id");
  const artist = await findArtistByIdOrName(idOrName);

  if (!artist) {
    return c.json({ success: false, message: "هنرمند یافت نشد." }, 404);
  }

  const follow = await prisma.follow.findUnique({
    where: {
      userId_artistId: {
        userId: user.id,
        artistId: artist.id,
      },
    },
  });

  return c.json({
    success: true,
    isFollowing: Boolean(follow),
  });
});

/**
 * POST /api/v1/artists/:id/follow
 * Toggles follow status.
 */
artistsRouter.post("/:id/follow", authMiddleware, async (c) => {
  const user = c.get("user")!;
  const idOrName = c.req.param("id");
  const artist = await findArtistByIdOrName(idOrName);

  if (!artist) {
    return c.json({ success: false, message: "هنرمند یافت نشد." }, 404);
  }

  const existingFollow = await prisma.follow.findUnique({
    where: {
      userId_artistId: {
        userId: user.id,
        artistId: artist.id,
      },
    },
  });

  if (existingFollow) {
    await prisma.follow.delete({
      where: { id: existingFollow.id },
    });
    return c.json({
      success: true,
      isFollowing: false,
      message: `دنبال کردن ${artist.name} لغو شد.`,
    });
  } else {
    await prisma.follow.create({
      data: {
        userId: user.id,
        artistId: artist.id,
      },
    });
    return c.json({
      success: true,
      isFollowing: true,
      message: `هنرمند ${artist.name} با موفقیت دنبال شد.`,
    });
  }
});
