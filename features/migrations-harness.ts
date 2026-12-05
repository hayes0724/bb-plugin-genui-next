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
import Database from "better-sqlite3";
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
//
// bb runs each entry with `exec`, so one entry may hold several statements and
// a trigger holds a body of its own. The rules apply to all of them:
//
// 1. Static: the entry is split into statements (strings, comments, quoted
//    identifiers and trigger BEGIN…END bodies respected). Each statement must
//    take a supported form; each trigger-body statement must be INSERT,
//    UPDATE, DELETE or SELECT; and every object it creates or writes, and
//    every table after FROM, JOIN, INTO or REFERENCES, must start with
//    `<feature>_`.
// 2. Dynamic: each appended entry runs on a scratch database that ran the
//    entries before it and holds BASELINE_SEED. Every object it adds, changes
//    or removes in sqlite_master must be prefixed, and it must not drop a
//    table or column, lose rows or overwrite a non-NULL value unless the index
//    has a reviewed allowance (DESTRUCTIVE_MIGRATIONS in migrations.ts) with a
//    preservation test. Filling NULLs (a backfill) is not a loss.

interface Token {
  kind: "word" | "string" | "semi" | "punct" | "space";
  /** The token as the rules see it: comments become spaces, strings become ''. */
  code: string;
}

function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  const closing = (open: string) => (open === "[" ? "]" : open);
  while (at < sql.length) {
    const char = sql[at]!;
    if (char === "-" && sql[at + 1] === "-") {
      const end = sql.indexOf("\n", at);
      at = end < 0 ? sql.length : end;
      tokens.push({ kind: "space", code: " " });
    } else if (char === "/" && sql[at + 1] === "*") {
      const end = sql.indexOf("*/", at + 2);
      at = end < 0 ? sql.length : end + 2;
      tokens.push({ kind: "space", code: " " });
    } else if (char === "'" || char === '"' || char === "`" || char === "[") {
      const close = closing(char);
      let end = at + 1;
      for (;;) {
        const found = sql.indexOf(close, end);
        if (found < 0) {
          end = sql.length;
          break;
        }
        if (close !== "]" && sql[found + 1] === close) {
          end = found + 2;
          continue;
        }
        end = found + 1;
        break;
      }
      const inner = sql.slice(at + 1, end - 1);
      tokens.push(
        char === "'"
          ? { kind: "string", code: "''" }
          : { kind: "word", code: /^\w+$/.test(inner) ? inner : `"${inner}"` },
      );
      at = end;
    } else if (/\w/.test(char)) {
      let end = at;
      while (end < sql.length && /\w/.test(sql[end]!)) end += 1;
      tokens.push({ kind: "word", code: sql.slice(at, end) });
      at = end;
    } else if (/\s/.test(char)) {
      while (at < sql.length && /\s/.test(sql[at]!)) at += 1;
      tokens.push({ kind: "space", code: " " });
    } else {
      tokens.push({ kind: char === ";" ? "semi" : "punct", code: char });
      at += 1;
    }
  }
  return tokens;
}

const isWord = (token: Token | undefined, ...words: string[]) =>
  token?.kind === "word" && words.includes(token.code.toUpperCase());
const meaningful = (tokens: Token[]) => tokens.filter((token) => token.kind !== "space");
const codeOf = (tokens: Token[]) => tokens.map((token) => token.code).join("").replace(/\s+/g, " ").trim();

/**
 * Splits tokens into statements on top-level semicolons. Inside a CREATE
 * TRIGGER, BEGIN and CASE open a block and END closes one, so the body's
 * semicolons stay inside the trigger statement.
 */
function splitTokens(tokens: Token[]): Token[][] {
  const statements: Token[][] = [];
  let current: Token[] = [];
  let depth = 0;
  const isTrigger = () => {
    const words = meaningful(current).slice(0, 3).map((token) => token.code.toUpperCase());
    return words[0] === "CREATE" && (words[1] === "TRIGGER" || (/^TEMP(ORARY)?$/.test(words[1] ?? "") && words[2] === "TRIGGER"));
  };
  for (const token of tokens) {
    if (token.kind === "semi" && depth === 0) {
      if (meaningful(current).length > 0) statements.push(current);
      current = [];
      continue;
    }
    current.push(token);
    if (token.kind === "word" && isTrigger()) {
      if (isWord(token, "BEGIN", "CASE")) depth += 1;
      else if (isWord(token, "END")) depth = Math.max(0, depth - 1);
    }
  }
  if (meaningful(current).length > 0) statements.push(current);
  return statements;
}

