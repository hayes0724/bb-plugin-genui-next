// The plugin's one ordered list of SQLite migrations.
//
// `bb.storage.migrate` records applied statements by their index in one table
// per plugin, so every feature shares one index space. Two features with their
// own lists would collide on index 0. Every feature therefore appends here.
//
// Rules: append only. Never edit, reorder, merge, or drop a statement; the
// index is the migration id and installed databases have already run it.
// Prefix every table, index, and trigger with the feature name. An appended
// migration that drops, deletes or overwrites data also needs an entry in
// DESTRUCTIVE_MIGRATIONS below, and one that creates a trigger needs an entry
// in TRIGGER_MIGRATIONS. features/migrations.test.ts enforces all of it.
//
// Index map:
//   0–5  background (media, state, upload, the upload reset, upload chunks, the
//        upload cleanup trigger)
//   6–8  appearance (revisions, the head pointer, each revision's catalog revision)
//   9    genui (catalog revisions)
//   10–13 background (content hashes, origin, the content index, staged
//        imports)
//   next free index: 14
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
  // ---- appearance (6–8) ---------------------------------------------------
  // Immutable revisions of every feature's appearance, and the one pointer to
  // the active revision. See features/appearance/store.ts.
  `CREATE TABLE appearance_revision (
    id INTEGER PRIMARY KEY,
    parent_id INTEGER,
    committed_at INTEGER NOT NULL,
    cause TEXT NOT NULL,
    activation TEXT,
    base TEXT NOT NULL,
    preset TEXT,
    edits TEXT NOT NULL,
    touched TEXT NOT NULL
  )`,
  `CREATE TABLE appearance_head (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    epoch TEXT NOT NULL,
    activation_rev INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    claim TEXT,
    switch_pending INTEGER NOT NULL,
    mirror TEXT NOT NULL
  )`,
  // The component catalog revision each appearance revision was committed
  // under. NULL on revisions from before it, read as catalog revision 1.
  `ALTER TABLE appearance_revision ADD COLUMN catalog_rev INTEGER`,

  // ---- genui (9) ------------------------------------------------------------
  // Immutable component catalog revisions; the head is the highest id. `engine`
  // is the engine version and sorted native renderer keys the revision was
  // recorded under, `state` the installed packs and the ledger. See
  // features/genui/persist.ts.
  `CREATE TABLE genui_catalog_revision (
    id INTEGER PRIMARY KEY,
    committed_at INTEGER NOT NULL,
    engine TEXT NOT NULL,
    state TEXT NOT NULL
  )`,

  // ---- background (10–13) -------------------------------------------------
  // Content addressing for theme imports; see features/background/stage.ts.
  // The hash of every row this build inserts is written with it; older rows
  // are hashed after start by features/background/hasher.ts.
  `ALTER TABLE background_media ADD COLUMN content_hash TEXT`,
  // NULL for the person's own media; a theme's activation identity otherwise.
  `ALTER TABLE background_media ADD COLUMN origin TEXT`,
  // Not UNIQUE: a library may already hold the same bytes twice.
  `CREATE INDEX background_media_content ON background_media (content_hash)`,
  // Bytes a theme import staged under a claim, and the source → content memo.
  `CREATE TABLE background_stage (
    source_key TEXT NOT NULL PRIMARY KEY,
    asset TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    mime TEXT NOT NULL,
    media_kind TEXT NOT NULL,
    size INTEGER NOT NULL,
    bytes BLOB,
    generation INTEGER NOT NULL,
    staged_at INTEGER NOT NULL
  )`,
];

/** A reviewed reason to append a migration that drops a table or column or deletes rows. */
export interface DestructiveAllowance {
  /** Why the data can go, as agreed in review. */
  reason: string;
  /** The title of the test that upgrades the populated fixture through it and asserts what is kept. */
  preservationTest: string;
}

/**
 * Appended migrations allowed to drop or delete data, keyed by index. The
 * migration test refuses a destructive append without an entry here, and an
 * entry whose preservation test does not exist. Empty today.
 */
export const DESTRUCTIVE_MIGRATIONS: Readonly<Record<number, DestructiveAllowance>> = {};

/**
 * Appended migrations allowed to create a trigger, keyed by index. A trigger
 * runs later, on ordinary writes, so what it can lose is not visible when the
 * migration runs; each one is reviewed and named with a test that fires it on
 * the populated fixture and asserts what is kept. The cleanup trigger at
 * index 5 shipped before this rule. Empty today.
 */
export const TRIGGER_MIGRATIONS: Readonly<Record<number, DestructiveAllowance>> = {};

/** Runs every pending migration. `server.ts` calls it once, before any feature registers. */
export function runMigrations(bb: BbPluginApi): void {
  bb.storage.migrate(bb.storage.database(), [...MIGRATIONS]);
}
