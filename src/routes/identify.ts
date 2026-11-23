import { Hono } from "hono";
import fs from "fs";
import os from "os";
import path from "path";
import { getFingerprintsDb, identifyAudio } from "../lib/fingerprints.ts";
import { prisma } from "../lib/prisma.ts";
import { formatSong } from "../lib/formatters.ts";
import { getAssetUrl } from "../lib/cdn.ts";
import { defaultSongInclude } from "./home.ts";

export const identifyRouter = new Hono();

/**
 * Helper to check if a value is a File, Blob, or file-like object with arrayBuffer()
 */
function isFileOrBlob(val: unknown): val is Blob {
  return (
    typeof val === "object" &&
    val !== null &&
    (val instanceof Blob ||
      (typeof File !== "undefined" && val instanceof File) ||
      typeof (val as { arrayBuffer?: unknown }).arrayBuffer === "function")
  );
}

/**
 * Detect file extension from filename and mime-type
 */
function detectExtension(filename: string, mimeType: string): string {
  const ext = path.extname(filename).toLowerCase().replace(/^\./, "");
  if (ext) return ext;

  const mime = (mimeType || "").toLowerCase();
  if (mime.includes("mp3") || mime.includes("mpeg")) return "mp3";
  if (mime.includes("ogg")) return "ogg";
  if (mime.includes("wav")) return "wav";
  if (mime.includes("m4a") || mime.includes("mp4")) return "m4a";
  if (mime.includes("webm")) return "webm";
  if (mime.includes("flac")) return "flac";
  if (mime.includes("aac")) return "aac";

  return "wav";
}

/**
 * Format candidate song object, ensuring CDN URLs are resolved
 */
function formatCandidateSong(song: any) {
  if (!song) return null;
  return {
    ...song,
    coverArt: getAssetUrl(song.coverArt),
    uri: getAssetUrl(song.uri),
  };
}

/**
 * GET /api/v1/identify
 * Check status and statistics of the audio fingerprinting database.
 */
identifyRouter.get("/", async (c) => {
  try {
    const db = getFingerprintsDb();
    const countSongs =
      (
        db.prepare("SELECT COUNT(*) as count FROM songs").get() as unknown as {
          count: number;
        }
      )?.count || 0;
    const countFps =
      (
        db
          .prepare("SELECT COUNT(*) as count FROM fingerprints")
          .get() as unknown as { count: number }
      )?.count || 0;

    return c.json({
      success: true,
      message: "Dejavu Fingerprint Recognition Service is active",
      stats: {
        totalSongsIndexed: countSongs,
        totalFingerprints: countFps,
      },
    });
  } catch (error: any) {
    return c.json(
      {
        success: false,
        error: error.message || "Failed to query fingerprints database",
      },
      500
    );
  }
});

/**
 * POST /api/v1/identify
 * Audio identification endpoint.
 * Accepts multipart/form-data ("sample", "file", or "audio"), raw binary audio, or JSON with base64.
 */
