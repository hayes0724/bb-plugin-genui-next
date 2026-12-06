// The appearance store's table test: every row is an interleaving written out
// step by step, run against a real SQLite database holding the shipped
// migrations. A numbered row name is the interleaving's number in the design
// notes; the name itself says what happens.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { MIGRATIONS } from "../migrations";
import { backgroundCopy } from "../background/legacy-copy";
import { appearancePaths } from "./paths";
import {
  createAppearanceStore,
  type AppearanceStore,
  type AppearanceView,
  type Basis,
  type PathSpec,
  type WriteOutcome,
} from "./store";

const M = "0a1b2c3d4e5f60718293a4b5";
const N = "f0e1d2c3b4a5968778695a4b";

const opened: Database.Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  opened.splice(0).forEach((db) => db.close());
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

function database(path = ":memory:"): Database.Database {
  const db = new Database(path);
  opened.push(db);
  return db;
}

function migrate(db: Database.Database): void {
  for (const statement of MIGRATIONS) db.exec(statement);
}

let epochs = 0;
function store(db: Database.Database, paths: readonly PathSpec[] = appearancePaths): AppearanceStore {
  return createAppearanceStore(db, { paths, copy: backgroundCopy, newEpoch: () => `epoch-${(epochs += 1)}`, keep: 50 });
}

function addMedia(s: AppearanceStore, db: Database.Database, id: string): void {
  s.transact((tx) => {
    db.prepare(
      `INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at)
       VALUES (?, 'clip', 'video', 'video/mp4', 1, x'00', 'upload', NULL, 1)`,
    ).run(id);
    tx.bumpSeq();
  });
}

function removeMedia(s: AppearanceStore, db: Database.Database, id: string): void {
  s.transact((tx) => {
    db.prepare("DELETE FROM background_media WHERE id = ?").run(id);
    tx.bumpSeq();
  });
}

// ---- The table --------------------------------------------------------------

type Expected =
  | { ok: true; changed: boolean }
  | { conflict: "leaf" | "activation" | "epoch"; paths: Record<string, unknown> }
  | { invalid: string[] };

type Step =
  /** Records the head's basis under a name, as a client that read it would hold it. */
  | { look: string }
  | { write: Record<string, unknown>; inherit?: string[]; basis?: string; expect: Expected }
  | { claim: string; as: string }
  | { publish: string; identity: string; preset: Record<string, unknown>; expect: "ok" | "superseded" }
  | { addMedia: string }
  | { removeMedia: string }
  /** A server start: a fresh epoch, the startup import. */
  | { restart: true; paths?: readonly PathSpec[] }
  /** An older build writing background_state directly. */
  | { legacy: { settings: Record<string, unknown>; activeId: string | null } };

interface Row {
  name: string;
  /** background_state as an older build left it, before the first start. */
  legacy?: { settings: Record<string, unknown>; activeId: string | null };
  media?: string[];
  steps: Step[];
  final: {
    values?: Record<string, unknown>;
    sources?: Record<string, string>;
    issues?: Array<{ path: string; layer: string; kind: string; requested?: unknown }>;
    revision?: number;
    seq?: number;
    activationRev?: number;
    edits?: Record<string, unknown>;
    base?: Record<string, unknown>;
    legacyRow?: { settings: Record<string, unknown>; activeId: string | null };
  };
}

