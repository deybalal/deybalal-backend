import Database from "better-sqlite3";
import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { promisify } from "util";
import { env } from "../config/env.ts";

const execFileAsync = promisify(execFile);

export const DEFAULT_DB_PATH = env.DB_PATH;

export interface IdentifiedSong {
  id: string;
  slug?: string;
  title: string;
  titleEn?: string;
  artist: string;
  artistEn?: string;
  coverArt?: string;
  uri?: string;
  duration?: number;
}

export interface FingerprintCandidate {
  song: IdentifiedSong;
  confidence: number;
  matchedPeaks: number;
  totalMatches: number;
  alignmentRatio: number;
  timeOffset: number;
}

export interface FingerprintResult {
  match: boolean;
  confidence: number;
  song: IdentifiedSong | null;
  stats: {
    matchedPeaks: number;
    totalMatches: number;
    alignmentRatio: number;
  } | null;
  candidates: FingerprintCandidate[];
}

let cachedDb: Database.Database | null = null;

export function getFingerprintsDb(customPath?: string): Database.Database {
  if (cachedDb && !customPath) {
    return cachedDb;
  }

  const dbPath =
    customPath || process.env.FINGERPRINTS_DB_PATH || DEFAULT_DB_PATH;

  const dir = path.dirname(dbPath);

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new Database(dbPath);

  // SQLite high-performance settings optimized for large audio databases
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("mmap_size = 3000000000"); // 3GB memory-mapped I/O for instant page access
  db.pragma("cache_size = -128000"); // 128MB cache size
  db.pragma("temp_store = MEMORY");
  db.pragma("wal_autocheckpoint = 1000");

  // Enable foreign-key enforcement
  db.pragma("foreign_keys = ON");

  // Initialize database schema
  db.exec(`
    CREATE TABLE IF NOT EXISTS songs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      song_key TEXT UNIQUE NOT NULL,
      slug TEXT,
      title TEXT NOT NULL,
      title_en TEXT,
      artist TEXT NOT NULL,
      artist_en TEXT,
      cover_art TEXT,
      uri TEXT,
      file_path TEXT,
      duration INTEGER DEFAULT 0,
      fingerprint_count INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS fingerprints (
      hash INTEGER NOT NULL,
      song_id INTEGER NOT NULL,
      offset INTEGER NOT NULL,
      FOREIGN KEY (song_id) REFERENCES songs(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_fingerprints_hash
      ON fingerprints(hash);

    CREATE INDEX IF NOT EXISTS idx_fingerprints_song
      ON fingerprints(song_id);
  `);

  if (!customPath) {
    cachedDb = db;
  }

  return db;
}

/**
 * Extract Dejavu fingerprints from an audio file.
 */
export async function extractFingerprints(
  audioPath: string,
  duration = 15
): Promise<[number, number][]> {
  const pythonScriptPath = path.join(
    process.cwd(),
    "scripts",
    "dejavu_fingerprint.py"
  );

  const pythonCmd =
    process.env.PYTHON_PATH ||
    (process.platform === "win32" ? "python" : "python3");

  const startTime = Date.now();
  console.log(
    `[FINGERPRINTS] Spawning python process: ${pythonCmd} scripts/dejavu_fingerprint.py (duration=${duration}s)`
  );

  let stdout = "";
  let stderr = "";

  try {
    const res = await execFileAsync(
      pythonCmd,
      [pythonScriptPath, audioPath, "--duration", String(duration)],
      {
        maxBuffer: 20 * 1024 * 1024,
        timeout: 25000, // 25-second watchdog to prevent hanging
      }
    );
    stdout = res.stdout;
    stderr = res.stderr;
  } catch (err: any) {
    console.error(
      `[FINGERPRINTS] Error running Python fingerprint script: ${err.message}`
    );
    throw err;
  }

  if (stderr && stderr.trim().length > 0) {
    console.log(stderr.trim());
  }

  const elapsed = Date.now() - startTime;

  let fingerprints: [number, number][];
  try {
    fingerprints = JSON.parse(stdout);
  } catch {
    throw new Error("Invalid fingerprint response from Dejavu script");
  }

  if (!Array.isArray(fingerprints)) {
    throw new Error("Invalid fingerprint response format from Dejavu");
  }

  console.log(
    `[FINGERPRINTS] Python extraction completed in ${elapsed}ms: ${fingerprints.length} fingerprints extracted`
  );

  return fingerprints;
}

/**
 * Identify a song from Dejavu fingerprints using indexed fast-path matching.
 */
