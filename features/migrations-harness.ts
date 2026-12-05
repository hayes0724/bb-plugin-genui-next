// Test-only fixtures for features/migrations.ts. Not imported by the plugin
// bundles.
//
// - BASELINE_MIGRATIONS: a frozen copy of indexes 0–5 as installed databases
//   ran them. `bb.storage.migrate` records a hash of every statement's exact
//   text, so a changed byte in an old statement stops the plugin loading.
// - migrationListErrors: the append-only rules, as a pure check on a list.
// - seedBaselineHost / upgradeHost / expectSeedIntact: a fake host whose
//   database ran 0–5 and holds media bytes, an active id, settings and an open
//   upload; then a reload onto a longer list, and the check that nothing was
//   lost. A new migration adds an upgrade test with these three calls.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect } from "vitest";
import plugin from "../server";
import { mp4, png } from "./background/test-helpers";
import { DEFAULT_SETTINGS, mediaUrl, type Settings, type Snapshot } from "./background/model";

export type UpgradeHost = ReturnType<typeof createFakePluginHost>;

const PLUGIN_ID = "genui-next";

/** Indexes 0–5 exactly as shipped. Never edit; compare, don't import. */
export const BASELINE_MIGRATIONS: readonly string[] = Object.freeze([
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
  `DELETE FROM background_upload`,
  `CREATE TABLE background_upload_chunk (
    upload_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    bytes BLOB NOT NULL,
    PRIMARY KEY (upload_id, chunk_index)
  )`,
  `CREATE TRIGGER background_upload_cleanup AFTER DELETE ON background_upload
   BEGIN DELETE FROM background_upload_chunk WHERE upload_id = OLD.id; END`,
]);

// ---- Append-only rules ------------------------------------------------------

const NAME = String.raw`["\`]?(\w+)["\`]?`;
const IF_NOT_EXISTS = String.raw`(?:IF\s+NOT\s+EXISTS\s+)?`;
const IF_EXISTS = String.raw`(?:IF\s+EXISTS\s+)?`;

/** Each shape a migration may take, and which of its captures are object names. */
const STATEMENT_SHAPES: readonly RegExp[] = [
  new RegExp(String.raw`^CREATE\s+TABLE\s+${IF_NOT_EXISTS}${NAME}\s*\(`, "i"),
  new RegExp(String.raw`^CREATE\s+(?:UNIQUE\s+)?INDEX\s+${IF_NOT_EXISTS}${NAME}\s+ON\s+${NAME}\s*\(`, "i"),
  new RegExp(
    String.raw`^CREATE\s+TRIGGER\s+${IF_NOT_EXISTS}${NAME}\s+(?:BEFORE|AFTER|INSTEAD\s+OF)\s+(?:DELETE|INSERT|UPDATE(?:\s+OF\s+[\w\s,]+?)?)\s+ON\s+${NAME}\s`,
    "i",
  ),
  new RegExp(String.raw`^ALTER\s+TABLE\s+${NAME}\s+RENAME\s+TO\s+${NAME}\s*$`, "i"),
  new RegExp(String.raw`^ALTER\s+TABLE\s+${NAME}\s+(?:ADD|DROP|RENAME)\s+`, "i"),
  new RegExp(String.raw`^DROP\s+(?:TABLE|INDEX|TRIGGER)\s+${IF_EXISTS}${NAME}\s*$`, "i"),
  new RegExp(String.raw`^DELETE\s+FROM\s+${NAME}(?:\s|$)`, "i"),
  new RegExp(String.raw`^INSERT\s+(?:OR\s+\w+\s+)?INTO\s+${NAME}[\s(]`, "i"),
  new RegExp(String.raw`^UPDATE\s+(?:OR\s+\w+\s+)?${NAME}\s+SET\s`, "i"),
];

/** The objects a statement creates, changes or writes, or null for an unsupported statement. */
export function migrationTargets(statement: string): string[] | null {
  for (const shape of STATEMENT_SHAPES) {
    const match = shape.exec(statement.trim());
    if (match !== null) return match.slice(1).filter((name): name is string => name !== undefined);
  }
  return null;
}

