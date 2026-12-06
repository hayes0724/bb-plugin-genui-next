// The font store: where font bytes live, and who holds them. Server only.
//
// Each unique file is one fonts_file row with its bytes in one BLOB. Fonts
// are at most 8 MiB and served whole, so there are no pieces (design: a
// whole-row read of 8 MiB is about 22 ms; the route caches by content). A
// file row has holders:
//
// - a face in the library (fonts_face) naming its content;
// - a staged import (fonts_stage) with `held = 1`.
//
// A stage row without a hold is a memo of what its source held.
//
// This module is the only non-test code that writes fonts_file, fonts_face
// or fonts_stage (store.test.ts scans the sources for it). Every write goes
// through one FontsTx per transaction, and file rows are deleted only by the
// release at its end, when nothing holds them, so the order of the calls in
// it does not matter. Writes run in IMMEDIATE transactions (`writeFonts`):
// during a reload two connections overlap, and a deferred transaction that
// read the file count before writing would fail with SQLITE_BUSY_SNAPSHOT
// instead of waiting.
//
// Nothing here touches the background's tables, its content store or its
// hasher, and they never touch these.
import type Database from "better-sqlite3";
import { assetIdentity } from "../contract/digest";
import { MAX_FONT_FACES, MAX_FONT_FILES, checkFontFile, type FontFormat, type FontStyle } from "./format";

export type ContentAddress = `sha256:${string}`;

export interface NewFace {
  id: string;
  family: string;
  /** Canonical: "400" or "100 900" (format.ts `canonicalWeight`). */
  weight: string;
  style: FontStyle;
  content: ContentAddress;
  source: "file" | "url";
  sourceUrl: string | null;
  /** NULL for the person's own faces; a theme's activation identity otherwise. */
  origin: string | null;
  createdAt: number;
}

export type StoredFace = NewFace & { format: FontFormat; size: number };

export interface FontStageRow {
  key: string;
  content: ContentAddress;
  format: FontFormat;
  size: number;
  generation: number;
  stagedAt: number;
}

/** A refused call. Never expected at run time. */
export class FontStoreError extends Error {}

/** The check hook found a broken invariant (tests only). */
export class FontInvariantError extends Error {}

/** Test hook: runs at the end of every FontsTx, inside the transaction, with the files it touched. */
export type FontCheck = (db: Database.Database, touched: ReadonlySet<string>) => void;
let fontCheck: FontCheck | null = null;
export function setFontCheck(check: FontCheck | null): void {
  fontCheck = check;
}

export interface FontsTx {
  /** Stores a file unless it is there: checks its address, size and format. Returns the format. */
  putFile(content: ContentAddress, bytes: Buffer, now: number): FontFormat;
  /** Adds a face over a stored file; an identical face (family, weight, style, file) is answered instead. */
  addFace(face: NewFace): { outcome: "added" | "exists"; id: string };
  removeFace(id: string): boolean;
  /**
   * Writes a stage row: with `bytes`, stores the file and holds it; `"keep"`
   * keeps a hold the row already has on this content (refused otherwise);
   * `"none"` makes it a memo.
   */
  upsertStage(row: FontStageRow, hold: { bytes: Buffer } | "keep" | "none"): void;
  unholdStage(key: string): void;
  /** Ends every stage hold on `content`: a promotion's face holds it now. */
  unholdContent(content: ContentAddress): void;
  /** Keeps the newest `keep` memo rows; held rows are never deleted. */
  capMemo(keep: number): void;
}

const active = new WeakSet<Database.Database>();

function holds(db: Database.Database, content: string): boolean {
  return (
    db.prepare("SELECT 1 FROM fonts_face WHERE content_hash = ? LIMIT 1").get(content) !== undefined ||
    db.prepare("SELECT 1 FROM fonts_stage WHERE content_hash = ? AND held = 1 LIMIT 1").get(content) !== undefined
  );
}

