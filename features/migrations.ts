// The plugin's one ordered list of SQLite migrations.
//
// `bb.storage.migrate` records applied statements by their index in one table
// per plugin, so every feature shares one index space. Two features with their
// own lists would collide on index 0. Every feature therefore appends here.
//
// Rules: append only. Never edit, reorder, merge, or drop a statement; the
// index is the migration id and installed databases have already run it.
// Prefix every table, index, and trigger with the feature name.
//
// Index map:
//   0–5  background (media, state, upload, the upload reset, upload chunks, the
//        upload cleanup trigger)
//   next free index: 6
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export const MIGRATIONS: readonly string[] = [
  // ---- background (0–5) ---------------------------------------------------
  `CREATE TABLE background_media (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    bytes BLOB NOT NULL,
    source TEXT NOT NULL,
    source_url TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE background_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    settings TEXT NOT NULL,
    active_id TEXT
  )`,
  `CREATE TABLE background_upload (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    expected INTEGER NOT NULL,
    received INTEGER NOT NULL,
    bytes BLOB NOT NULL,
    started_at INTEGER NOT NULL
  )`,
  // Old in-flight uploads cannot be resumed with the chunk layout.
  `DELETE FROM background_upload`,
  `CREATE TABLE background_upload_chunk (
    upload_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    bytes BLOB NOT NULL,
    PRIMARY KEY (upload_id, chunk_index)
  )`,
  `CREATE TRIGGER background_upload_cleanup AFTER DELETE ON background_upload
   BEGIN DELETE FROM background_upload_chunk WHERE upload_id = OLD.id; END`,
];

/** Runs every pending migration. `server.ts` calls it once, before any feature registers. */
export function runMigrations(bb: BbPluginApi): void {
  bb.storage.migrate(bb.storage.database(), [...MIGRATIONS]);
}