const rows: Row[] = [
  {
    name: "fresh install: factory values, no media",
    steps: [],
    final: {
      values: { "background.opacity": 1, "background.media": null, "genui.catalog": null },
      sources: { "background.opacity": "default", "background.media": "default" },
      revision: 1,
      seq: 1,
      base: {},
    },
  },
  {
    name: "seed: legacy settings become base entries, unknown and invalid keys dropped",
    legacy: { settings: { opacity: 0.6, glass: 7, retired: "x", fit: "contain" }, activeId: M },
    media: [M],
    steps: [],
    final: {
      base: { "background.opacity": 0.6, "background.fit": "contain", "background.media": M },
      values: { "background.opacity": 0.6, "background.glass": 0, "background.media": M },
      legacyRow: {
        settings: { enabled: true, scope: "all", halfOnNewThread: false, opacity: 0.6, glass: 0, fit: "contain", pauseOnBlur: true },
        activeId: M,
      },
    },
  },
  {
    name: "1: two blind writers on one leaf: the later commit wins",
    steps: [
      { write: { "background.opacity": 0.5 }, expect: { ok: true, changed: true } },
      { write: { "background.opacity": 0.7 }, expect: { ok: true, changed: true } },
    ],
    final: { values: { "background.opacity": 0.7 }, revision: 3, seq: 3 },
  },
  {
    name: "2: two checked writers on the same leaf: the second conflicts with the first's value",
    steps: [
      { look: "w" },
      { write: { "background.glass": 0.3 }, basis: "w", expect: { ok: true, changed: true } },
      { write: { "background.glass": 0.8 }, basis: "w", expect: { conflict: "leaf", paths: { "background.glass": 0.3 } } },
    ],
    final: { values: { "background.glass": 0.3 }, revision: 2, seq: 2 },
  },
  {
    name: "3: two checked writers on different leaves merge",
    steps: [
      { look: "w" },
      { write: { "background.glass": 0.3 }, basis: "w", expect: { ok: true, changed: true } },
      { write: { "background.opacity": 0.4 }, basis: "w", expect: { ok: true, changed: true } },
    ],
    final: { values: { "background.glass": 0.3, "background.opacity": 0.4 }, revision: 3 },
  },
  {
    name: "4: a reset after the basis still conflicts, though the value looks unchanged",
    steps: [
      { look: "w" },
      { write: { "background.fit": "contain" }, expect: { ok: true, changed: true } },
      { write: {}, inherit: ["background.fit"], expect: { ok: true, changed: true } },
      { write: { "background.fit": "contain" }, basis: "w", expect: { conflict: "leaf", paths: { "background.fit": "cover" } } },
    ],
    final: { values: { "background.fit": "cover" }, base: {} },
  },
  {
    name: "a change with one conflicting path is rejected whole",
    steps: [
      { look: "w" },
      { write: { "background.glass": 0.3 }, expect: { ok: true, changed: true } },
      {
        write: { "background.glass": 0.9, "background.opacity": 0.4 },
        basis: "w",
        expect: { conflict: "leaf", paths: { "background.glass": 0.3 } },
      },
    ],
    final: { values: { "background.opacity": 1, "background.glass": 0.3 } },
  },
  {
    name: "10: blind media selections: the later commit is active",
    media: [M, N],
    steps: [
      { write: { "background.media": M }, expect: { ok: true, changed: true } },
      { write: { "background.media": N }, expect: { ok: true, changed: true } },
    ],
    final: { values: { "background.media": N } },
  },
  {
    name: "invalid values and unknown or missing references are refused whole",
    media: [M],
    steps: [
      { write: { "background.opacity": 3 }, expect: { invalid: ["background.opacity"] } },
      { write: { "background.nope": 1 }, expect: { invalid: ["background.nope"] } },
      { write: { "background.media": N, "background.glass": 0.2 }, expect: { invalid: ["background.media"] } },
      { write: { "genui.catalog": 3 }, expect: { invalid: ["genui.catalog"] } },
    ],
    final: { revision: 1, seq: 1, values: { "background.glass": 0 } },
  },
  {
    name: "22: an identical value is a no-op: no revision, no seq",
    steps: [
      { write: { "background.opacity": 0.5 }, expect: { ok: true, changed: true } },
      { write: { "background.opacity": 0.5 }, expect: { ok: true, changed: false } },
      { write: {}, inherit: ["background.glass"], expect: { ok: true, changed: false } },
    ],
    final: { revision: 2, seq: 2 },
  },
  {
    name: "11: a same-theme refresh racing a user edit keeps the edit",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.5 }, expect: "ok" },
      { claim: "theme:a", as: "g2" },
      { write: { "background.glass": 0.2 }, expect: { ok: true, changed: true } },
      { publish: "g2", identity: "theme:a", preset: { "background.glass": 0.6 }, expect: "ok" },
    ],
    final: { values: { "background.glass": 0.2 }, sources: { "background.glass": "edit" }, edits: { "background.glass": 0.2 } },
  },
  {
    name: "12: a switch retires older edits and carries an edit made after its claim",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: {}, expect: "ok" },
      { write: { "background.opacity": 0.3 }, expect: { ok: true, changed: true } },
      { claim: "theme:b", as: "g2" },
      { write: { "background.glass": 0.4 }, expect: { ok: true, changed: true } },
      { publish: "g2", identity: "theme:b", preset: { "background.fit": "contain" }, expect: "ok" },
    ],
    final: {
      edits: { "background.glass": 0.4 },
      values: { "background.opacity": 1, "background.glass": 0.4, "background.fit": "contain" },
    },
  },
  {
    name: "12a: a checked write based before a theme change conflicts as a whole",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: {}, expect: "ok" },
      { look: "editor" },
      { claim: "theme:b", as: "g2" },
      { publish: "g2", identity: "theme:b", preset: { "background.glass": 0.5 }, expect: "ok" },
      { write: { "background.opacity": 0.3 }, basis: "editor", expect: { conflict: "activation", paths: { "background.opacity": 1 } } },
      { write: { "background.opacity": 0.3 }, expect: { ok: true, changed: true } },
    ],
    final: { edits: { "background.opacity": 0.3 } },
  },
  {
    name: "12b: the same stale write after a same-theme refresh applies",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: {}, expect: "ok" },
      { look: "editor" },
      { claim: "theme:a", as: "g2" },
      { publish: "g2", identity: "theme:a", preset: { "background.opacity": 0.8 }, expect: "ok" },
      { write: { "background.opacity": 0.3 }, basis: "editor", expect: { ok: true, changed: true } },
    ],
    final: { values: { "background.opacity": 0.3 }, sources: { "background.opacity": "edit" } },
  },
  {
    name: "13: A→B→A with every run claimed: only the newest publishes",
    steps: [
      { claim: "theme:a", as: "g1" },
      { claim: "theme:b", as: "g2" },
      { claim: "theme:a", as: "g3" },
      { publish: "g2", identity: "theme:b", preset: { "background.glass": 0.9 }, expect: "superseded" },
      { publish: "g3", identity: "theme:a", preset: { "background.glass": 0.1 }, expect: "ok" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.2 }, expect: "superseded" },
    ],
    final: { values: { "background.glass": 0.1 } },
  },
  {
    name: "13a: A→B→A where B never published restores shipped A",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.5 }, expect: "ok" },
      { write: { "background.glass": 0.2 }, expect: { ok: true, changed: true } },
      { claim: "theme:b", as: "g2" },
      { claim: "theme:a", as: "g3" },
      { write: { "background.opacity": 0.6 }, expect: { ok: true, changed: true } },
      { publish: "g3", identity: "theme:a", preset: { "background.glass": 0.5 }, expect: "ok" },
    ],
    final: {
      edits: { "background.opacity": 0.6 },
      values: { "background.glass": 0.5, "background.opacity": 0.6 },
      activationRev: 5,
    },
  },
  {
    name: "18: removing the selected base media changes no layer and shows no background",
    media: [M],
    steps: [
      { write: { "background.media": M }, expect: { ok: true, changed: true } },
      { removeMedia: M },
      { write: { "background.media": M }, expect: { invalid: ["background.media"] } },
    ],
    final: {
      base: { "background.media": M },
      values: { "background.media": null },
      sources: { "background.media": "fallback" },
      issues: [{ path: "background.media", layer: "base", kind: "missing", requested: M }],
      revision: 2,
      seq: 3,
      legacyRow: {
        settings: { enabled: true, scope: "all", halfOnNewThread: false, opacity: 1, glass: 0, fit: "cover", pauseOnBlur: true },
        activeId: null,
      },
    },
  },
  {
    name: "19: a preset's missing clip shows the plain backdrop, not the base's media",
    media: [M, N],
    steps: [
      { write: { "background.media": N }, expect: { ok: true, changed: true } },
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.media": M }, expect: "ok" },
      { removeMedia: M },
    ],
    final: {
      values: { "background.media": null },
      sources: { "background.media": "fallback" },
      issues: [{ path: "background.media", layer: "preset", kind: "missing", requested: M }],
    },
  },
  {
    name: "a stored value that fails its schema (narrowed by an upgrade) falls through to the next layer",
    steps: [
      { write: { "background.opacity": 0.9 }, expect: { ok: true, changed: true } },
      { restart: true, paths: withMax("background.opacity", 0.8) },
    ],
    final: {
      values: { "background.opacity": 1 },
      sources: { "background.opacity": "default" },
      issues: [{ path: "background.opacity", layer: "base", kind: "invalid" }],
      revision: 2,
    },
  },
  {
    name: "a preset's invalid values are dropped at publish and the rest apply",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.opacity": 42, "background.glass": 0.4, "background.nope": 1 }, expect: "ok" },
    ],
    final: { values: { "background.opacity": 1, "background.glass": 0.4 } },
  },
  {
    name: "20a: after a restart, a write based on the old epoch conflicts",
    steps: [
      { look: "before" },
      { restart: true },
      { write: { "background.opacity": 0.3 }, basis: "before", expect: { conflict: "epoch", paths: { "background.opacity": 1 } } },
    ],
    final: { values: { "background.opacity": 1 } },
  },
  {
    name: "21: a basis above the head is invalid",
    steps: [
      { look: "w" },
      { write: { "background.opacity": 0.3 }, basis: "future", expect: { invalid: ["expected"] } },
    ],
    final: { revision: 1 },
  },
  {
    name: "23: a changed default with an untouched copy imports nothing",
    steps: [
      { restart: true, paths: withDefault("background.glass", 0.25) },
    ],
    final: { values: { "background.glass": 0.25 }, sources: { "background.glass": "default" }, base: {}, revision: 1 },
  },
  {
    name: "24: an older build's change to the copy is imported once, as one blind write",
    media: [M],
    steps: [
      { write: { "background.opacity": 0.5 }, expect: { ok: true, changed: true } },
      { legacy: { settings: { enabled: true, scope: "all", halfOnNewThread: false, opacity: 0.5, glass: 0.7, fit: "cover", pauseOnBlur: true }, activeId: M } },
      { restart: true },
      { restart: true },
    ],
    final: {
      base: { "background.opacity": 0.5, "background.glass": 0.7, "background.media": M },
      revision: 3,
    },
  },
];

