// The font store's invariants as a test check:
//
// - F1: every face's content has a file row;
// - F2: every held stage row's content has a file row;
// - F3: every file row has a holder: a face, or a held stage row;
// - F4: a file row's hash, size and format match its bytes (for the files
//   given in `verify`).
//
// vitest.setup.ts installs `assertFontInvariant` as the store's check hook,
// so every FontsTx in every test is checked before its transaction commits.
// Not imported by the plugin bundles.
import type Database from "better-sqlite3";
import { assetIdentity } from "../contract/digest";
import { checkFontFile } from "./format";

export function fontInvariantErrors(db: Database.Database, verify: Iterable<string> = []): string[] {
  const errors: string[] = [];
  const faces = db
    .prepare("SELECT id, content_hash FROM fonts_face WHERE content_hash NOT IN (SELECT content_hash FROM fonts_file)")
    .all() as Array<{ id: string; content_hash: string }>;
  for (const face of faces) errors.push(`F1: face ${face.id} names ${face.content_hash}, which has no file`);
  const held = db
    .prepare("SELECT source_key, content_hash FROM fonts_stage WHERE held = 1 AND content_hash NOT IN (SELECT content_hash FROM fonts_file)")
    .all() as Array<{ source_key: string; content_hash: string }>;
  for (const row of held) errors.push(`F2: held stage row ${row.source_key} names ${row.content_hash}, which has no file`);
  const orphans = db
    .prepare(
      `SELECT content_hash FROM fonts_file WHERE content_hash NOT IN (
         SELECT content_hash FROM fonts_face UNION SELECT content_hash FROM fonts_stage WHERE held = 1)`,
    )
    .pluck()
    .all() as string[];
  for (const hash of orphans) errors.push(`F3: file ${hash} has no holder`);
  for (const hash of verify) {
    const row = db.prepare("SELECT format, size, bytes FROM fonts_file WHERE content_hash = ?").get(hash) as
      | { format: string; size: number; bytes: Buffer }
      | undefined;
    if (row === undefined) continue;
    if (assetIdentity(row.bytes) !== hash) errors.push(`F4: the bytes of ${hash} hash to something else`);
    if (row.size !== row.bytes.length) errors.push(`F4: ${hash} records ${row.size} bytes but holds ${row.bytes.length}`);
    const check = checkFontFile(row.bytes);
    if (!check.ok || check.format !== row.format) errors.push(`F4: ${hash} is recorded as ${row.format} but is not one`);
  }
  return errors;
}

/** The store's check hook in tests: throws inside the transaction, so a broken commit never lands. */
export function assertFontInvariant(db: Database.Database, touched: ReadonlySet<string>): void {
  const errors = fontInvariantErrors(db, touched);
  if (errors.length > 0) throw new Error(`Font store invariant broken:\n${errors.join("\n")}`);
}

/** F1–F4 over every file; for tests, after each step. */
export function expectFontInvariant(db: Database.Database): void {
  const all = db.prepare("SELECT content_hash FROM fonts_file").pluck().all() as string[];
  const errors = fontInvariantErrors(db, all);
  if (errors.length > 0) throw new Error(`Font store invariant broken:\n${errors.join("\n")}`);
}
