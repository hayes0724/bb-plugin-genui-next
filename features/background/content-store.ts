// The content store: where the background's media bytes live, and who holds
// them. Server only.
//
// Bytes are kept in background_chunk as pieces of MEDIA_CHUNK_BYTES, keyed by
// content address, so a range read loads only the pieces it covers (SQLite
// materializes a whole BLOB on every read of it). A chunk set has holders:
//
// - a library row with `chunked = 1` and that content_hash;
// - a stage row with `held = 1` and that content_hash.
//
// A library row in the older layout (`chunked` NULL) keeps its bytes in its
// own `bytes` column and holds nothing; the hasher converts it
// (features/background/hasher.ts). A stage row without a hold is a memo.
//
// This module is the only non-test code that writes background_chunk,
// background_stage, or background_media's rows, `chunked` and `content_hash`,
// and the only code that reads background_media.bytes (content-store.test.ts
// scans the sources for it). Every change to a holder goes through one
// ContentTx per transaction, and two rules make the outcome independent of
// the order of the calls in it:
//
// - P1: a hold is created only by a call that writes the complete set
//   itself, or that finds another holder of the same content at that moment.
// - P2: chunk sets are deleted only by the single settle at the end of the
//   ContentTx (or by startContent), and only when nothing holds them.
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { ContentAddress } from "./content";
import { MAX_CHUNK_BYTES } from "./model";

/** The size of a stored piece. Baked into stored offsets: never change it. */
export const MEDIA_CHUNK_BYTES = MAX_CHUNK_BYTES;

/** How many pieces hold `size` bytes. */
export const chunkCount = (size: number) => Math.ceil(size / MEDIA_CHUNK_BYTES);

/** The length piece `index` of a `size`-byte content must have. */
const chunkLength = (size: number, index: number) => Math.min(MEDIA_CHUNK_BYTES, size - index * MEDIA_CHUNK_BYTES);

export interface NewLibraryRow {
  id: string;
  name: string;
  content: ContentAddress;
  kind: string;
  mime: string;
  size: number;
  source: "url" | "upload";
  sourceUrl: string | null;
  createdAt: number;
  /** NULL for the person's own media; a theme's activation identity otherwise. */
  origin: string | null;
}

export interface StageRow {
  key: string;
  asset: string;
  content: ContentAddress;
  mime: string;
  kind: string;
  size: number;
  generation: number;
  stagedAt: number;
}

export type StageHold = { bytes: Buffer } | "keep" | "none";

/** The changes to holders one transaction may make. Only `withContent` hands one out. */
export interface ContentTx {
  /** Writes the set (from a buffer, or a checked upload's rows), then inserts the row with `chunked = 1` and `bytes = x''`. */
  insertLibrary(row: NewLibraryRow, from: { bytes: Buffer } | { uploadId: string }): void;
  /**
   * If a stage row holds `row.content`: inserts the library row (chunked; kind, mime and size from the stage
   * row), then unholds every stage row of that content → "promoted". If none does, writes nothing → "missing".
   */
  promote(row: Omit<NewLibraryRow, "kind" | "mime" | "size">): "promoted" | "missing";
  /** Deletes a library row; false if there was none. */
  removeLibrary(id: string): boolean;
  /** Sets the content_hash of an older-layout row (the hash-only fill and the mismatch fix). */
  recordHash(id: string, hash: ContentAddress): "recorded" | "unchanged" | "gone";
  /** Moves an older-layout row's bytes into chunks under `hash`, and records `hash`. */
  convert(id: string, hash: ContentAddress, bytes: Buffer): "converted" | "gone";
  /**
   * Upserts a stage row. `{ bytes }` writes the set and holds it; "keep" keeps the row's hold and is legal only
   * if the row already holds `row.content` (it throws otherwise); "none" leaves the row without a hold.
   */
  upsertStage(row: StageRow, hold: StageHold): void;
  /** Drops a stage row's hold. */
  unholdStage(key: string): void;
  /** Keeps the newest `keep` stage rows of `asset` without a hold; deletes older ones. Held rows are never deleted. */
  capMemo(asset: string, keep: number): void;
}

/** A refused call. Never expected at run time. */
export class ContentStoreError extends Error {}

/**
 * The check hook found a broken invariant. Its own class so callers that
 * treat a store error as an ordinary failure (the hasher skips a row whose
 * conversion fails) can tell a bug apart and rethrow it.
 */
export class ContentInvariantError extends Error {}

/** Test hook: runs after every settle, inside the transaction, with the hashes it touched. A throw becomes a ContentInvariantError. */
export type ContentCheck = (db: Database.Database, touched: ReadonlySet<string>) => void;
let contentCheck: ContentCheck | null = null;
export function setContentCheck(check: ContentCheck | null): void {
  contentCheck = check;
}

