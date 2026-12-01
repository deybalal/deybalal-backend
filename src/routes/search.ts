import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { prisma } from "../lib/prisma.ts";
import {
  formatSong,
  formatArtist,
  formatAlbum,
  formatPlaylist,
} from "../lib/formatters.ts";
import {
  parseSearchQuery,
  buildSongSearchWhere,
  buildAlbumSearchWhere,
  buildArtistSearchWhere,
  buildPlaylistSearchWhere,
  calculateRelevance,
} from "../lib/search.ts";
import { defaultSongInclude } from "./home.ts";

export const searchRouter = new Hono();

const searchSchema = z.object({
  query: z.string().min(1, "عبارت جستجو نمی‌تواند خالی باشد."),
  scope: z
    .object({
      type: z.enum(["artist", "album", "playlist", "radioPlaylist"]),
      id: z.string(),
    })
    .optional(),
});

type ScopeInput = {
  type: "artist" | "album" | "playlist" | "radioPlaylist";
  id: string;
};

async function executeSearch(query: string, scope?: ScopeInput) {
  const parsed = parseSearchQuery(query);

  if (!parsed.raw || parsed.coreTokens.length === 0) {
    return {
      query,
      topResult: null,
      songs: [],
      artists: [],
      albums: [],
      playlists: [],
      radioPlaylist: [],
    };
  }

  const isScoped = !!scope;

  // 1. Build queries
  const { highPrecisionWhere, broadRecallWhere } = buildSongSearchWhere(
    parsed,
    scope
  );

  // Run parallel DB queries
  const [
    highPrecisionSongs,
    candidateAlbums,
    candidatePlaylists,
    candidateArtists,
    candidateRadioTracks,
  ] = await Promise.all([
    // 1. Songs (High Precision)
    scope?.type === "radioPlaylist"
      ? Promise.resolve([])
      : prisma.song.findMany({
          where: highPrecisionWhere,
          orderBy: [{ playCount: "desc" }],
          take: 35,
          include: defaultSongInclude,
        }),

    // 2. Albums
    isScoped && scope.type !== "artist"
      ? Promise.resolve([])
      : prisma.album.findMany({
          where: buildAlbumSearchWhere(parsed, scope),
          take: 20,
          include: {
            artist: true,
            genres: true,
            _count: { select: { songs: true } },
          },
        }),

    // 3. Playlists
    isScoped
      ? Promise.resolve([])
      : prisma.playlist.findMany({
          where: buildPlaylistSearchWhere(parsed),
          take: 15,
          include: {
            user: true,
            _count: { select: { songs: true } },
          },
        }),

    // 4. Artists
    isScoped && scope.type !== "artist"
      ? Promise.resolve([])
      : prisma.artist.findMany({
          where: buildArtistSearchWhere(parsed),
          take: 20,
          include: {
            _count: { select: { followers: true, songs: true, albums: true } },
          },
        }),

    // 5. RadioPlaylists
    scope?.type === "radioPlaylist"
      ? prisma.radioTrack.findMany({
          where: {
            playlistId: scope.id,
          },
          take: 30,
          include: {
            song: {
              include: defaultSongInclude,
            },
          },
        })
      : Promise.resolve([]),
  ]);

  // If songs from high precision are few and multi-word query, supplement with broad recall
  let allCandidateSongs = highPrecisionSongs;
  if (
    scope?.type !== "radioPlaylist" &&
    highPrecisionSongs.length < 15 &&
    parsed.coreTokens.length > 1
  ) {
    const existingIds = new Set(highPrecisionSongs.map((s) => s.id));
    const broadSongs = await prisma.song.findMany({
      where: {
        AND: [broadRecallWhere, { id: { notIn: Array.from(existingIds) } }],
      },
      orderBy: [{ playCount: "desc" }],
      take: 35 - highPrecisionSongs.length,
      include: defaultSongInclude,
    });
    allCandidateSongs = [...highPrecisionSongs, ...broadSongs];
  }

  // If scoped to radioPlaylist, extract and rank its songs
  if (scope?.type === "radioPlaylist") {
    const radioSongs = candidateRadioTracks
      .map((rt) => rt.song)
      .filter((s) => s && s.isActive && !s.isDisabled)
      .map((s) => ({
        item: s,
        type: "song" as const,
        ...calculateRelevance(parsed, { ...s, type: "song" }),
      }))
      .filter((s) => s.score > 20)
      .sort((a, b) => b.score - a.score);

    const formattedRadioSongs = radioSongs
      .slice(0, 20)
      .map((s) => formatSong(s.item));

    return {
      query,
      topResult: formattedRadioSongs[0]
        ? { type: "song", data: formattedRadioSongs[0] }
        : null,
      songs: formattedRadioSongs,
      artists: [],
      albums: [],
      playlists: [],
      radioPlaylist: formattedRadioSongs,
    };
  }

  // Rank Songs
  const scoredSongs = allCandidateSongs
    .map((s) => ({
      item: s,
      type: "song" as const,
      ...calculateRelevance(parsed, { ...s, type: "song" }),
    }))
    .filter((s) => s.score > 20)
    .sort((a, b) => b.score - a.score);

  // Rank Artists
  const scoredArtists = candidateArtists
    .map((a) => ({
      item: a,
      type: "artist" as const,
      ...calculateRelevance(parsed, { ...a, type: "artist" }),
    }))
    .filter((a) => a.score > 20)
    .sort((a, b) => b.score - a.score);

  // Rank Albums
  const scoredAlbums = candidateAlbums
    .map((al) => ({
      item: al,
      type: "album" as const,
      ...calculateRelevance(parsed, { ...al, type: "album" }),
    }))
    .filter((al) => al.score > 20)
    .sort((a, b) => b.score - a.score);

  // Rank Playlists
  const scoredPlaylists = candidatePlaylists
    .map((p) => ({
      item: p,
      type: "playlist" as const,
      ...calculateRelevance(parsed, { ...p, type: "playlist" }),
    }))
    .filter((p) => p.score > 15)
    .sort((a, b) => b.score - a.score);

  // Determine Top Result across all categories
  const allRanked = [
    ...scoredSongs,
    ...scoredArtists,
    ...scoredAlbums,
    ...scoredPlaylists,
  ].sort((a, b) => b.score - a.score);

  let topResult: { type: string; data: any } | null = null;
  if (allRanked.length > 0) {
    const best = allRanked[0];
    if (best.type === "song") {
      topResult = { type: "song", data: formatSong(best.item) };
    } else if (best.type === "artist") {
      topResult = { type: "artist", data: formatArtist(best.item) };
    } else if (best.type === "album") {
      topResult = { type: "album", data: formatAlbum(best.item) };
    } else if (best.type === "playlist") {
      topResult = { type: "playlist", data: formatPlaylist(best.item) };
    }
  }

  return {
    query,
    topResult,
    songs: scoredSongs.slice(0, 20).map((s) => formatSong(s.item)),
    artists: scoredArtists.slice(0, 20).map((a) => formatArtist(a.item)),
    albums: scoredAlbums.slice(0, 20).map((al) => formatAlbum(al.item)),
    playlists: scoredPlaylists.slice(0, 20).map((p) => formatPlaylist(p.item)),
  };
}

/**
 * POST /api/v1/search
 * Search endpoint (body: { query, scope }).
 */
searchRouter.post("/", zValidator("json", searchSchema), async (c) => {
  const { query, scope } = c.req.valid("json");
  const results = await executeSearch(query, scope);
  return c.json({
    success: true,
    data: results,
  });
});

/**
 * GET /api/v1/search
 * Convenient GET search endpoint.
 */
searchRouter.get("/", async (c) => {
  const query = c.req.query("q") || c.req.query("query") || "";
  if (!query.trim()) {
    return c.json(
      { success: false, message: "عبارت جستجو ارسال نشده است." },
      400
    );
  }

  const scopeType = c.req.query("scopeType") as ScopeInput["type"] | undefined;
  const scopeId = c.req.query("scopeId");
  const scope =
    scopeType && scopeId ? { type: scopeType, id: scopeId } : undefined;

  const results = await executeSearch(query, scope);
  return c.json({
    success: true,
    data: results,
  });
});