/** Splits one migration entry into its statements' code. Exported for tests. */
export function splitStatements(sql: string): string[] {
  return splitTokens(tokenize(sql)).map(codeOf);
}

const NAME = String.raw`(?:main\.)?(\w+|"[^"]*")`;
const IF_NOT_EXISTS = String.raw`(?:IF NOT EXISTS )?`;
const IF_EXISTS = String.raw`(?:IF EXISTS )?`;

/** The forms a top-level statement may take; captures are the objects it creates or writes. */
const STATEMENT_SHAPES: readonly RegExp[] = [
  new RegExp(String.raw`^CREATE TABLE ${IF_NOT_EXISTS}${NAME} ?\(`, "i"),
  new RegExp(String.raw`^CREATE (?:UNIQUE )?INDEX ${IF_NOT_EXISTS}${NAME} ON ${NAME} ?\(`, "i"),
  new RegExp(
    String.raw`^CREATE TRIGGER ${IF_NOT_EXISTS}${NAME} (?:BEFORE |AFTER |INSTEAD OF )?(?:DELETE|INSERT|UPDATE(?: OF [\w ,"]+?)?) ON ${NAME} `,
    "i",
  ),
  new RegExp(String.raw`^ALTER TABLE ${NAME} RENAME TO ${NAME}$`, "i"),
  new RegExp(String.raw`^ALTER TABLE ${NAME} (?:ADD|DROP|RENAME) `, "i"),
  new RegExp(String.raw`^DROP (?:TABLE|INDEX|TRIGGER) ${IF_EXISTS}${NAME}$`, "i"),
  ...dmlShapes(),
];

/** The forms a trigger-body statement may take. */
function dmlShapes(): RegExp[] {
  return [
    new RegExp(String.raw`^DELETE FROM ${NAME}(?: |$)`, "i"),
    new RegExp(String.raw`^INSERT (?:OR \w+ )?INTO ${NAME} ?[(]?`, "i"),
    new RegExp(String.raw`^UPDATE (?:OR \w+ )?${NAME} SET `, "i"),
  ];
}
const BODY_SHAPES: readonly RegExp[] = [...dmlShapes(), /^SELECT /i];

/** Every table named after FROM, JOIN, INTO or REFERENCES, including comma-separated FROM lists. */
function referencedTables(tokens: Token[]): string[] {
  const words = meaningful(tokens);
  const names: string[] = [];
  const nameAt = (index: number) => {
    let token = words[index];
    if (token?.kind === "word" && token.code.toLowerCase() === "main" && words[index + 1]?.code === ".") token = words[index + 2];
    return token?.kind === "word" && !isWord(token, "SELECT", "VALUES", "WITH") ? token.code : null;
  };
  for (let index = 0; index < words.length; index += 1) {
    const token = words[index]!;
    if (isWord(token, "JOIN", "INTO", "REFERENCES")) {
      const name = nameAt(index + 1);
      if (name !== null) names.push(name);
    } else if (isWord(token, "FROM")) {
      // FROM a [alias], b [alias] … until a clause keyword or the end.
      let cursor = index + 1;
      for (;;) {
        if (words[cursor]?.code === "(") {
          let depth = 0;
          do {
            if (words[cursor]?.code === "(") depth += 1;
            if (words[cursor]?.code === ")") depth -= 1;
            cursor += 1;
          } while (depth > 0 && cursor < words.length);
        } else {
          const name = nameAt(cursor);
          if (name !== null) names.push(name);
        }
        let depth = 0;
        while (cursor < words.length) {
          const next = words[cursor]!;
          if (next.code === "(") depth += 1;
          if (next.code === ")") {
            if (depth === 0) break;
            depth -= 1;
          }
          if (depth === 0 && (next.code === "," || isWord(next, "WHERE", "GROUP", "ORDER", "LIMIT", "JOIN", "ON", "UNION", "EXCEPT", "INTERSECT", "WINDOW", "HAVING", "RETURNING", "SET", "LEFT", "INNER", "CROSS", "NATURAL", "END"))) break;
          cursor += 1;
        }
        if (words[cursor]?.code !== ",") break;
        cursor += 1;
      }
    }
  }
  return names;
}