const active = new WeakSet<Database.Database>();

function holds(db: Database.Database, hash: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM background_media WHERE content_hash = ? AND chunked = 1
         UNION ALL SELECT 1 FROM background_stage WHERE content_hash = ? AND held = 1 LIMIT 1`,
      )
      .get(hash, hash) !== undefined
  );
}

function writeSet(db: Database.Database, hash: string, bytes: Buffer): void {
  if (bytes.length === 0) throw new ContentStoreError("Empty content cannot be stored.");
  const put = db.prepare("INSERT OR IGNORE INTO background_chunk (content_hash, chunk_index, bytes) VALUES (?, ?, ?)");
  for (let index = 0; index * MEDIA_CHUNK_BYTES < bytes.length; index += 1) {
    put.run(hash, index, bytes.subarray(index * MEDIA_CHUNK_BYTES, (index + 1) * MEDIA_CHUNK_BYTES));
  }
}

/**
 * Checks an upload's chunk rows against its declared size: indexes 0 … n − 1,
 * every piece MEDIA_CHUNK_BYTES long but the last, which holds the rest.
 * appendChunk already enforces this; a mismatch is a hand-made row.
 */
export function uploadChunksMatch(lengths: readonly { index: number; length: number }[], size: number): boolean {
  if (size <= 0 || lengths.length !== chunkCount(size)) return false;
  return lengths.every(({ index, length }, position) => index === position && length === chunkLength(size, index));
}

function uploadLengths(db: Database.Database, uploadId: string) {
  return db
    .prepare("SELECT chunk_index AS \"index\", length(bytes) AS length FROM background_upload_chunk WHERE upload_id = ? ORDER BY chunk_index")
    .all(uploadId) as { index: number; length: number }[];
}

function insertRow(db: Database.Database, row: NewLibraryRow): void {
  db.prepare(
    `INSERT INTO background_media
       (id, name, kind, mime, size, bytes, source, source_url, created_at, content_hash, origin, chunked)
     VALUES (?, ?, ?, ?, ?, x'', ?, ?, ?, ?, ?, 1)`,
  ).run(row.id, row.name, row.kind, row.mime, row.size, row.source, row.sourceUrl, row.createdAt, row.content, row.origin);
}

function openTx(db: Database.Database, noted: Set<string>): ContentTx {
  const note = (hash: string | null | undefined) => {
    if (hash !== null && hash !== undefined) noted.add(hash);
  };
  const stageRow = (key: string) =>
    db.prepare("SELECT content_hash, held FROM background_stage WHERE source_key = ?").get(key) as
      | { content_hash: string; held: number | null }
      | undefined;
  const upsert = (row: StageRow, held: 0 | 1) =>
    db
      .prepare(
        `INSERT INTO background_stage (source_key, asset, content_hash, mime, media_kind, size, bytes, generation, staged_at, held)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
         ON CONFLICT (source_key) DO UPDATE SET
           asset = excluded.asset, content_hash = excluded.content_hash, mime = excluded.mime,
           media_kind = excluded.media_kind, size = excluded.size, bytes = NULL,
           generation = excluded.generation, staged_at = excluded.staged_at, held = excluded.held`,
      )
      .run(row.key, row.asset, row.content, row.mime, row.kind, row.size, row.generation, row.stagedAt, held);

  return {
    insertLibrary(row, from) {
      if ("bytes" in from) {
        if (from.bytes.length !== row.size) throw new ContentStoreError("The bytes do not match the row's size.");
        writeSet(db, row.content, from.bytes);
      } else {
        if (!uploadChunksMatch(uploadLengths(db, from.uploadId), row.size)) {
          throw new ContentStoreError("The upload's pieces do not add up to its size.");
        }
        db.prepare(
          `INSERT OR IGNORE INTO background_chunk (content_hash, chunk_index, bytes)
           SELECT ?, chunk_index, bytes FROM background_upload_chunk WHERE upload_id = ?`,
        ).run(row.content, from.uploadId);
      }
      note(row.content);
      insertRow(db, row);
    },

    promote(row) {
      const staged = db
        .prepare("SELECT media_kind, mime, size FROM background_stage WHERE content_hash = ? AND held = 1 ORDER BY staged_at DESC, rowid DESC LIMIT 1")
        .get(row.content) as { media_kind: string; mime: string; size: number } | undefined;
      if (staged === undefined) return "missing";
      insertRow(db, { ...row, kind: staged.media_kind, mime: staged.mime, size: staged.size });
      db.prepare("UPDATE background_stage SET held = 0 WHERE content_hash = ? AND held = 1").run(row.content);
      note(row.content);
      return "promoted";
    },

    removeLibrary(id) {
      const row = db.prepare("SELECT content_hash, chunked FROM background_media WHERE id = ?").get(id) as
        | { content_hash: string | null; chunked: number | null }
        | undefined;
      if (row === undefined) return false;
      db.prepare("DELETE FROM background_media WHERE id = ?").run(id);
      if (row.chunked === 1) note(row.content_hash);
      return true;
    },

    recordHash(id, hash) {
      const row = db.prepare("SELECT content_hash, chunked FROM background_media WHERE id = ?").get(id) as
        | { content_hash: string | null; chunked: number | null }
        | undefined;
      if (row === undefined) return "gone";
      if (row.content_hash === hash) return "unchanged";
      if (row.chunked === 1) throw new ContentStoreError("A chunked row's content address never changes.");
      db.prepare("UPDATE background_media SET content_hash = ? WHERE id = ? AND chunked IS NULL").run(hash, id);
      return "recorded";
    },

    convert(id, hash, bytes) {
      const row = db.prepare("SELECT size, chunked FROM background_media WHERE id = ?").get(id) as
        | { size: number; chunked: number | null }
        | undefined;
      if (row === undefined || row.chunked === 1) return "gone";
      if (bytes.length !== row.size) throw new ContentStoreError(`The bytes read for ${id} do not match its size.`);
      writeSet(db, hash, bytes);
      note(hash);
      db.prepare("UPDATE background_media SET content_hash = ?, chunked = 1, bytes = x'' WHERE id = ? AND chunked IS NULL").run(hash, id);
      return "converted";
    },

    upsertStage(row, hold) {
      const before = stageRow(row.key);
      if (before?.held === 1 && before.content_hash !== row.content) note(before.content_hash);
      if (hold === "keep") {
        if (before?.held !== 1 || before.content_hash !== row.content) {
          throw new ContentStoreError("Only a stage row that holds this content can keep its hold.");
        }
        upsert(row, 1);
      } else if (hold === "none") {
        if (before?.held === 1) note(before.content_hash);
        upsert(row, 0);
      } else {
        if (hold.bytes.length !== row.size) throw new ContentStoreError("The bytes do not match the stage row's size.");
        writeSet(db, row.content, hold.bytes);
        note(row.content);
        upsert(row, 1);
      }
    },

    unholdStage(key) {
      const before = stageRow(key);
      if (before?.held !== 1) return;
      db.prepare("UPDATE background_stage SET held = 0 WHERE source_key = ?").run(key);
      note(before.content_hash);
    },

    capMemo(asset, keep) {
      db.prepare(
        `DELETE FROM background_stage WHERE asset = ? AND held IS NOT 1 AND source_key NOT IN (
           SELECT source_key FROM background_stage WHERE asset = ? AND held IS NOT 1
           ORDER BY staged_at DESC, rowid DESC LIMIT ?)`,
      ).run(asset, asset, keep);
    },
  };
}

/**
 * Runs `body` with the transaction's one ContentTx, in a savepoint inside the
 * caller's open transaction, then settles: the set of every hash a call noted
 * is deleted if nothing holds it now. If body or settle throws, the savepoint
 * rolls back, so a caller that catches the error never commits a half-done
 * hold change.
 */
export function withContent<T>(db: Database.Database, body: (c: ContentTx) => T): T {
  if (!db.inTransaction) throw new ContentStoreError("withContent runs inside the caller's transaction.");
  if (active.has(db)) throw new ContentStoreError("One ContentTx per transaction: withContent does not nest.");
  active.add(db);
  try {
    return db.transaction(() => {
      const noted = new Set<string>();
      const value = body(openTx(db, noted));
      for (const hash of noted) {
        if (!holds(db, hash)) db.prepare("DELETE FROM background_chunk WHERE content_hash = ?").run(hash);
      }
      try {
        contentCheck?.(db, noted);
      } catch (error) {
        throw new ContentInvariantError(error instanceof Error ? error.message : String(error), { cause: error });
      }
      return value;
    })();
  } finally {
    active.delete(db);
  }
}

// ---- Reads -------------------------------------------------------------------

export interface StoredMedia {
  id: string;
  mime: string;
  size: number;
  content_hash: string | null;
  chunked: number | null;
}

/** A library row's metadata for serving, or undefined. */
export function lookupMedia(db: Database.Database, id: string): StoredMedia | undefined {
  return db.prepare("SELECT id, mime, size, content_hash, chunked FROM background_media WHERE id = ?").get(id) as
    | StoredMedia
    | undefined;
}

/**
 * Bytes [start, end] (inclusive) of a library row: from the pieces they fall
 * in, or from the row's own BLOB in the older layout. Null if a piece is
 * missing or the wrong length, or the row has no bytes for the range.
 */
export function readRange(db: Database.Database, row: StoredMedia, start: number, end: number): Buffer | null {
  if (start < 0 || end < start || end >= row.size) return null;
  if (row.chunked !== 1) {
    // better-sqlite3 has no numbered placeholders; `substr` is 1-based on BLOBs.
    const chunk = db
      .prepare("SELECT substr(bytes, ?, ?) FROM background_media WHERE id = ?")
      .pluck()
      .get(start + 1, end - start + 1, row.id) as Buffer | null | undefined;
    return chunk instanceof Buffer && chunk.length === end - start + 1 ? chunk : null;
  }
  const first = Math.floor(start / MEDIA_CHUNK_BYTES);
  const last = Math.floor(end / MEDIA_CHUNK_BYTES);
  const pieces = db
    .prepare("SELECT chunk_index, bytes FROM background_chunk WHERE content_hash = ? AND chunk_index BETWEEN ? AND ? ORDER BY chunk_index")
    .all(row.content_hash, first, last) as { chunk_index: number; bytes: Buffer }[];
  if (pieces.length !== last - first + 1) return null;
  const parts: Buffer[] = [];
  for (const [position, piece] of pieces.entries()) {
    const index = first + position;
    if (piece.chunk_index !== index || piece.bytes.length !== chunkLength(row.size, index)) return null;
    const offset = index * MEDIA_CHUNK_BYTES;
    parts.push(piece.bytes.subarray(Math.max(0, start - offset), Math.min(piece.bytes.length, end + 1 - offset)));
  }
  return parts.length === 1 ? parts[0]! : Buffer.concat(parts, end - start + 1);
}

/** The whole BLOB of an older-layout row, for the hasher's one read; undefined once converted or gone. */
export function readLegacy(db: Database.Database, id: string): Buffer | undefined {
  return db.prepare("SELECT bytes FROM background_media WHERE id = ? AND chunked IS NULL").pluck().get(id) as Buffer | undefined;
}

/** Whether a stage row holds `content`. */
export function stageHolds(db: Database.Database, content: string): boolean {
  return db.prepare("SELECT 1 FROM background_stage WHERE content_hash = ? AND held = 1 LIMIT 1").get(content) !== undefined;
}

// ---- Start -------------------------------------------------------------------

/**
 * Repairs what a downgraded build may have left, in one transaction, at the
 * hasher's start: clears stage BLOBs (migration 17's reason: a stage copy is
 * a cache), unholds stage rows whose set is incomplete (an older build can
 * re-stage a held key without writing chunks), and deletes every set nothing
 * holds (an older build can remove a converted row). Changes nothing that
 * resolves, so it does not go through `change`.
 */
export function startContent(db: Database.Database): { clearedStageBytes: number; unheld: number; sweptHashes: number } {
  return db.transaction(() => {
    const clearedStageBytes = db.prepare("UPDATE background_stage SET bytes = NULL WHERE bytes IS NOT NULL").run().changes;
    const held = db.prepare("SELECT source_key, content_hash, size FROM background_stage WHERE held = 1").all() as {
      source_key: string;
      content_hash: string;
      size: number;
    }[];
    let unheld = 0;
    for (const row of held) {
      if (!setComplete(db, row.content_hash, row.size)) {
        db.prepare("UPDATE background_stage SET held = 0 WHERE source_key = ?").run(row.source_key);
        unheld += 1;
      }
    }
    const orphans = db
      .prepare(
        `SELECT DISTINCT content_hash FROM background_chunk WHERE content_hash NOT IN (
           SELECT content_hash FROM background_media WHERE chunked = 1 AND content_hash IS NOT NULL
           UNION SELECT content_hash FROM background_stage WHERE held = 1)`,
      )
      .pluck()
      .all() as string[];
    for (const hash of orphans) db.prepare("DELETE FROM background_chunk WHERE content_hash = ?").run(hash);
    return { clearedStageBytes, unheld, sweptHashes: orphans.length };
  })();
}

/** Whether the pieces of `hash` are exactly a `size`-byte content's (count and lengths). */
export function setComplete(db: Database.Database, hash: string, size: number): boolean {
  const pieces = db
    .prepare("SELECT chunk_index AS \"index\", length(bytes) AS length FROM background_chunk WHERE content_hash = ? ORDER BY chunk_index")
    .all(hash) as { index: number; length: number }[];
  return uploadChunksMatch(pieces, size);
}

/** The content address of a stored set, by reading every piece (tests and checks only). */
export function hashOfSet(db: Database.Database, hash: string): string {
  const digest = createHash("sha256");
  for (const piece of db.prepare("SELECT bytes FROM background_chunk WHERE content_hash = ? ORDER BY chunk_index").pluck().iterate(hash)) {
    digest.update(piece as Buffer);
  }
  return `sha256:${digest.digest("hex")}`;
}