identifyRouter.post("/", async (c) => {
  const expectedPassword =
    process.env.IDENTIFY_PASSWORD || process.env.IDENTIFY_PASSWPRD;

  if (expectedPassword) {
    const authHeader = c.req
      .header("authorization")
      ?.replace(/^Bearer\s+/i, "");
    const directAuth = c.req.header("auth");

    if (authHeader !== expectedPassword && directAuth !== expectedPassword) {
      return c.json(
        {
          success: false,
          error: "Unauthorized",
          message: "اعتبارسنجی ناموفق بود.",
        },
        401
      );
    }
  }

  let tempFilePath: string | null = null;

  try {
    let audioBuffer: Buffer | null = null;
    let extension = "wav";

    const contentType = c.req.header("content-type") || "";

    if (contentType.includes("multipart/form-data")) {
      const formData = await c.req.formData();
      let file =
        formData.get("sample") ||
        formData.get("file") ||
        formData.get("audio");

      if (!file) {
        for (const value of formData.values()) {
          if (isFileOrBlob(value)) {
            file = value;
            break;
          }
        }
      }

      if (isFileOrBlob(file)) {
        const arrayBuffer = await file.arrayBuffer();
        audioBuffer = Buffer.from(arrayBuffer);

        const filename = (file as { name?: string }).name || "";
        const fileType = (file as { type?: string }).type || "";
        extension = detectExtension(filename, fileType);
      }
    } else if (contentType.includes("application/json")) {
      const json = await c.req.json().catch(() => null);
      if (json) {
        const base64Data =
          json.sample || json.audio || json.file || json.data;
        if (typeof base64Data === "string") {
          const cleaned = base64Data.replace(/^data:audio\/[^;]+;base64,/, "");
          audioBuffer = Buffer.from(cleaned, "base64");
          if (json.extension) {
            extension = json.extension.replace(/^\./, "");
          }
        }
      }
    } else {
      const arrayBuffer = await c.req.arrayBuffer();
      if (arrayBuffer && arrayBuffer.byteLength > 0) {
        audioBuffer = Buffer.from(arrayBuffer);
      }
    }

    if (!audioBuffer || audioBuffer.length === 0) {
      return c.json(
        {
          success: false,
          error: "No audio data provided",
          message: "فایل صوتی نمونه ارسال نشده است.",
        },
        400
      );
    }

    // Save temporary audio file for fingerprint extraction
    const tempDir = os.tmpdir();
    tempFilePath = path.join(
      tempDir,
      `identify_${Date.now()}_${Math.random()
        .toString(36)
        .substring(7)}.${extension}`
    );

    await fs.promises.writeFile(tempFilePath, audioBuffer);

    // Run music identification using the Dejavu fingerprinting engine
    const result = await identifyAudio(tempFilePath);

    // Enrich matched song with full details from Prisma if available
    let song = null;

    if (result.match && result.song) {
      if (result.song.id) {
        try {
          const prismaSong = await prisma.song.findUnique({
            where: { id: result.song.id },
            include: defaultSongInclude,
          });

          if (prismaSong) {
            song = formatSong(prismaSong);
          }
        } catch (dbErr) {
          console.warn("Could not fetch song from Prisma by ID:", dbErr);
        }
      }

      // If not found by id, try by slug
      if (!song && result.song.slug) {
        try {
          const prismaSong = await prisma.song.findFirst({
            where: { slug: result.song.slug },
            include: defaultSongInclude,
          });

          if (prismaSong) {
            song = formatSong(prismaSong);
          }
        } catch {
          // Ignore fallback error
        }
      }

      // Fallback: format the song using candidate metadata and CDN URLs
      if (!song) {
        song = formatCandidateSong(result.song);
      }
    }

    // Enrich candidates
    const formattedCandidates = await Promise.all(
      (result.candidates || []).map(async (candidate) => {
        let candidateSong = null;

        if (candidate.song?.id) {
          try {
            const pSong = await prisma.song.findUnique({
              where: { id: candidate.song.id },
              include: defaultSongInclude,
            });

            if (pSong) {
              candidateSong = formatSong(pSong);
            }
          } catch {
            // Ignore candidate DB lookup failure
          }
        }

        if (!candidateSong && candidate.song) {
          candidateSong = formatCandidateSong(candidate.song);
        }

        return {
          ...candidate,
          song: candidateSong,
        };
      })
    );

    return c.json({
      success: true,
      match: result.match,
      confidence: result.confidence,
      song: result.match ? song : null,
      stats: result.stats,
      candidates: formattedCandidates,
      message: result.match
        ? "آهنگ با موفقیت شناسایی شد."
        : "آهنگ مورد نظر شناسایی نشد.",
    });
  } catch (err) {
    const errorMessage =
      err instanceof Error ? err.message : "خطای ناشناخته در پردازش فایل صوتی";
    return c.json(
      {
        success: false,
        error: errorMessage,
        message: errorMessage,
      },
      500
    );
  } finally {
    if (tempFilePath) {
      try {
        if (fs.existsSync(tempFilePath)) {
          await fs.promises.unlink(tempFilePath);
        }
      } catch {
        // Ignore cleanup errors
      }
    }
  }
});