/**
 * Every way `migrations` breaks the append-only rules: indexes 0–5 must equal
 * BASELINE_MIGRATIONS byte for byte, and every statement must be a supported
 * schema or data change whose objects all start with `<feature>_`.
 */
export function migrationListErrors(migrations: readonly string[], features: readonly string[]): string[] {
  const errors: string[] = [];
  BASELINE_MIGRATIONS.forEach((statement, index) => {
    if (migrations[index] !== statement) {
      errors.push(`migration ${index} differs from the shipped statement; append a new migration instead`);
    }
  });
  migrations.forEach((statement, index) => {
    const targets = migrationTargets(statement);
    if (targets === null) {
      errors.push(`migration ${index} is not a supported schema or data change: ${JSON.stringify(statement)}`);
      return;
    }
    for (const name of targets) {
      if (!features.some((feature) => name.startsWith(`${feature}_`))) {
        errors.push(`migration ${index} touches "${name}", which does not start with a feature name`);
      }
    }
  });
  return errors;
}

// ---- Populated upgrade harness ----------------------------------------------

interface SeedMedia {
  id: string;
  name: string;
  kind: "video" | "image";
  mime: "video/mp4" | "image/png";
  bytes: Buffer;
  source: "url" | "upload";
  sourceUrl: string | null;
  createdAt: number;
}

const SEED_SETTINGS: Settings = {
  enabled: true,
  scope: "new-thread",
  halfOnNewThread: true,
  opacity: 0.6,
  glass: 0.35,
  fit: "contain",
  pauseOnBlur: false,
};

/** What seedBaselineHost writes, as rows in the 0–5 schema. */
export const BASELINE_SEED = Object.freeze({
  media: [
    {
      id: "0a1b2c3d4e5f60718293a4b5",
      name: "night-city",
      kind: "video",
      mime: "video/mp4",
      bytes: mp4(6000),
      source: "url",
      sourceUrl: "https://example.com/media/night-city.mp4",
      createdAt: 1_700_000_000_000,
    },
    {
      id: "f0e1d2c3b4a5968778695a4b",
      name: "still",
      kind: "image",
      mime: "image/png",
      bytes: png(700),
      source: "upload",
      sourceUrl: null,
      createdAt: 1_700_000_100_000,
    },
  ] satisfies SeedMedia[],
  activeId: "0a1b2c3d4e5f60718293a4b5",
  // Stored with a retired key, as an older build might have left it.
  storedSettings: { ...SEED_SETTINGS, retired: "kept in the row, dropped on read" },
  settings: SEED_SETTINGS,
  upload: {
    id: "upload-in-flight",
    name: "half-sent.mp4",
    mime: "video/mp4",
    expected: 4096,
    chunks: [mp4(2048), Buffer.alloc(1024, 7)],
    startedAt: 1_700_000_200_000,
  },
  /** Bytes the ranged read asks for, inside the active clip. */
  range: { start: 1000, end: 2999 },
});

/**
 * A fake host whose database ran BASELINE_MIGRATIONS and holds BASELINE_SEED.
 * No feature is registered; call upgradeHost to load the plugin over it.
 */