/** Statements that lose data by their form, whatever the fixture holds. */
const DESTRUCTIVE_FORMS: readonly RegExp[] = [
  /^DROP TABLE /i,
  /^ALTER TABLE \S+ DROP /i,
  /^DELETE FROM \S+$/i,
];

const prefixed = (name: string, features: readonly string[]) =>
  features.some((feature) => name.replace(/^"|"$/g, "").toLowerCase().startsWith(`${feature.toLowerCase()}_`));

/** Static rules for one entry. */
function staticErrors(entry: string, index: number, features: readonly string[], appended: boolean): { errors: string[]; destructive: string[] } {
  const errors: string[] = [];
  const destructive: string[] = [];
  const statements = splitTokens(tokenize(entry));
  if (statements.length === 0) errors.push(`migration ${index} is empty`);
  for (const statementTokens of statements) {
    const code = codeOf(statementTokens);
    const shape = STATEMENT_SHAPES.find((candidate) => candidate.test(code));
    if (shape === undefined) {
      errors.push(`migration ${index} has a statement outside the supported forms: ${JSON.stringify(code.slice(0, 120))}`);
      continue;
    }
    const targets = shape.exec(code)!.slice(1).filter((name): name is string => name !== undefined);
    if (/^CREATE TRIGGER /i.test(code)) {
      const begin = statementTokens.findIndex((token) => isWord(token, "BEGIN"));
      const ends = statementTokens.flatMap((token, at) => (isWord(token, "END") ? [at] : []));
      const end = ends.at(-1) ?? -1;
      const body = begin < 0 ? [] : splitTokens(statementTokens.slice(begin + 1, end > begin ? end : undefined));
      if (begin < 0) errors.push(`migration ${index} has a trigger without a BEGIN … END body`);
      for (const bodyTokens of body) {
        const bodyCode = codeOf(bodyTokens);
        const bodyShape = BODY_SHAPES.find((candidate) => candidate.test(bodyCode));
        if (bodyShape === undefined) {
          errors.push(`migration ${index} has a trigger statement outside INSERT, UPDATE, DELETE and SELECT: ${JSON.stringify(bodyCode.slice(0, 120))}`);
          continue;
        }
        targets.push(...bodyShape.exec(bodyCode)!.slice(1).filter((name): name is string => name !== undefined));
      }
    }
    for (const name of [...targets, ...referencedTables(statementTokens)]) {
      if (!prefixed(name, features)) {
        errors.push(`migration ${index} touches "${name.replace(/^"|"$/g, "")}", which does not start with a feature name`);
      }
    }
    if (appended && DESTRUCTIVE_FORMS.some((form) => form.test(code))) destructive.push(code.slice(0, 80));
  }
  return { errors, destructive };
}

type SchemaRow = { type: string; name: string; tbl_name: string; sql: string | null };

function schemaOf(db: Database.Database): Map<string, SchemaRow> {
  const rows = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all() as SchemaRow[];
  return new Map(rows.map((row) => [`${row.type}:${row.name}`, row]));
}

function rowCounts(db: Database.Database): Map<string, number> {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
  return new Map(tables.map(({ name }) => [name, (db.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }).n]));
}

/** Every row by rowid, for tables that have one. */
function rowsOf(db: Database.Database, table: string): Map<number, Record<string, unknown>> | null {
  try {
    const rows = db.prepare(`SELECT rowid AS "__rowid", * FROM "${table}"`).all() as Array<Record<string, unknown>>;
    return new Map(rows.map(({ __rowid, ...row }) => [__rowid as number, row]));
  } catch {
    return null; // WITHOUT ROWID
  }
}

const sameValue = (a: unknown, b: unknown) =>
  Buffer.isBuffer(a) && Buffer.isBuffer(b) ? a.equals(b) : a === b;

function columnsOf(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((row) => row.name);
}

