// The content store's invariants as a test check:
//
// - L1: a chunked library row has a content hash, an empty own column, and
//   the complete set of pieces of that hash, which hash to it;
// - L2: a stage row that holds its content has the complete set;
// - L3: every set of pieces has a holder;
// - L4: no stage row carries bytes of its own.
//
// vitest.setup.ts installs `assertContentInvariant` as the store's check
// hook, so every ContentTx in every test is checked before its transaction
// commits; tables also call `expectContentInvariant` after each step. Not
// imported by the plugin bundles.
import type Database from "better-sqlite3";
import { hashOfSet, setComplete } from "./content-store";

/** What breaks L1–L4 now, as readable lines. `verify` hashes are re-read and hashed (L1's content check). */
export function contentInvariantErrors(db: Database.Database, verify: Iterable<string> = []): string[] {
  const errors: string[] = [];
  const chunked = db
    .prepare("SELECT id, size, content_hash, length(bytes) AS stored FROM background_media WHERE chunked = 1")
    .all() as { id: string; size: number; content_hash: string | null; stored: number }[];
  for (const row of chunked) {
    if (row.content_hash === null) errors.push(`L1: chunked row ${row.id} has no content hash`);
    else if (!setComplete(db, row.content_hash, row.size)) errors.push(`L1: chunked row ${row.id} has an incomplete set`);
    if (row.stored !== 0) errors.push(`L1: chunked row ${row.id} still stores ${row.stored} bytes in its own column`);
  }
  const held = db.prepare("SELECT source_key, content_hash, size FROM background_stage WHERE held = 1").all() as {
    source_key: string;
    content_hash: string;
    size: number;
  }[];
  for (const row of held) {
    if (!setComplete(db, row.content_hash, row.size)) errors.push(`L2: held stage row ${row.source_key} has an incomplete set`);
  }
  const orphans = db
    .prepare(
      `SELECT DISTINCT content_hash FROM background_chunk WHERE content_hash NOT IN (
         SELECT content_hash FROM background_media WHERE chunked = 1 AND content_hash IS NOT NULL
         UNION SELECT content_hash FROM background_stage WHERE held = 1)`,
    )
    .pluck()
    .all() as string[];
  for (const hash of orphans) errors.push(`L3: ${hash} has pieces but no holder`);
  const staged = db.prepare("SELECT count(*) FROM background_stage WHERE bytes IS NOT NULL").pluck().get() as number;
  if (staged > 0) errors.push(`L4: ${staged} stage rows carry bytes`);
  for (const hash of verify) {
    const exists = db.prepare("SELECT 1 FROM background_chunk WHERE content_hash = ? LIMIT 1").get(hash) !== undefined;
    if (exists && hashOfSet(db, hash) !== hash) errors.push(`L1: the pieces under ${hash} hash to something else`);
  }
  return errors;
}

/** The store's check hook in tests: throws inside the transaction, so a broken commit never lands. */
export function assertContentInvariant(db: Database.Database, touched: ReadonlySet<string>): void {
  const errors = contentInvariantErrors(db, touched);
  if (errors.length > 0) throw new Error(`Content store invariant broken:\n${errors.join("\n")}`);
}

/** Every set's pieces re-hashed, plus L1–L4; for the tables, after each step. */
export function expectContentInvariant(db: Database.Database): void {
  const all = db.prepare("SELECT DISTINCT content_hash FROM background_chunk").pluck().all() as string[];
  const errors = contentInvariantErrors(db, all);
  if (errors.length > 0) throw new Error(`Content store invariant broken:\n${errors.join("\n")}`);
}