/** The registry with one number leaf's maximum lowered, as a later build might ship it. */
function withMax(path: string, max: number): PathSpec[] {
  return appearancePaths.map((spec) => (spec.path === path ? { ...spec, schema: z.number().min(0.1).max(max) } : spec));
}

/** The registry with one leaf's default changed, as a later build might ship it. */
function withDefault(path: string, value: unknown): PathSpec[] {
  return appearancePaths.map((spec) => (spec.path === path ? { ...spec, default: value } : spec));
}

function outcomeOf(outcome: WriteOutcome): Expected {
  if (outcome.ok) return { ok: true, changed: outcome.changed };
  if (outcome.code === "conflict") {
    return { conflict: outcome.reason, paths: Object.fromEntries(outcome.conflicts.map((c) => [c.path, c.current])) };
  }
  return { invalid: outcome.issues.map((issue) => issue.path) };
}

function legacyRow(db: Database.Database) {
  const row = db.prepare("SELECT settings, active_id FROM background_state WHERE id = 1").get() as
    | { settings: string; active_id: string | null }
    | undefined;
  return row === undefined ? undefined : { settings: JSON.parse(row.settings), activeId: row.active_id };
}

function run(row: Row): { view: AppearanceView; db: Database.Database } {
  const db = database();
  migrate(db);
  if (row.legacy !== undefined) {
    db.prepare("INSERT INTO background_state (id, settings, active_id) VALUES (1, ?, ?)").run(
      JSON.stringify(row.legacy.settings),
      row.legacy.activeId,
    );
  }
  let s = store(db);
  for (const id of row.media ?? []) {
    db.prepare(
      `INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at)
       VALUES (?, 'clip', 'video', 'video/mp4', 1, x'00', 'upload', NULL, 1)`,
    ).run(id);
  }
  s.start();
  const bases = new Map<string, Basis>();
  const claims = new Map<string, { generation: number; expected: number }>();
  row.steps.forEach((step, index) => {
    const at = `${row.name}, step ${index}`;
    if ("look" in step) {
      const view = s.read();
      bases.set(step.look, { epoch: view.epoch, revision: view.revision });
    } else if ("write" in step) {
      const basis =
        step.basis === undefined
          ? null
          : step.basis === "future"
            ? { epoch: s.read().epoch, revision: s.read().revision + 5 }
            : bases.get(step.basis)!;
      const { value } = s.transact((tx) =>
        tx.write({ expected: basis, set: step.write, inherit: step.inherit ?? [], cause: "edit" }),
      );
      expect(outcomeOf(value), at).toEqual(step.expect);
    } else if ("claim" in step) {
      claims.set(step.as, s.claim(step.claim));
    } else if ("publish" in step) {
      const claim = claims.get(step.publish)!;
      const outcome = s.publishPreset({
        generation: claim.generation,
        expected: claim.expected,
        activation: { identity: step.identity },
        preset: step.preset,
      });
      expect(outcome.ok ? "ok" : outcome.code, at).toBe(step.expect);
    } else if ("addMedia" in step) {
      addMedia(s, db, step.addMedia);
    } else if ("removeMedia" in step) {
      removeMedia(s, db, step.removeMedia);
    } else if ("restart" in step) {
      s = store(db, step.paths);
      s.start();
    } else if ("legacy" in step) {
      db.prepare("UPDATE background_state SET settings = ?, active_id = ? WHERE id = 1").run(
        JSON.stringify(step.legacy.settings),
        step.legacy.activeId,
      );
    }
  });
  return { view: s.read(), db };
}