function openTx(db: Database.Database, noted: Set<string>): FontsTx {
  const note = (content: string) => noted.add(content);
  const fileExists = (content: string) => db.prepare("SELECT 1 FROM fonts_file WHERE content_hash = ?").get(content) !== undefined;

  function putFile(content: ContentAddress, bytes: Buffer, now: number): FontFormat {
    if (assetIdentity(bytes) !== content) throw new FontStoreError("The bytes are not that content.");
    const check = checkFontFile(bytes);
    if (!check.ok) throw new FontStoreError(check.message);
    note(content);
    db.prepare("INSERT OR IGNORE INTO fonts_file (content_hash, format, size, bytes, created_at) VALUES (?, ?, ?, ?, ?)").run(
      content,
      check.format,
      bytes.length,
      bytes,
      now,
    );
    return check.format;
  }

  function upsert(row: FontStageRow, held: 0 | 1): void {
    db.prepare(
      `INSERT INTO fonts_stage (source_key, content_hash, format, size, held, generation, staged_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (source_key) DO UPDATE SET content_hash = excluded.content_hash, format = excluded.format,
         size = excluded.size, held = excluded.held, generation = excluded.generation, staged_at = excluded.staged_at`,
    ).run(row.key, row.content, row.format, row.size, held, row.generation, row.stagedAt);
  }

  return {
    putFile,

    addFace(face) {
      if (!fileExists(face.content)) throw new FontStoreError("A face needs its file stored first.");
      const existing = db
        .prepare("SELECT id FROM fonts_face WHERE family = ? AND weight = ? AND style = ? AND content_hash = ?")
        .pluck()
        .get(face.family, face.weight, face.style, face.content) as string | undefined;
      if (existing !== undefined) return { outcome: "exists", id: existing };
      db.prepare(
        `INSERT INTO fonts_face (id, family, weight, style, content_hash, source, source_url, origin, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(face.id, face.family, face.weight, face.style, face.content, face.source, face.sourceUrl, face.origin, face.createdAt);
      return { outcome: "added", id: face.id };
    },

    removeFace(id) {
      const content = db.prepare("SELECT content_hash FROM fonts_face WHERE id = ?").pluck().get(id) as string | undefined;
      if (content === undefined) return false;
      db.prepare("DELETE FROM fonts_face WHERE id = ?").run(id);
      note(content);
      return true;
    },

    upsertStage(row, hold) {
      const before = db.prepare("SELECT content_hash, held FROM fonts_stage WHERE source_key = ?").get(row.key) as
        | { content_hash: string; held: number }
        | undefined;
      if (before?.held === 1) note(before.content_hash);
      if (hold === "keep") {
        if (before?.held !== 1 || before.content_hash !== row.content) {
          throw new FontStoreError("Only a stage row that holds this content can keep its hold.");
        }
        upsert(row, 1);
      } else if (hold === "none") {
        upsert(row, 0);
      } else {
        if (hold.bytes.length !== row.size) throw new FontStoreError("The bytes do not match the stage row's size.");
        if (putFile(row.content, hold.bytes, row.stagedAt) !== row.format) {
          throw new FontStoreError("The bytes are not the stage row's format.");
        }
        upsert(row, 1);
      }
    },

    unholdStage(key) {
      const content = db.prepare("SELECT content_hash FROM fonts_stage WHERE source_key = ? AND held = 1").pluck().get(key) as
        | string
        | undefined;
      if (content === undefined) return;
      db.prepare("UPDATE fonts_stage SET held = 0 WHERE source_key = ?").run(key);
      note(content);
    },

    unholdContent(content) {
      db.prepare("UPDATE fonts_stage SET held = 0 WHERE content_hash = ? AND held = 1").run(content);
      note(content);
    },

    capMemo(keep) {
      db.prepare(
        `DELETE FROM fonts_stage WHERE held = 0 AND source_key NOT IN (
           SELECT source_key FROM fonts_stage WHERE held = 0 ORDER BY staged_at DESC, rowid DESC LIMIT ?)`,
      ).run(keep);
    },
  };
}

/**
 * Runs `body` with the transaction's one FontsTx, inside the caller's
 * transaction, as a savepoint: a throw rolls its changes back even when the
 * caller catches it. When `body` returns, every file it touched that nothing
 * holds is deleted, and nothing else.
 */
export function withFonts<T>(db: Database.Database, body: (f: FontsTx) => T): T {
  if (!db.inTransaction) throw new FontStoreError("withFonts runs inside the caller's transaction.");
  if (active.has(db)) throw new FontStoreError("One FontsTx per transaction: withFonts does not nest.");
  active.add(db);
  try {
    return db.transaction(() => {
      const noted = new Set<string>();
      const value = body(openTx(db, noted));
      for (const content of noted) {
        if (!holds(db, content)) db.prepare("DELETE FROM fonts_file WHERE content_hash = ?").run(content);
      }
      try {
        fontCheck?.(db, noted);
      } catch (error) {
        throw new FontInvariantError(error instanceof Error ? error.message : String(error), { cause: error });
      }
      return value;
    })();
  } finally {
    active.delete(db);
  }
}

/** A font change in its own IMMEDIATE transaction, or a savepoint inside the caller's. */
export function writeFonts<T>(db: Database.Database, body: (f: FontsTx) => T): T {
  if (db.inTransaction) return withFonts(db, body);
  return db.transaction(() => withFonts(db, body)).immediate();
}

// ---- Reads -------------------------------------------------------------------

const faceColumns = `f.id, f.family, f.weight, f.style, f.content_hash AS content, f.source, f.source_url AS sourceUrl,
  f.origin, f.created_at AS createdAt, file.format, file.size`;

/** The library's faces, oldest first. */
export function listFaces(db: Database.Database): StoredFace[] {
  return db
    .prepare(`SELECT ${faceColumns} FROM fonts_face f JOIN fonts_file file USING (content_hash) ORDER BY f.created_at, f.rowid`)
    .all() as StoredFace[];
}

/** A file the library holds, for the route; undefined for an unknown or staged-only file. */
export function servedFile(db: Database.Database, content: string): { format: FontFormat; size: number; bytes: Buffer } | undefined {
  return db
    .prepare(
      `SELECT format, size, bytes FROM fonts_file
       WHERE content_hash = ? AND EXISTS (SELECT 1 FROM fonts_face WHERE content_hash = fonts_file.content_hash)`,
    )
    .get(content) as { format: FontFormat; size: number; bytes: Buffer } | undefined;
}

/** Whether a face of the library holds `content`. */
export function inLibrary(db: Database.Database, content: string): boolean {
  return db.prepare("SELECT 1 FROM fonts_face WHERE content_hash = ? LIMIT 1").get(content) !== undefined;
}

/** Whether a staged import holds `content`. */
export function stageHolds(db: Database.Database, content: string): boolean {
  return db.prepare("SELECT 1 FROM fonts_stage WHERE content_hash = ? AND held = 1 LIMIT 1").get(content) !== undefined;
}

export type Admission = { admit: "exists"; id: string } | { admit: "file" } | { admit: "room" } | { admit: "full"; what: "files" | "faces" };

/**
 * Whether a face may join the library, deduping before capacity:
 *
 * - `exists`: that face is there, at any count;
 * - `file`: its file is in the library, so it takes no file slot;
 * - `room`: a new file, under MAX_FONT_FILES;
 * - `full`: MAX_FONT_FILES files for a new file, or MAX_FONT_FACES faces.
 *
 * Call it inside the write transaction that acts on it.
 */
export function admitFace(db: Database.Database, face: Pick<NewFace, "family" | "weight" | "style" | "content">): Admission {
  const existing = db
    .prepare("SELECT id FROM fonts_face WHERE family = ? AND weight = ? AND style = ? AND content_hash = ?")
    .pluck()
    .get(face.family, face.weight, face.style, face.content) as string | undefined;
  if (existing !== undefined) return { admit: "exists", id: existing };
  if ((db.prepare("SELECT count(*) FROM fonts_face").pluck().get() as number) >= MAX_FONT_FACES) return { admit: "full", what: "faces" };
  if (inLibrary(db, face.content)) return { admit: "file" };
  const files = db.prepare("SELECT count(DISTINCT content_hash) FROM fonts_face").pluck().get() as number;
  return files >= MAX_FONT_FILES ? { admit: "full", what: "files" } : { admit: "room" };
}