/** Dynamic rules: run each appended entry on the populated scratch database. */
function dynamicErrors(migrations: readonly string[], features: readonly string[]): { errors: string[]; destructive: Map<number, string[]> } {
  const errors: string[] = [];
  const destructive = new Map<number, string[]>();
  const db = new Database(":memory:");
  try {
    for (const statement of BASELINE_MIGRATIONS) db.exec(statement);
    insertSeedRows(db);
    for (let index = BASELINE_MIGRATIONS.length; index < migrations.length; index += 1) {
      const beforeSchema = schemaOf(db);
      const beforeCounts = rowCounts(db);
      const beforeColumns = new Map([...beforeCounts.keys()].map((table) => [table, columnsOf(db, table)]));
      const beforeRows = new Map([...beforeCounts.keys()].map((table) => [table, rowsOf(db, table)]));
      try {
        db.exec(migrations[index]!);
      } catch (error) {
        errors.push(`migration ${index} does not run on the populated schema: ${(error as Error).message}`);
        return { errors, destructive };
      }
      const afterSchema = schemaOf(db);
      const afterCounts = rowCounts(db);
      for (const key of new Set([...beforeSchema.keys(), ...afterSchema.keys()])) {
        const before = beforeSchema.get(key);
        const after = afterSchema.get(key);
        if (before?.sql === after?.sql) continue;
        for (const name of new Set([before?.name, before?.tbl_name, after?.name, after?.tbl_name])) {
          if (name !== undefined && !prefixed(name, features)) {
            errors.push(`migration ${index} changes "${name}" in the schema, which does not start with a feature name`);
          }
        }
      }
      const lost: string[] = [];
      for (const [table, count] of beforeCounts) {
        const now = afterCounts.get(table);
        if (now !== undefined && now < count) lost.push(`${count - now} row(s) of ${table}`);
        if (now !== undefined) {
          // Counted, not named: RENAME COLUMN keeps the data.
          const before = beforeColumns.get(table)!;
          const after = columnsOf(db, table);
          if (after.length < before.length) {
            lost.push(`column(s) ${before.filter((column) => !after.includes(column)).join(", ")} of ${table}`);
          }
        }
      }
      // A value that was there and is now different is lost too; filling a
      // NULL (a backfill of a new or empty column) is not.
      for (const [table, rows] of beforeRows) {
        if (rows === null || !afterCounts.has(table)) continue;
        const after = rowsOf(db, table);
        if (after === null) continue;
        let overwritten = 0;
        for (const [rowid, row] of rows) {
          const now = after.get(rowid);
          if (now === undefined) continue;
          for (const [column, value] of Object.entries(row)) {
            if (value !== null && column in now && !sameValue(value, now[column])) overwritten += 1;
          }
        }
        if (overwritten > 0) lost.push(`${overwritten} value(s) of ${table} overwritten`);
      }
      const total = (counts: Map<string, number>) => [...counts.values()].reduce((sum, n) => sum + n, 0);
      if (total(afterCounts) < total(beforeCounts)) lost.push(`${total(beforeCounts) - total(afterCounts)} row(s) in all`);
      if (lost.length > 0) destructive.set(index, lost);
    }
  } finally {
    db.close();
  }
  return { errors, destructive };
}

/** A reviewed allowance for an appended migration that drops or deletes data. */
export interface DestructiveAllowanceLike {
  reason: string;
  preservationTest: string;
}

/**
 * Every way `migrations` breaks the append-only rules. Indexes 0–5 must equal
 * BASELINE_MIGRATIONS byte for byte; every statement in every entry must pass
 * the static rules; every appended entry must pass the dynamic rules, and one
 * that drops or deletes data needs an entry in `allowances`.
 */