export async function identifyAudio(
  audioPath: string
): Promise<FingerprintResult> {
  const totalStartTime = Date.now();
  console.log(`[IDENTIFY-ENGINE] Processing audio sample: ${audioPath}`);

  const sampleFingerprints = await extractFingerprints(audioPath, 15);

  if (!sampleFingerprints || sampleFingerprints.length < 5) {
    console.log(
      `[IDENTIFY-ENGINE] Too few fingerprints extracted (${
        sampleFingerprints?.length || 0
      }). Aborting search.`
    );
    return {
      match: false,
      confidence: 0,
      song: null,
      stats: null,
      candidates: [],
    };
  }

  // hash -> sample offsets
  const sampleHashMap = new Map<number, number[]>();

  for (const [hash, offset] of sampleFingerprints) {
    const list = sampleHashMap.get(hash);

    if (list) {
      list.push(offset);
    } else {
      sampleHashMap.set(hash, [offset]);
    }
  }

  const uniqueHashes = Array.from(sampleHashMap.keys());
  console.log(
    `[IDENTIFY-ENGINE] Unique hashes to evaluate: ${uniqueHashes.length}`
  );

  const db = getFingerprintsDb();

  // Step 1: Rapid frequency analysis of sample hashes
  // Filter out ubiquitous ambient noise / common harmonic hashes (> 150 matches across songs)
  const countStartTime = Date.now();
  const hashCountsMap = new Map<number, number>();

  const COUNT_BATCH_SIZE = 250;
  for (let i = 0; i < uniqueHashes.length; i += COUNT_BATCH_SIZE) {
    const chunk = uniqueHashes.slice(i, i + COUNT_BATCH_SIZE);
    const placeholders = chunk.map(() => "?").join(",");
    const countStmt = db.prepare(
      `SELECT hash, count(*) as c FROM fingerprints WHERE hash IN (${placeholders}) GROUP BY hash`
    );
    const rows = countStmt.all(...chunk) as { hash: number; c: number }[];
    for (const r of rows) {
      hashCountsMap.set(r.hash, r.c);
    }
  }

  const countElapsed = Date.now() - countStartTime;

  // Filter out hashes that don't exist in DB (c === 0) or are ubiquitous noise (c > 150)
  // Sort remaining hashes by specificity (rarest hashes first) to maximize early exit probability
  const MAX_OCCURRENCES_PER_HASH = 150;
  const informativeHashes: { hash: number; count: number }[] = [];

  for (const hash of uniqueHashes) {
    const count = hashCountsMap.get(hash) || 0;
    if (count > 0 && count <= MAX_OCCURRENCES_PER_HASH) {
      informativeHashes.push({ hash, count });
    }
  }

  informativeHashes.sort((a, b) => a.count - b.count);

  console.log(
    `[IDENTIFY-ENGINE] Hash frequency analysis in ${countElapsed}ms: ${informativeHashes.length}/${uniqueHashes.length} informative hashes kept`
  );

  if (informativeHashes.length === 0) {
    console.log(
      `[IDENTIFY-ENGINE] No informative hashes matched database records. Total time: ${
        Date.now() - totalStartTime
      }ms`
    );
    return {
      match: false,
      confidence: 0,
      song: null,
      stats: null,
      candidates: [],
    };
  }

  // song_id -> offset difference -> count
  const songDiffHistograms = new Map<number, Map<number, number>>();
  const songTotalMatches = new Map<number, number>();

  const searchStartTime = Date.now();
  let maxAlignedPeaks = 0;
  let bestSongId = -1;
  let hashesEvaluated = 0;
  let totalRowsExamined = 0;

  const SEARCH_BATCH_SIZE = 25;
  const MAX_HASHES_BUDGET = 120;
  const EARLY_EXIT_PEAKS = 8;

  for (let i = 0; i < informativeHashes.length; i += SEARCH_BATCH_SIZE) {
    const batch = informativeHashes.slice(i, i + SEARCH_BATCH_SIZE);
    const batchHashes = batch.map((item) => item.hash);
    const placeholders = batchHashes.map(() => "?").join(",");

    const stmt = db.prepare(`
      SELECT hash, song_id, offset
      FROM fingerprints
      WHERE hash IN (${placeholders})
    `);

    const rows = stmt.all(...batchHashes) as {
      hash: number;
      song_id: number;
      offset: number;
    }[];

    totalRowsExamined += rows.length;
    hashesEvaluated += batch.length;

    for (const row of rows) {
      const sampleOffsets = sampleHashMap.get(row.hash);
      if (!sampleOffsets) continue;

      let histogram = songDiffHistograms.get(row.song_id);
      if (!histogram) {
        histogram = new Map<number, number>();
        songDiffHistograms.set(row.song_id, histogram);
      }

      songTotalMatches.set(
        row.song_id,
        (songTotalMatches.get(row.song_id) || 0) + 1
      );

      for (const sampleOffset of sampleOffsets) {
        const diff = row.offset - sampleOffset;
        const newCount = (histogram.get(diff) || 0) + 1;
        histogram.set(diff, newCount);

        if (newCount > maxAlignedPeaks) {
          maxAlignedPeaks = newCount;
          bestSongId = row.song_id;
        }
      }
    }

    // Early exit check: decisive match found with decisive aligned peaks
    if (maxAlignedPeaks >= EARLY_EXIT_PEAKS && hashesEvaluated >= 20) {
      console.log(
        `[IDENTIFY-ENGINE] Early exit triggered: ${maxAlignedPeaks} aligned peaks found after ${hashesEvaluated} hashes!`
      );
      break;
    }

    // Hash budget cap: prevent unbounded scanning for non-matching or heavily noisy audio
    if (hashesEvaluated >= MAX_HASHES_BUDGET) {
      console.log(
        `[IDENTIFY-ENGINE] Reached search hash budget limit (${MAX_HASHES_BUDGET})`
      );
      break;
    }
  }

  const searchElapsed = Date.now() - searchStartTime;
  console.log(
    `[IDENTIFY-ENGINE] B-tree matching completed in ${searchElapsed}ms (${hashesEvaluated} hashes, ${totalRowsExamined} rows examined, best song ID: ${bestSongId}, max aligned peaks: ${maxAlignedPeaks})`
  );

  if (songDiffHistograms.size === 0) {
    return {
      match: false,
      confidence: 0,
      song: null,
      stats: null,
      candidates: [],
    };
  }

  interface InternalCandidate {
    songId: number;
    peakCount: number;
    totalMatches: number;
    alignmentRatio: number;
    confidence: number;
    timeOffset: number;
  }

  const candidates: InternalCandidate[] = [];

  for (const [songId, histogram] of songDiffHistograms.entries()) {
    let maxPeakCount = 0;
    let dominantDiff = 0;

    for (const [diff, count] of histogram.entries()) {
      if (count > maxPeakCount) {
        maxPeakCount = count;
        dominantDiff = diff;
      }
    }

    // Only consider candidates with at least 2 aligned peaks
    if (maxPeakCount < 2) continue;

    const totalMatches = songTotalMatches.get(songId) || maxPeakCount;
    const alignmentRatio = totalMatches > 0 ? maxPeakCount / totalMatches : 0;
    const peakScore = Math.min(maxPeakCount / 10, 1) * 50;
    const ratioScore = Math.min(alignmentRatio / 0.25, 1) * 50;
    const confidence = Math.min(100, Math.round(peakScore + ratioScore));

    candidates.push({
      songId,
      peakCount: maxPeakCount,
      totalMatches,
      alignmentRatio,
      confidence,
      timeOffset: dominantDiff,
    });
  }

  candidates.sort((a, b) => {
    if (b.confidence !== a.confidence) {
      return b.confidence - a.confidence;
    }
    return b.peakCount - a.peakCount;
  });

  console.log(
    `[IDENTIFY-ENGINE] Viable candidate songs (>= 2 peaks): ${candidates.length}`
  );

  // Fetch song metadata only for the top 5 candidates to avoid excessive SQLite queries
  const topCandidates = candidates.slice(0, 5);

  const songStmt = db.prepare(`
    SELECT
      song_key,
      slug,
      title,
      title_en,
      artist,
      artist_en,
      cover_art,
      uri,
      duration
    FROM songs
    WHERE id = ?
  `);

  const finalCandidates: FingerprintCandidate[] = [];

  for (const candidate of topCandidates) {
    const songRow = songStmt.get(candidate.songId) as {
      song_key: string;
      slug?: string;
      title: string;
      title_en?: string;
      artist: string;
      artist_en?: string;
      cover_art?: string;
      uri?: string;
      duration?: number;
    } | null;

    if (!songRow) continue;

    finalCandidates.push({
      song: {
        id: songRow.song_key,
        slug: songRow.slug,
        title: songRow.title,
        titleEn: songRow.title_en,
        artist: songRow.artist,
        artistEn: songRow.artist_en,
        coverArt: songRow.cover_art,
        uri: songRow.uri,
        duration: songRow.duration,
      },
      confidence: candidate.confidence,
      matchedPeaks: candidate.peakCount,
      totalMatches: candidate.totalMatches,
      alignmentRatio: Math.round(candidate.alignmentRatio * 100) / 100,
      timeOffset: candidate.timeOffset,
    });
  }

  const best = finalCandidates[0];

  if (!best) {
    console.log(
      `[IDENTIFY-ENGINE] No candidates satisfied criteria. Total time: ${
        Date.now() - totalStartTime
      }ms`
    );
    return {
      match: false,
      confidence: 0,
      song: null,
      stats: null,
      candidates: [],
    };
  }

  // Same matching rule as Next.js API
  const isMatch = best.matchedPeaks >= 3 || best.confidence >= 20;
  const totalElapsed = Date.now() - totalStartTime;

  console.log(
    `[IDENTIFY-ENGINE] Identification completed in ${totalElapsed}ms: match=${isMatch}, title="${
      isMatch ? best.song.title : "None"
    }", confidence=${best.confidence}%, peaks=${best.matchedPeaks}`
  );

  return {
    match: isMatch,
    confidence: best.confidence,
    song: isMatch ? best.song : null,
    stats: {
      matchedPeaks: best.matchedPeaks,
      totalMatches: best.totalMatches,
      alignmentRatio: best.alignmentRatio,
    },
    candidates: finalCandidates
      .filter((candidate) => candidate.matchedPeaks >= 2)
      .slice(0, 5),
  };
}