export async function seedBaselineHost(): Promise<UpgradeHost> {
  const host = createFakePluginHost({ pluginId: PLUGIN_ID });
  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, [...BASELINE_MIGRATIONS]);
  const seed = BASELINE_SEED;
  db.transaction(() => {
    const insertMedia = db.prepare(
      `INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const media of seed.media) {
      insertMedia.run(
        media.id, media.name, media.kind, media.mime, media.bytes.length, media.bytes,
        media.source, media.sourceUrl, media.createdAt,
      );
    }
    db.prepare("INSERT INTO background_state (id, settings, active_id) VALUES (1, ?, ?)").run(
      JSON.stringify(seed.storedSettings),
      seed.activeId,
    );
    const received = seed.upload.chunks.reduce((total, chunk) => total + chunk.length, 0);
    db.prepare(
      `INSERT INTO background_upload (id, name, mime, expected, received, bytes, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(seed.upload.id, seed.upload.name, seed.upload.mime, seed.upload.expected, received, Buffer.alloc(0), seed.upload.startedAt);
    const insertChunk = db.prepare(
      "INSERT INTO background_upload_chunk (upload_id, chunk_index, bytes) VALUES (?, ?, ?)",
    );
    seed.upload.chunks.forEach((chunk, index) => insertChunk.run(seed.upload.id, index, chunk));
  })();
  return host;
}

/**
 * Reloads `host` onto `migrations` (default: the shipped list), then loads the
 * root plugin exactly as BB does. A list longer than the shipped one stands in
 * for a future build. Disposes `host` and returns the replacement.
 */
export async function upgradeHost(host: UpgradeHost, migrations?: readonly string[]): Promise<UpgradeHost> {
  return host.harness.lifecycle.reload(async (bb) => {
    if (migrations !== undefined) bb.storage.migrate(bb.storage.database(), [...migrations]);
    await plugin(bb);
  });
}

/**
 * Asserts BASELINE_SEED survived: rows and bytes in the database, and, once
 * the plugin is loaded, the snapshot over RPC and a ranged media read over HTTP.
 */
export async function expectSeedIntact(host: UpgradeHost): Promise<void> {
  const db = host.bb.storage.database();
  const seed = BASELINE_SEED;

  for (const media of seed.media) {
    const row = db
      .prepare("SELECT name, mime, size, bytes, created_at FROM background_media WHERE id = ?")
      .get(media.id) as { name: string; mime: string; size: number; bytes: Buffer; created_at: number } | undefined;
    expect(row, `media ${media.id}`).toBeDefined();
    expect(row!.name).toBe(media.name);
    expect(row!.size).toBe(media.bytes.length);
    expect(row!.bytes.equals(media.bytes), `bytes of ${media.id}`).toBe(true);
  }
  const state = db.prepare("SELECT settings, active_id FROM background_state WHERE id = 1").get() as
    | { settings: string; active_id: string | null }
    | undefined;
  expect(state?.active_id).toBe(seed.activeId);
  expect(JSON.parse(state!.settings)).toEqual(seed.storedSettings);
  const chunks = db
    .prepare("SELECT chunk_index, bytes FROM background_upload_chunk WHERE upload_id = ? ORDER BY chunk_index")
    .all(seed.upload.id) as { chunk_index: number; bytes: Buffer }[];
  expect(chunks.map((chunk) => chunk.bytes.equals(seed.upload.chunks[chunk.chunk_index]!))).toEqual(
    seed.upload.chunks.map(() => true),
  );

  // A seeded host before upgradeHost has no feature loaded.
  if (!host.harness.registrations.rpcMethods.includes("background.get")) return;

  const snapshot = (await host.harness.behavior.callRpc("background.get", null)) as Snapshot;
  expect(snapshot.settings).toEqual(seed.settings);
  expect(snapshot.settings).not.toEqual(DEFAULT_SETTINGS);
  expect(snapshot.activeId).toBe(seed.activeId);
  expect(snapshot.library).toEqual(
    [...seed.media]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((media) => ({
        id: media.id,
        name: media.name,
        kind: media.kind,
        mime: media.mime,
        size: media.bytes.length,
        source: media.source,
        sourceUrl: media.sourceUrl,
        createdAt: media.createdAt,
        url: mediaUrl(PLUGIN_ID, media.id),
      })),
  );

  const active = seed.media.find((media) => media.id === seed.activeId)!;
  const { start, end } = seed.range;
  const response = await host.harness.behavior.fetchHttp("GET", `/background/media?id=${active.id}`, {
    method: "GET",
    headers: { Range: `bytes=${start}-${end}` },
  });
  expect(response.status).toBe(206);
  expect(response.headers.get("content-range")).toBe(`bytes ${start}-${end}/${active.bytes.length}`);
  expect(Buffer.from(await response.arrayBuffer()).equals(active.bytes.subarray(start, end + 1))).toBe(true);
}