export function migrationListErrors(
  migrations: readonly string[],
  features: readonly string[],
  allowances: Readonly<Record<number, DestructiveAllowanceLike>> = {},
): string[] {
  const errors: string[] = [];
  BASELINE_MIGRATIONS.forEach((statement, index) => {
    if (migrations[index] !== statement) {
      errors.push(`migration ${index} differs from the shipped statement; append a new migration instead`);
    }
  });
  const destructive = new Map<number, string[]>();
  migrations.forEach((entry, index) => {
    const appended = index >= BASELINE_MIGRATIONS.length;
    const result = staticErrors(entry, index, features, appended);
    errors.push(...result.errors);
    if (result.destructive.length > 0) destructive.set(index, result.destructive);
  });
  if (errors.length > 0) return [...new Set(errors)];
  const dynamic = dynamicErrors(migrations, features);
  errors.push(...dynamic.errors);
  for (const [index, lost] of dynamic.destructive) destructive.set(index, [...(destructive.get(index) ?? []), ...lost]);
  for (const [index, what] of destructive) {
    if (allowances[index] === undefined) {
      errors.push(
        `migration ${index} drops, deletes or overwrites data (${what.join("; ")}); it needs a reviewed allowance in DESTRUCTIVE_MIGRATIONS with a preservation test`,
      );
    }
  }
  return [...new Set(errors)];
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

/** Writes BASELINE_SEED as rows in the 0–5 schema. */
function insertSeedRows(db: Database.Database): void {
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
    db.prepare(
      `INSERT INTO background_upload (id, name, mime, expected, received, bytes, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(seed.upload.id, seed.upload.name, seed.upload.mime, seed.upload.expected, uploadReceived(), Buffer.alloc(0), seed.upload.startedAt);
    const insertChunk = db.prepare(
      "INSERT INTO background_upload_chunk (upload_id, chunk_index, bytes) VALUES (?, ?, ?)",
    );
    seed.upload.chunks.forEach((chunk, index) => insertChunk.run(seed.upload.id, index, chunk));
  })();
}

const uploadReceived = () => BASELINE_SEED.upload.chunks.reduce((total, chunk) => total + chunk.length, 0);

/**
 * A fake host whose database ran BASELINE_MIGRATIONS and holds BASELINE_SEED.
 * No feature is registered; call upgradeHost to load the plugin over it.
 */
export async function seedBaselineHost(): Promise<UpgradeHost> {
  const host = createFakePluginHost({ pluginId: PLUGIN_ID });
  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, [...BASELINE_MIGRATIONS]);
  insertSeedRows(db);
  return host;
}

/**
 * Reloads `host` onto `migrations` (default: the shipped list), then loads the
 * root plugin exactly as BB does. A list longer than the shipped one stands in
 * for a future build. Disposes `host` and returns the replacement, after
 * expectSeedIntact passes on it; `verify: false` skips that for a test of a
 * reviewed destructive migration, which asserts what it keeps itself.
 */
export async function upgradeHost(
  host: UpgradeHost,
  migrations?: readonly string[],
  { verify = true }: { verify?: boolean } = {},
): Promise<UpgradeHost> {
  const next = await host.harness.lifecycle.reload(async (bb) => {
    if (migrations !== undefined) bb.storage.migrate(bb.storage.database(), [...migrations]);
    await plugin(bb);
  });
  if (verify) {
    try {
      await expectSeedIntact(next);
    } catch (error) {
      await next.harness.lifecycle.dispose();
      throw error;
    }
  }
  return next;
}

/** Asserts every BASELINE_SEED row survived with its bytes: media, state, the upload and its chunks. */
export function expectSeedRows(host: UpgradeHost): void {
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
  const tableExists = (name: string) =>
    db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
  expect(tableExists("background_upload"), "table background_upload").toBe(true);
  expect(tableExists("background_upload_chunk"), "table background_upload_chunk").toBe(true);
  const upload = db
    .prepare("SELECT name, mime, expected, received, started_at FROM background_upload WHERE id = ?")
    .get(seed.upload.id);
  expect(upload, "the open upload in background_upload").toEqual({
    name: seed.upload.name,
    mime: seed.upload.mime,
    expected: seed.upload.expected,
    received: uploadReceived(),
    started_at: seed.upload.startedAt,
  });
  const chunks = db
    .prepare("SELECT chunk_index, bytes FROM background_upload_chunk WHERE upload_id = ? ORDER BY chunk_index")
    .all(seed.upload.id) as { chunk_index: number; bytes: Buffer }[];
  expect(chunks.map((chunk) => chunk.chunk_index), "chunks of the open upload in background_upload_chunk").toEqual(
    seed.upload.chunks.map((_, index) => index),
  );
  chunks.forEach((chunk) => {
    expect(chunk.bytes.equals(seed.upload.chunks[chunk.chunk_index]!), `bytes of chunk ${chunk.chunk_index}`).toBe(true);
  });
}

/**
 * Asserts BASELINE_SEED survived an upgrade: every row (expectSeedRows), the
 * snapshot over RPC and a ranged media read over HTTP. The plugin must be
 * loaded (upgradeHost does that).
 */
export async function expectSeedIntact(host: UpgradeHost): Promise<void> {
  if (!host.harness.registrations.rpcMethods.includes("background.get")) {
    throw new Error("expectSeedIntact: the plugin is not loaded; call upgradeHost first, or expectSeedRows for rows only");
  }
  expectSeedRows(host);
  const seed = BASELINE_SEED;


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