describe("appearance store", () => {
  it.each(rows.map((row) => [row.name, row] as const))("%s", (_name, row) => {
    const { view, db } = run(row);
    const { final } = row;
    if (final.values) expect(view.values).toMatchObject(final.values);
    if (final.sources) expect(view.sources).toMatchObject(final.sources);
    if (final.issues) expect(view.issues).toEqual(final.issues.map((issue) => expect.objectContaining(issue)));
    if (final.revision !== undefined) expect(view.revision).toBe(final.revision);
    if (final.seq !== undefined) expect(view.seq).toBe(final.seq);
    if (final.activationRev !== undefined) expect(view.activationRev).toBe(final.activationRev);
    if (final.edits) expect(view.layers.edits).toEqual(final.edits);
    if (final.base) expect(view.layers.base).toEqual(final.base);
    if (final.legacyRow) expect(legacyRow(db)).toEqual(final.legacyRow);
  });

  it("writes a fresh epoch on every start and keeps seq", () => {
    const db = database();
    migrate(db);
    const first = store(db);
    first.start();
    const before = first.read();
    const second = store(db);
    second.start();
    const after = second.read();
    expect(after.epoch).not.toBe(before.epoch);
    expect(after.seq).toBe(before.seq);
    // The epoch is read from the database, so the earlier instance answers with the new one.
    expect(first.read().epoch).toBe(after.epoch);
  });

  it("keeps the newest 50 revisions and still detects conflicts", () => {
    const db = database();
    migrate(db);
    const s = store(db);
    s.start();
    const early = s.read();
    s.transact((tx) => tx.write({ expected: null, set: { "background.fit": "contain" }, cause: "edit" }));
    for (let i = 0; i < 60; i += 1) {
      s.transact((tx) => tx.write({ expected: null, set: { "background.opacity": 0.1 + (i % 2) * 0.5 }, cause: "edit" }));
    }
    const count = (db.prepare("SELECT count(*) AS n FROM appearance_revision").get() as { n: number }).n;
    expect(count).toBe(50);
    expect(s.read().revision).toBe(62);
    const { value } = s.transact((tx) =>
      tx.write({ expected: { epoch: early.epoch, revision: early.revision }, set: { "background.fit": "cover" }, cause: "edit" }),
    );
    expect(outcomeOf(value)).toEqual({ conflict: "leaf", paths: { "background.fit": "contain" } });
  });

  it("16: serializes two connections, each re-reading the head inside its transaction", () => {
    const dir = mkdtempSync(join(tmpdir(), "appearance-"));
    dirs.push(dir);
    const path = join(dir, "data.db");
    const a = database(path);
    a.pragma("journal_mode = WAL");
    migrate(a);
    const b = database(path);
    b.pragma("busy_timeout = 5000");
    const sa = store(a);
    sa.start();
    const sb = store(b);
    const basis = sa.read();
    const expected = { epoch: basis.epoch, revision: basis.revision };
    expect(outcomeOf(sa.transact((tx) => tx.write({ expected, set: { "background.glass": 0.3 }, cause: "edit" })).value)).toEqual({
      ok: true,
      changed: true,
    });
    expect(outcomeOf(sb.transact((tx) => tx.write({ expected, set: { "background.glass": 0.8 }, cause: "edit" })).value)).toEqual({
      conflict: "leaf",
      paths: { "background.glass": 0.3 },
    });
    expect(outcomeOf(sb.transact((tx) => tx.write({ expected, set: { "background.opacity": 0.5 }, cause: "edit" })).value)).toEqual({
      ok: true,
      changed: true,
    });
    expect(sa.read()).toMatchObject({ revision: 3, values: { "background.glass": 0.3, "background.opacity": 0.5 } });
  });

  it("17: two starts at once seed once", () => {
    const db = database();
    migrate(db);
    store(db).start();
    store(db).start();
    expect((db.prepare("SELECT count(*) AS n FROM appearance_revision").get() as { n: number }).n).toBe(1);
  });

  it("carries the settings, the selected media and the catalog binding in one revision", () => {
    const db = database();
    migrate(db);
    const s = store(db);
    s.start();
    addMedia(s, db, M);
    s.transact((tx) =>
      tx.write({ expected: null, set: { "background.opacity": 0.4, "background.media": M, "genui.catalog": null }, cause: "edit" }),
    );
    const row = db
      .prepare("SELECT base FROM appearance_revision WHERE id = (SELECT revision_id FROM appearance_head)")
      .get() as { base: string };
    expect(JSON.parse(row.base)).toEqual({ "background.opacity": 0.4, "background.media": M, "genui.catalog": null });
  });
});
