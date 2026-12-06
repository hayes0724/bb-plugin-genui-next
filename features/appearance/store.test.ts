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
  type CatalogLink,
  type LegacyCopy,
  type PathFamily,
  type PathSpec,
  type WriteOutcome,
} from "./store";

const M = "0a1b2c3d4e5f60718293a4b5";
const N = "f0e1d2c3b4a5968778695a4b";
/** The content address the table's media rows carry: one per id. */
const C = (id: string) => `sha256:${id}${"0".repeat(40)}`;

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
function store(
  db: Database.Database,
  paths: readonly PathSpec[] = appearancePaths,
  families: readonly PathFamily[] = [],
  copy: LegacyCopy = backgroundCopy,
): AppearanceStore {
  return createAppearanceStore(db, { paths, families, copy, newEpoch: () => `epoch-${(epochs += 1)}`, keep: 50 });
}

let created = 0;
function insertMedia(db: Database.Database, id: string, hash: string | null = C(id)): void {
  created += 1;
  db.prepare(
    `INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at, content_hash)
     VALUES (?, 'clip', 'video', 'video/mp4', 1, x'00', 'upload', NULL, ?, ?)`,
  ).run(id, created, hash);
}

function addMedia(s: AppearanceStore, db: Database.Database, id: string, hash?: string | null): void {
  s.transact((tx) => {
    insertMedia(db, id, hash);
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
  | { restart: true; paths?: readonly PathSpec[]; families?: readonly PathFamily[] }
  /** An older build writing background_state directly. */
  | { legacy: { settings: Record<string, unknown>; activeId: string | null } };

interface Row {
  name: string;
  /** The registry, when not the shipped one. */
  paths?: readonly PathSpec[];
  families?: readonly PathFamily[];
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
    /** Paths with neither a value nor a source. */
    absent?: string[];
  };
}

const rows: Row[] = [
  {
    name: "fresh install: factory values, no media",
    steps: [],
    final: {
      values: { "background.opacity": 1, "background.media": null },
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
      { publish: "g1", identity: "theme:a", preset: { "background.media": C(M) }, expect: "ok" },
      { removeMedia: M },
    ],
    final: {
      values: { "background.media": null },
      sources: { "background.media": "fallback" },
      issues: [{ path: "background.media", layer: "preset", kind: "missing", requested: C(M) }],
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

// ---- Path families and kinds --------------------------------------------------
//
// A test registry beside the shipped one: a personal list, a personal family
// keyed by a dotted ID, and a themed family split at its last dot.

const ID = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*\/[a-z][A-Za-z0-9]*@(?:0|[1-9][0-9]*)$/;
const kindPaths: PathSpec[] = [
  ...appearancePaths,
  { path: "t.list", schema: z.array(z.string()), default: ["core"], kind: "personal" },
];
const kindFamilies: PathFamily[] = [
  { prefix: "t.on.", key: z.string().regex(ID), value: () => z.boolean(), kind: "personal" },
  {
    prefix: "t.look.",
    key: z.string().refine((key) => ID.test(key.slice(0, key.lastIndexOf("."))) && key.endsWith(".size")),
    value: () => z.enum(["small", "large"]),
  },
];
const X = "t.on.acme.reports/table@1";
const Y = "t.on.core/card@1";
const LOOK = "t.look.acme.reports/table@1.size";

const kindRowsInRegistry: Row[] = [
  {
    name: "family: a path of a known family is written, resolved and listed; an absent one has no value",
    steps: [{ write: { [X]: false, [LOOK]: "large" }, expect: { ok: true, changed: true } }],
    final: {
      values: { [X]: false, [LOOK]: "large", "t.list": ["core"] },
      sources: { [X]: "base", [LOOK]: "base", "t.list": "default" },
      base: { [X]: false, [LOOK]: "large" },
    },
  },
  {
    name: "family: a malformed key or value is refused whole",
    steps: [
      { write: { "t.on.Not An Id": true }, expect: { invalid: ["t.on.Not An Id"] } },
      { write: { [X]: "yes" }, expect: { invalid: [X] } },
      { write: { "t.look.acme.reports/table@1.colour": "small" }, expect: { invalid: ["t.look.acme.reports/table@1.colour"] } },
      { write: {}, inherit: ["t.on.Not An Id"], expect: { invalid: ["t.on.Not An Id"] } },
    ],
    final: { revision: 1 },
  },
  {
    name: "personal: a write under a theme goes to base and outranks the theme's suggestion",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { [X]: false, [Y]: false, "t.list": ["core", "reports"] }, expect: "ok" },
      { write: { [X]: true, "background.glass": 0.3 }, expect: { ok: true, changed: true } },
    ],
    final: {
      base: { [X]: true },
      edits: { "background.glass": 0.3 },
      values: { [X]: true, [Y]: false, "t.list": ["core", "reports"] },
      sources: { [X]: "base", [Y]: "preset", "t.list": "preset", "background.glass": "edit" },
    },
  },
  {
    name: "personal: a choice equal to the theme's suggestion is stored and survives a switch to the opposite one",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { [X]: true }, expect: "ok" },
      { write: { [X]: true }, expect: { ok: true, changed: true } },
      { claim: "theme:b", as: "g2" },
      { publish: "g2", identity: "theme:b", preset: { [X]: false }, expect: "ok" },
    ],
    final: { base: { [X]: true }, values: { [X]: true }, sources: { [X]: "base" } },
  },
  {
    name: "personal: a choice made under A survives A→B→A",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: {}, expect: "ok" },
      { write: { [X]: false, "background.glass": 0.3 }, expect: { ok: true, changed: true } },
      { claim: "theme:b", as: "g2" },
      { publish: "g2", identity: "theme:b", preset: { [X]: true }, expect: "ok" },
      { claim: "theme:a", as: "g3" },
      { publish: "g3", identity: "theme:a", preset: {}, expect: "ok" },
    ],
    final: { base: { [X]: false }, edits: {}, values: { [X]: false, "background.glass": 0 } },
  },
  {
    name: "personal: inherit removes the base entry and reveals the theme's suggestion",
    steps: [
      { write: { [X]: true, "t.list": [] }, expect: { ok: true, changed: true } },
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { [X]: false, "t.list": ["core", "custom"] }, expect: "ok" },
      { write: {}, inherit: [X, "t.list"], expect: { ok: true, changed: true } },
    ],
    final: { base: {}, values: { [X]: false, "t.list": ["core", "custom"] }, sources: { [X]: "preset", "t.list": "preset" } },
  },
  {
    name: "personal: a stale checked inherit conflicts with a newer choice",
    steps: [
      { write: { [X]: true }, expect: { ok: true, changed: true } },
      { look: "window1" },
      { write: { [X]: false }, expect: { ok: true, changed: true } },
      { write: {}, inherit: [X], basis: "window1", expect: { conflict: "leaf", paths: { [X]: false } } },
    ],
    final: { base: { [X]: false } },
  },
  {
    name: "personal: a personal-only checked write based before a theme switch commits; a mixed one conflicts",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: {}, expect: "ok" },
      { look: "editor" },
      { claim: "theme:b", as: "g2" },
      { publish: "g2", identity: "theme:b", preset: {}, expect: "ok" },
      { write: { [X]: false, "background.glass": 0.2 }, basis: "editor", expect: { conflict: "activation", paths: { [X]: undefined, "background.glass": 0 } } },
      { write: { [X]: false }, basis: "editor", expect: { ok: true, changed: true } },
    ],
    final: { base: { [X]: false }, edits: {} },
  },
  {
    name: "personal: an entry found in the edits layer is ignored, with an issue",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: {}, expect: "ok" },
      // Themed in this build, so it lands in edits; personal in the next.
      { restart: true, families: [{ ...kindFamilies[0]!, kind: "themed" }, kindFamilies[1]!] },
      { write: { [X]: true }, expect: { ok: true, changed: true } },
      { restart: true, families: kindFamilies },
    ],
    final: {
      edits: { [X]: true },
      base: {},
      absent: [X],
      issues: [{ path: X, layer: "edits", kind: "invalid" }],
    },
  },
  {
    name: "publish: family suggestions are kept, malformed keys dropped",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { [X]: false, [LOOK]: "small", "t.on.Bad": true, "t.look.x": "small" }, expect: "ok" },
    ],
    final: { values: { [X]: false, [LOOK]: "small" }, sources: { [X]: "preset", [LOOK]: "preset" } },
  },
];
const kindRows: Row[] = kindRowsInRegistry.map((row) => ({ ...row, paths: kindPaths, families: kindFamilies }));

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
  let s = store(db, row.paths, row.families);
  for (const id of row.media ?? []) insertMedia(db, id);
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
      s = store(db, step.paths ?? row.paths, step.families ?? row.families);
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
  it.each([...rows, ...kindRows].map((row) => [row.name, row] as const))("%s", (_name, row) => {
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
    for (const path of final.absent ?? []) {
      expect(Object.hasOwn(view.values, path), path).toBe(false);
      expect(Object.hasOwn(view.sources, path), path).toBe(false);
    }
  });

  it("never seeds or imports a personal path from the legacy copy", () => {
    const db = database();
    migrate(db);
    let text: string | null = JSON.stringify({ [X]: true, "t.list": [], "background.glass": 0.4 });
    const copy: LegacyCopy = {
      read: () => text,
      parse: (value) => JSON.parse(value) as Record<string, unknown>,
      write: (_db, values) => JSON.stringify(values),
    };
    store(db, kindPaths, kindFamilies, copy).start();
    expect(store(db, kindPaths, kindFamilies, copy).read().layers.base).toEqual({ "background.glass": 0.4 });
    // An older build changes the copy again: only the themed path is imported.
    text = JSON.stringify({ [X]: false, "t.list": ["x"], "background.glass": 0.6 });
    const s = store(db, kindPaths, kindFamilies, copy);
    s.start();
    expect(s.read().layers.base).toEqual({ "background.glass": 0.6 });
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

  it("carries the settings and the selected media in one revision", () => {
    const db = database();
    migrate(db);
    const s = store(db);
    s.start();
    addMedia(s, db, M);
    s.transact((tx) => tx.write({ expected: null, set: { "background.opacity": 0.4, "background.media": M }, cause: "edit" }));
    const row = db
      .prepare("SELECT base FROM appearance_revision WHERE id = (SELECT revision_id FROM appearance_head)")
      .get() as { base: string };
    expect(JSON.parse(row.base)).toEqual({ "background.opacity": 0.4, "background.media": M });
  });
});

// ---- The catalog reference -------------------------------------------------------

/** A catalog whose head the test moves by hand; records what start and GC asked of it. */
interface FakeCatalog extends CatalogLink {
  /** The head the test sets. */
  current: number;
  calls: { prepared: number; collected: number[] };
}

function fakeCatalog(initial = 1): FakeCatalog {
  const link: FakeCatalog = {
    current: initial,
    calls: { prepared: 0, collected: [] },
    head: () => link.current,
    prepare: () => {
      link.calls.prepared += 1;
    },
    collect: (_db, oldest) => {
      link.calls.collected.push(oldest);
    },
  };
  return link;
}

function catalogStore(db: Database.Database, link: CatalogLink | undefined, keep = 50): AppearanceStore {
  return createAppearanceStore(db, {
    paths: appearancePaths,
    copy: backgroundCopy,
    newEpoch: () => `epoch-${(epochs += 1)}`,
    keep,
    ...(link === undefined ? {} : { catalog: link }),
  });
}

const catalogRevs = (db: Database.Database) =>
  (db.prepare("SELECT id, catalog_rev FROM appearance_revision ORDER BY id").all() as Array<{ id: number; catalog_rev: number | null }>).map(
    (row) => [row.id, row.catalog_rev],
  );

describe("the catalog reference", () => {
  it("records the catalog head in every revision, set at commit", () => {
    const db = database();
    migrate(db);
    const link = fakeCatalog(3);
    const s = catalogStore(db, link);
    s.start();
    expect(link.calls.prepared).toBe(1);
    s.transact((tx) => tx.write({ expected: null, set: { "background.glass": 0.2 }, cause: "edit" }));
    link.current = 4;
    s.transact((tx) => {
      tx.rebaseCatalog();
      tx.write({ expected: null, set: { "background.glass": 0.3 }, cause: "edit" });
    });
    s.claim("theme:a");
    expect(catalogRevs(db)).toEqual([
      [1, 3],
      [2, 3],
      [3, 4],
      [4, 4],
    ]);
    expect(s.read().catalogRev).toBe(4);
  });

  it("rebases with the same layers and touched paths: one seq, no activation change, no conflict", () => {
    const db = database();
    migrate(db);
    const link = fakeCatalog();
    const s = catalogStore(db, link);
    s.start();
    const claim = s.claim("theme:a");
    s.publishPreset({ ...claim, activation: { identity: "theme:a" }, preset: { "background.fit": "contain" } });
    s.transact((tx) => tx.write({ expected: null, set: { "background.glass": 0.4 }, cause: "edit" }));
    const before = s.read();
    link.current = 2;
    const { value: rebased, changed } = s.transact((tx) => tx.rebaseCatalog());
    expect({ rebased, changed }).toEqual({ rebased: true, changed: true });
    const after = s.read();
    expect(after).toMatchObject({
      revision: before.revision + 1,
      seq: before.seq + 1,
      activationRev: before.activationRev,
      catalogRev: 2,
      layers: before.layers,
      values: before.values,
    });
    // Nothing to do when the head already names the catalog head.
    expect(s.transact((tx) => tx.rebaseCatalog())).toMatchObject({ value: false, changed: false });
    // A checked write based before the rebase still commits: the rebase touched nothing.
    const { value } = s.transact((tx) =>
      tx.write({ expected: { epoch: before.epoch, revision: before.revision }, set: { "background.opacity": 0.5 }, cause: "edit" }),
    );
    expect(outcomeOf(value)).toEqual({ ok: true, changed: true });
  });

  it("rebases on start when the head names another catalog revision, a migrated NULL included", () => {
    const db = database();
    migrate(db);
    // A build that predates the catalog: its revisions hold NULL.
    const old = catalogStore(db, undefined);
    old.start();
    old.transact((tx) => tx.write({ expected: null, set: { "background.glass": 0.2 }, cause: "edit" }));
    expect(old.read().catalogRev).toBeNull();
    expect(catalogRevs(db)).toEqual([
      [1, null],
      [2, null],
    ]);

    const link = fakeCatalog(1);
    const s = catalogStore(db, link);
    s.start();
    expect(catalogRevs(db)).toEqual([
      [1, null],
      [2, null],
      [3, 1],
    ]);
    expect(s.read()).toMatchObject({ revision: 3, catalogRev: 1, layers: { base: { "background.glass": 0.2 } } });
    expect(db.prepare("SELECT cause FROM appearance_revision WHERE id = 3").get()).toEqual({ cause: "catalog" });

    // The same catalog on the next start: nothing commits.
    const seq = s.read().seq;
    catalogStore(db, link).start();
    expect(s.read()).toMatchObject({ revision: 3, seq });
    // A catalog that moved while the server was down (an engine change): one rebase.
    link.current = 2;
    catalogStore(db, link).start();
    expect(s.read()).toMatchObject({ revision: 4, catalogRev: 2, seq: seq + 1 });
  });

  it("seeds a fresh install under the catalog head, with no rebase", () => {
    const db = database();
    migrate(db);
    const s = catalogStore(db, fakeCatalog(1));
    s.start();
    expect(catalogRevs(db)).toEqual([[1, 1]]);
    expect(s.read()).toMatchObject({ revision: 1, seq: 1, catalogRev: 1 });
  });

  it("collects catalog revisions below the oldest one a kept revision names, reading NULL as 1", () => {
    const db = database();
    migrate(db);
    const old = catalogStore(db, undefined, 3);
    old.start();
    const link = fakeCatalog(5);
    const s = catalogStore(db, link, 3);
    s.start();
    // Revisions 1 (NULL) and 2 (5) are kept, so catalog revision 1 must stay.
    expect(link.calls.collected.at(-1)).toBe(1);
    for (const glass of [0.1, 0.2, 0.3]) {
      s.transact((tx) => tx.write({ expected: null, set: { "background.glass": glass }, cause: "edit" }));
    }
    // Only revisions 3–5 remain, all under catalog revision 5.
    expect(catalogRevs(db).map(([id]) => id)).toEqual([3, 4, 5]);
    expect(link.calls.collected.at(-1)).toBe(5);
  });
});

describe("content addresses, failure markers and staged imports", () => {
  const marker = { failed: "blocked", source: { url: "https://example.com/a.mp4" } };

  function started(media: Array<[string, string | null]> = []) {
    const db = database();
    migrate(db);
    const s = store(db);
    for (const [id, hash] of media) insertMedia(db, id, hash);
    s.start();
    return { db, s };
  }

  function publish(s: AppearanceStore, preset: Record<string, unknown>, extra: Partial<Parameters<AppearanceStore["publishPreset"]>[0]> = {}) {
    const claim = s.claim("theme:a");
    return s.publishPreset({ ...claim, activation: { identity: "theme:a" }, preset, ...extra });
  }

  it("the preset layer takes a content address, a failure marker or null, and drops a library id", () => {
    const { s } = started([[M, C(M)]]);
    for (const value of [C(M), marker, null]) {
      const outcome = publish(s, { "background.media": value });
      expect(outcome, JSON.stringify(value)).toMatchObject({ ok: true, dropped: [] });
      expect(s.read().layers.preset).toEqual({ "background.media": value });
    }
    const outcome = publish(s, { "background.media": M, "background.glass": 0.5 });
    expect(outcome.ok && outcome.dropped.map((entry) => entry.path)).toEqual(["background.media"]);
    expect(s.read().layers.preset).toEqual({ "background.glass": 0.5 });
  });

  it("a user write takes a library id and refuses a content address or a marker", () => {
    const { s } = started([[M, C(M)]]);
    for (const value of [C(M), marker]) {
      const { value: outcome } = s.transact((tx) => tx.write({ expected: null, set: { "background.media": value }, cause: "media" }));
      expect(outcomeOf(outcome), JSON.stringify(value)).toEqual({ invalid: ["background.media"] });
    }
    const { value: outcome } = s.transact((tx) => tx.write({ expected: null, set: { "background.media": M }, cause: "media" }));
    expect(outcomeOf(outcome)).toEqual({ ok: true, changed: true });
  });

  it("a content address resolves to the oldest row holding that content", () => {
    const shared = C(M);
    const { s } = started([[N, shared], [M, shared]]);
    publish(s, { "background.media": shared });
    expect(s.read()).toMatchObject({ values: { "background.media": N }, sources: { "background.media": "preset" }, issues: [] });
  });

  it("a content address nobody holds resolves to the plain backdrop with the content requested, never the base's media", () => {
    const { s } = started([[N, C(N)]]);
    s.transact((tx) => tx.write({ expected: null, set: { "background.media": N }, cause: "media" }));
    publish(s, { "background.media": C(M) });
    expect(s.read()).toMatchObject({
      values: { "background.media": null },
      sources: { "background.media": "fallback" },
      issues: [{ path: "background.media", layer: "preset", kind: "missing", requested: C(M) }],
    });
  });

  it("a failure marker always resolves to the plain backdrop with its source requested", () => {
    const { s } = started([[N, C(N)]]);
    s.transact((tx) => tx.write({ expected: null, set: { "background.media": N }, cause: "media" }));
    publish(s, { "background.media": marker });
    expect(s.read()).toMatchObject({
      values: { "background.media": null },
      sources: { "background.media": "fallback" },
      issues: [{ path: "background.media", layer: "preset", kind: "missing", requested: marker.source }],
    });
  });

  it("16: an older build, whose preset schema is ids only, shows the base's media under a content address", () => {
    const { db, s } = started([[N, C(N)], [M, C(M)]]);
    s.transact((tx) => tx.write({ expected: null, set: { "background.media": N }, cause: "media" }));
    publish(s, { "background.media": C(M) });
    expect(s.read().values["background.media"]).toBe(M);
    const older = appearancePaths.map((spec) =>
      spec.path === "background.media"
        ? {
            path: spec.path,
            schema: z.string().regex(/^[0-9a-f]{24}$/).nullable(),
            default: null,
            slot: { resolve: (_db: Database.Database, value: unknown) => ({ value }) },
          }
        : spec,
    );
    const view = store(db, older).read();
    expect(view.values["background.media"]).toBe(N);
    expect(view.sources["background.media"]).toBe("base");
    expect(view.issues).toContainEqual(expect.objectContaining({ path: "background.media", layer: "preset", kind: "invalid" }));
    // Back on this build, the same revision resolves the content again.
    expect(store(db).read().values["background.media"]).toBe(M);
  });

  it("underClaim runs its body only under the current generation and writes no revision", () => {
    const { db, s } = started();
    const before = s.read();
    const first = s.claim("theme:a");
    const ran: number[] = [];
    expect(s.underClaim(first.generation, () => ran.push(1))).toEqual({ ok: true, value: 1 });
    s.claim("theme:b");
    expect(s.underClaim(first.generation, () => ran.push(2))).toEqual({ ok: false, code: "superseded" });
    expect(ran).toEqual([1]);
    expect(s.read()).toMatchObject({ revision: before.revision, seq: before.seq });
    expect((db.prepare("SELECT count(*) AS n FROM appearance_revision").get() as { n: number }).n).toBe(1);
  });

  it("underClaim rolls back what its body wrote when the body throws", () => {
    const { db, s } = started();
    const { generation } = s.claim("theme:a");
    expect(() =>
      s.underClaim(generation, () => {
        insertMedia(db, M);
        throw new Error("no");
      }),
    ).toThrow("no");
    expect(db.prepare("SELECT count(*) AS n FROM background_media").pluck().get()).toBe(0);
  });

  it("beforeCommit runs inside the publish, after the generation check, and its outcomes are recorded", () => {
    const { db, s } = started();
    const assets = { clip: { source: { file: "./a.mp4" }, identity: C(M), outcome: "promoted" } };
    const outcome = publish(s, { "background.media": C(M) }, {
      beforeCommit: (tx) => {
        insertMedia(tx, M);
        return assets;
      },
    });
    expect(outcome.ok).toBe(true);
    const view = s.read();
    expect(view.values["background.media"]).toBe(M);
    expect(view.activation).toMatchObject({ identity: "theme:a", assets });
    expect(db.prepare("SELECT count(*) AS n FROM background_media").pluck().get()).toBe(1);
  });

  it("beforeCommit keeps the outcomes the caller passed for assets it does not handle", () => {
    const { s } = started();
    const failed = { clip: { source: marker.source, identity: "failed:blocked:x", outcome: "blocked" } };
    publish(s, { "background.media": marker }, {
      activation: { identity: "theme:a", assets: failed },
      beforeCommit: () => ({}),
    });
    expect(s.read().activation?.assets).toEqual(failed);
  });

  it("a superseded publish never runs beforeCommit", () => {
    const { db, s } = started();
    const claim = s.claim("theme:a");
    s.claim("theme:b");
    let ran = false;
    const outcome = s.publishPreset({
      ...claim,
      activation: { identity: "theme:a" },
      preset: { "background.media": C(M) },
      beforeCommit: (tx) => {
        ran = true;
        insertMedia(tx, M);
        return {};
      },
    });
    expect(outcome).toMatchObject({ ok: false, code: "superseded" });
    expect(ran).toBe(false);
    expect(db.prepare("SELECT count(*) AS n FROM background_media").pluck().get()).toBe(0);
  });

  it("a throw in beforeCommit rolls back the library row and the revision", () => {
    const { db, s } = started();
    const before = s.read();
    expect(() =>
      publish(s, { "background.media": C(M) }, {
        beforeCommit: (tx) => {
          insertMedia(tx, M);
          throw new Error("disk full");
        },
      }),
    ).toThrow("disk full");
    expect(s.read()).toMatchObject({ revision: before.revision, seq: before.seq });
    expect(db.prepare("SELECT count(*) AS n FROM background_media").pluck().get()).toBe(0);
  });
});

// ---- Commits under a claim (theme sync) ----------------------------------------
//
// One table, one row per operation × rule: publish (refresh and switch),
// reapply, failed activation and the plain fold. For each: a superseded
// generation writes nothing, a commit clears a pending switch, and a
// retirement sets activation_rev. Then the publish no-op rows. Uses the kind
// registry, so personal paths (t.list, t.on.*) are present.

type ClaimExpect = "changed" | "unchanged" | "superseded";

/** What a stand-in promoter reports for one asset, and optionally a library row it inserts. */
interface Promote {
  content: string;
  /** Forced outcome; otherwise `reused` when the library holds the content, else `missing`. */
  outcome?: string;
  /** Inserts a library row with this id (and the content) when it runs. */
  insert?: string;
}

type ClaimStep =
  | { claim: string; as: string }
  | { look: string }
  | { write: Record<string, unknown>; inherit?: string[]; basis?: string; expect: Expected }
  | {
      publish: string;
      identity: string;
      preset: Record<string, unknown>;
      digest?: string;
      version?: string;
      fingerprint?: string;
      promote?: Promote;
      reapply?: boolean;
      expect: ClaimExpect;
    }
  | { fail: string; identity: string; reason?: string; expect: ClaimExpect }
  | { fold: string; identity: string; expect: ClaimExpect; personal?: string[] }
  | { addMedia: string }
  | { removeMedia: string }
  /** Records the head's activation.appliedAt under a name. */
  | { appliedAt: string }
  /** Asserts the head at this point. */
  | { view: { switchPending?: boolean; edits?: Record<string, unknown>; values?: Record<string, unknown>; revision?: number } };

interface ClaimRow {
  name: string;
  media?: string[];
  steps: ClaimStep[];
  final: Row["final"] & {
    switchPending?: boolean;
    claim?: string | null;
    preset?: Record<string, unknown> | null;
    activation?: Record<string, unknown> | null;
    /** The head's appliedAt equals the one recorded under this name. */
    appliedAtAs?: string;
    /** Library rows. */
    media?: number;
  };
}

const D1 = "sha256:" + "d1".repeat(32);
const D2 = "sha256:" + "d2".repeat(32);

const claimRows: ClaimRow[] = [
  // ---- publish, refresh ----
  {
    name: "publish refresh: keeps every edit, no retirement, the preset replaced",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
      { write: { "background.glass": 0.2 }, expect: { ok: true, changed: true } },
      { claim: "theme:a", as: "g2" },
      { publish: "g2", identity: "theme:a", preset: { "background.glass": 0.4, "background.fit": "contain" }, digest: D2, expect: "changed" },
    ],
    final: {
      values: { "background.glass": 0.2, "background.fit": "contain" },
      sources: { "background.glass": "edit", "background.fit": "preset" },
      edits: { "background.glass": 0.2 },
      activationRev: 2,
      switchPending: false,
      activation: { identity: "theme:a", digest: D2 },
    },
  },
  {
    name: "publish refresh: a superseded generation writes nothing",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
      { claim: "theme:a", as: "g2" },
      { claim: "theme:a", as: "g3" },
      { publish: "g2", identity: "theme:a", preset: { "background.glass": 0.9 }, digest: D2, expect: "superseded" },
    ],
    final: { revision: 2, seq: 2, values: { "background.glass": 0.4 }, activation: { digest: D1 }, claim: "theme:a" },
  },
  // ---- publish, switch ----
  {
    name: "publish switch: retires older edits, keeps one made after the claim, sets activation_rev, clears the pending switch",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
      { write: { "background.glass": 0.2 }, expect: { ok: true, changed: true } },
      { claim: "theme:b", as: "g2" },
      { write: { "background.opacity": 0.6 }, expect: { ok: true, changed: true } },
      { publish: "g2", identity: "theme:b", preset: { "background.fit": "contain" }, digest: D2, expect: "changed" },
    ],
    final: {
      edits: { "background.opacity": 0.6 },
      values: { "background.glass": 0, "background.fit": "contain", "background.opacity": 0.6 },
      activationRev: 5,
      switchPending: false,
      claim: "theme:b",
    },
  },
  {
    name: "publish switch: a superseded generation writes nothing and leaves the switch pending",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
      { claim: "theme:b", as: "g2" },
      { claim: "theme:c", as: "g3" },
      { publish: "g2", identity: "theme:b", preset: { "background.glass": 0.9 }, digest: D2, expect: "superseded" },
    ],
    final: { revision: 2, seq: 2, switchPending: true, claim: "theme:c", activation: { identity: "theme:a" } },
  },
  // ---- reapply ----
  {
    name: "reapply: same identity, retires the edits except one made after the claim, keeps personal choices and the base",
    steps: [
      { write: { "background.opacity": 0.5 }, expect: { ok: true, changed: true } },
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
      { write: { "background.glass": 0.2, [X]: true }, expect: { ok: true, changed: true } },
      { claim: "theme:a", as: "g2" },
      { write: { "background.fit": "contain" }, expect: { ok: true, changed: true } },
      { publish: "g2", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, reapply: true, expect: "changed" },
    ],
    final: {
      edits: { "background.fit": "contain" },
      base: { "background.opacity": 0.5, [X]: true },
      values: { "background.glass": 0.4, "background.opacity": 0.5, [X]: true },
      activationRev: 6,
      switchPending: false,
    },
  },
  {
    name: "reapply: a superseded generation writes nothing",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
      { write: { "background.glass": 0.2 }, expect: { ok: true, changed: true } },
      { claim: "theme:a", as: "g2" },
      { claim: "theme:a", as: "g3" },
      { publish: "g2", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, reapply: true, expect: "superseded" },
    ],
    final: { edits: { "background.glass": 0.2 }, revision: 3, activationRev: 2 },
  },
  // ---- failed activation ----
  {
    name: "failed activation, new identity: BB colours plus base, the old theme's edits retired except post-claim ones, nothing folded",
    steps: [
      { write: { "background.opacity": 0.5 }, expect: { ok: true, changed: true } },
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4, [X]: true }, digest: D1, expect: "changed" },
      { write: { "background.glass": 0.2 }, expect: { ok: true, changed: true } },
      { claim: "theme:b", as: "g2" },
      { write: { "background.fit": "contain" }, expect: { ok: true, changed: true } },
      { fail: "g2", identity: "theme:b", reason: "invalid_preset", expect: "changed" },
    ],
    final: {
      preset: null,
      edits: { "background.fit": "contain" },
      base: { "background.opacity": 0.5 },
      values: { "background.glass": 0, "background.opacity": 0.5, "background.fit": "contain" },
      sources: { "background.glass": "default", "background.opacity": "base", "background.fit": "edit" },
      activation: { identity: "theme:b", failure: { reason: "invalid_preset" } },
      activationRev: 6,
      switchPending: false,
    },
  },
  {
    name: "failed activation, new identity: a superseded generation writes nothing",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
      { claim: "theme:b", as: "g2" },
      { claim: "theme:c", as: "g3" },
      { fail: "g2", identity: "theme:b", expect: "superseded" },
    ],
    final: { revision: 2, seq: 2, switchPending: true, activation: { identity: "theme:a" }, values: { "background.glass": 0.4 } },
  },
  {
    name: "failed activation, same identity (a refresh fails): nothing committed, the snapshot and edits kept",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
      { write: { "background.glass": 0.2 }, expect: { ok: true, changed: true } },
      { claim: "theme:a", as: "g2" },
      { fail: "g2", identity: "theme:a", reason: "supplier_unreachable", expect: "unchanged" },
    ],
    final: { revision: 3, seq: 3, edits: { "background.glass": 0.2 }, activation: { identity: "theme:a", digest: D1 }, switchPending: false },
  },
  {
    name: "T4 / 35: A→B→A, B never published, A's return fails: nothing committed, the switch stays pending; A's later success restores shipped A",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
      { write: { "background.glass": 0.2 }, expect: { ok: true, changed: true } },
      { claim: "theme:b", as: "g2" },
      { claim: "theme:a", as: "g3" },
      { fail: "g3", identity: "theme:a", reason: "supplier_unreachable", expect: "unchanged" },
      // Nothing committed: A's layers and edit stay on screen and the switch is still pending.
      { view: { switchPending: true, edits: { "background.glass": 0.2 }, values: { "background.glass": 0.2 }, revision: 3 } },
      { claim: "theme:a", as: "g4" },
      { publish: "g4", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
    ],
    final: { edits: {}, values: { "background.glass": 0.4 }, sources: { "background.glass": "preset" }, switchPending: false, activationRev: 4 },
  },
  {
    name: "A→B(failed)→A: A's return is a switch and restores shipped A",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
      { write: { "background.glass": 0.2 }, expect: { ok: true, changed: true } },
      { claim: "theme:b", as: "g2" },
      { fail: "g2", identity: "theme:b", expect: "changed" },
      { claim: "theme:a", as: "g3" },
      { publish: "g3", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
    ],
    final: { edits: {}, values: { "background.glass": 0.4 }, activation: { identity: "theme:a" }, activationRev: 5 },
  },
  {
    name: "Q2: edits made under a failed activation go to its edits layer and survive the theme's later publish",
    steps: [
      { claim: "theme:b", as: "g1" },
      { fail: "g1", identity: "theme:b", expect: "changed" },
      { write: { "background.glass": 0.3 }, expect: { ok: true, changed: true } },
      { claim: "theme:b", as: "g2" },
      { publish: "g2", identity: "theme:b", preset: { "background.glass": 0.7 }, digest: D1, expect: "changed" },
    ],
    final: { edits: { "background.glass": 0.3 }, base: {}, values: { "background.glass": 0.3 }, sources: { "background.glass": "edit" } },
  },
  // ---- plain fold ----
  {
    name: "fold: the theme's look moves into the base, personal suggestions too (Q1a); edits and preset cleared; activation_rev set",
    steps: [
      { write: { "background.opacity": 0.5, [Y]: true }, expect: { ok: true, changed: true } },
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4, "background.fit": "contain", [X]: true, [Y]: false }, digest: D1, expect: "changed" },
      { write: { "background.glass": 0.2 }, expect: { ok: true, changed: true } },
      { claim: "plain:default", as: "g2" },
      { fold: "g2", identity: "plain:default", expect: "changed", personal: [X] },
    ],
    final: {
      base: { "background.opacity": 0.5, "background.glass": 0.2, "background.fit": "contain", [X]: true, [Y]: true },
      edits: {},
      preset: null,
      activation: null,
      values: { "background.glass": 0.2, "background.fit": "contain", "background.opacity": 0.5, [X]: true, [Y]: true },
      sources: { "background.glass": "base", "background.fit": "base", [X]: "base", [Y]: "base" },
      activationRev: 5,
      switchPending: false,
      claim: "plain:default",
    },
  },
  {
    name: "fold: a stale checked write from before it conflicts (activation)",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
      { look: "editor" },
      { claim: "plain:default", as: "g2" },
      { fold: "g2", identity: "plain:default", expect: "changed" },
      { write: { "background.glass": 0.9 }, basis: "editor", expect: { conflict: "activation", paths: { "background.glass": 0.4 } } },
    ],
    final: { base: { "background.glass": 0.4 } },
  },
  {
    name: "fold: marks the folded paths changed, so a stale write of a folded personal suggestion conflicts (leaf)",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { [X]: true }, digest: D1, expect: "changed" },
      { look: "editor" },
      { claim: "plain:default", as: "g2" },
      { fold: "g2", identity: "plain:default", expect: "changed", personal: [X] },
      // A personal-only write skips the activation check; only the fold's touched mark refuses it.
      { write: { [X]: false }, basis: "editor", expect: { conflict: "leaf", paths: { [X]: true } } },
    ],
    final: { base: { [X]: true }, values: { [X]: true } },
  },
  {
    name: "fold: a resolved clip folds as its library id; a content address with no entry folds as null",
    media: [M],
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.media": C(M) }, digest: D1, expect: "changed" },
      { claim: "plain:default", as: "g2" },
      { fold: "g2", identity: "plain:default", expect: "changed" },
      { claim: "theme:b", as: "g3" },
      { publish: "g3", identity: "theme:b", preset: { "background.media": C(N) }, digest: D2, expect: "changed" },
      { claim: "plain:other", as: "g4" },
      { fold: "g4", identity: "plain:other", expect: "changed" },
    ],
    final: { base: { "background.media": null }, values: { "background.media": null }, issues: [] },
  },
  {
    name: "fold: plain → plain commits nothing and clears the pending switch",
    steps: [
      { claim: "plain:default", as: "g1" },
      { fold: "g1", identity: "plain:default", expect: "unchanged" },
      { claim: "plain:other", as: "g2" },
      { fold: "g2", identity: "plain:other", expect: "unchanged" },
    ],
    final: { revision: 1, seq: 1, switchPending: false, claim: "plain:other" },
  },
  {
    name: "fold: a superseded generation writes nothing",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
      { claim: "plain:default", as: "g2" },
      { claim: "theme:a", as: "g3" },
      { fold: "g2", identity: "plain:default", expect: "superseded" },
    ],
    final: { revision: 2, seq: 2, base: {}, activation: { identity: "theme:a" }, switchPending: true },
  },
  {
    name: "A→plain→A: the folded values sit in the base and A shows as shipped",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
      { write: { "background.glass": 0.2 }, expect: { ok: true, changed: true } },
      { claim: "plain:default", as: "g2" },
      { fold: "g2", identity: "plain:default", expect: "changed" },
      { claim: "theme:a", as: "g3" },
      { publish: "g3", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
    ],
    final: { base: { "background.glass": 0.2 }, edits: {}, values: { "background.glass": 0.4 }, sources: { "background.glass": "preset" } },
  },
  // ---- the publish no-op (§4.2) ----
  {
    name: "no-op: a refresh with the same digest commits nothing; appliedAt stays",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
      { appliedAt: "first" },
      { claim: "theme:a", as: "g2" },
      { publish: "g2", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "unchanged" },
    ],
    final: { revision: 2, seq: 2, appliedAtAs: "first", switchPending: false },
  },
  {
    name: "no-op (T1): only the supplier fingerprint changed: nothing committed, the activation keeps the fingerprint it was published under",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, fingerprint: "1.0.0|t1", expect: "changed" },
      { claim: "theme:a", as: "g2" },
      { publish: "g2", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, fingerprint: "1.0.0|t2", expect: "unchanged" },
    ],
    final: { revision: 2, seq: 2, activation: { supplier: { pluginId: "acme", version: "1.0.0", fingerprint: "1.0.0|t1" } } },
  },
  {
    name: "no-op: a new supplier version changes the digest, so it publishes and keeps the edits",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, version: "1.0.0", expect: "changed" },
      { write: { "background.glass": 0.2 }, expect: { ok: true, changed: true } },
      { claim: "theme:a", as: "g2" },
      { publish: "g2", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D2, version: "1.1.0", expect: "changed" },
    ],
    final: { revision: 4, edits: { "background.glass": 0.2 }, activation: { digest: D2, supplier: { version: "1.1.0" } } },
  },
  {
    name: "no-op: the same digest but the promoted entry has since been removed (now missing): publishes",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.media": C(M) }, digest: D1, promote: { content: C(M), insert: M }, expect: "changed" },
      { removeMedia: M },
      { claim: "theme:a", as: "g2" },
      { publish: "g2", identity: "theme:a", preset: { "background.media": C(M) }, digest: D1, promote: { content: C(M) }, expect: "changed" },
      { appliedAt: "second" },
      { claim: "theme:a", as: "g3" },
      { publish: "g3", identity: "theme:a", preset: { "background.media": C(M) }, digest: D1, promote: { content: C(M) }, expect: "unchanged" },
    ],
    final: { revision: 3, appliedAtAs: "second", activation: { assets: { clip: { outcome: "missing" } } }, values: { "background.media": null } },
  },
  {
    name: "no-op: an entry recorded as promoted and now reused counts as the same outcome",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.media": C(M) }, digest: D1, promote: { content: C(M), insert: M }, expect: "changed" },
      { claim: "theme:a", as: "g2" },
      { publish: "g2", identity: "theme:a", preset: { "background.media": C(M) }, digest: D1, promote: { content: C(M) }, expect: "unchanged" },
    ],
    final: { revision: 2, activation: { assets: { clip: { outcome: "promoted" } } }, media: 1 },
  },
  {
    name: "no-op: the promoter's dry run writes nothing",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.media": C(M) }, digest: D1, promote: { content: C(M), outcome: "missing" }, expect: "changed" },
      { claim: "theme:a", as: "g2" },
      { publish: "g2", identity: "theme:a", preset: { "background.media": C(M) }, digest: D1, promote: { content: C(M), outcome: "missing", insert: N }, expect: "unchanged" },
    ],
    final: { revision: 2, media: 0 },
  },
  {
    name: "no-op never applies while a switch is pending (A→B→A): the same digest publishes as a switch",
    steps: [
      { claim: "theme:a", as: "g1" },
      { publish: "g1", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
      { write: { "background.glass": 0.2 }, expect: { ok: true, changed: true } },
      { claim: "theme:b", as: "g2" },
      { claim: "theme:a", as: "g3" },
      { publish: "g3", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
    ],
    final: { edits: {}, values: { "background.glass": 0.4 }, switchPending: false, activationRev: 4 },
  },
  {
    name: "no-op never applies over a failed activation: the theme's first success publishes",
    steps: [
      { claim: "theme:a", as: "g1" },
      { fail: "g1", identity: "theme:a", expect: "changed" },
      { claim: "theme:a", as: "g2" },
      { publish: "g2", identity: "theme:a", preset: { "background.glass": 0.4 }, digest: D1, expect: "changed" },
    ],
    final: { revision: 3, values: { "background.glass": 0.4 }, activation: { identity: "theme:a", digest: D1 } },
  },
];

function runClaimRow(row: ClaimRow) {
  const db = database();
  migrate(db);
  let clock = 1_000;
  const s = createAppearanceStore(db, {
    paths: kindPaths,
    families: kindFamilies,
    copy: backgroundCopy,
    newEpoch: () => `epoch-${(epochs += 1)}`,
    now: () => (clock += 1),
  });
  for (const id of row.media ?? []) insertMedia(db, id);
  s.start();
  const bases = new Map<string, Basis>();
  const claims = new Map<string, { generation: number; expected: number }>();
  const applied = new Map<string, number | undefined>();
  const result = (outcome: { ok: true; changed: boolean } | { ok: false; code: "superseded" }): ClaimExpect =>
    outcome.ok ? (outcome.changed ? "changed" : "unchanged") : "superseded";
  row.steps.forEach((step, index) => {
    const at = `${row.name}, step ${index}`;
    if ("look" in step) {
      const view = s.read();
      bases.set(step.look, { epoch: view.epoch, revision: view.revision });
    } else if ("write" in step) {
      const basis = step.basis === undefined ? null : bases.get(step.basis)!;
      const { value } = s.transact((tx) => tx.write({ expected: basis, set: step.write, inherit: step.inherit ?? [], cause: "edit" }));
      expect(outcomeOf(value), at).toEqual(step.expect);
    } else if ("claim" in step) {
      claims.set(step.as, s.claim(step.claim));
    } else if ("publish" in step) {
      const version = step.version ?? "1.0.0";
      const { promote } = step;
      const outcome = s.publishPreset({
        ...claims.get(step.publish)!,
        activation: {
          identity: step.identity,
          themeId: step.identity,
          supplier: { pluginId: "acme", version, fingerprint: step.fingerprint ?? `${version}|t` },
          ...(step.digest === undefined ? {} : { digest: step.digest }),
        },
        preset: step.preset,
        ...(step.reapply === undefined ? {} : { reapply: step.reapply }),
        ...(promote === undefined
          ? {}
          : {
              beforeCommit: (tx: Database.Database) => {
                if (promote.insert !== undefined) insertMedia(tx, promote.insert, promote.content);
                const held = tx.prepare("SELECT 1 FROM background_media WHERE content_hash = ?").get(promote.content) !== undefined;
                const outcome = promote.outcome ?? (promote.insert !== undefined ? "promoted" : held ? "reused" : "missing");
                return { clip: { source: { file: "./a.mp4" }, identity: promote.content, outcome } };
              },
            }),
      });
      expect(result(outcome), at).toBe(step.expect);
    } else if ("fail" in step) {
      const outcome = s.failActivation({
        ...claims.get(step.fail)!,
        activation: {
          identity: step.identity,
          themeId: step.identity,
          supplier: { pluginId: "acme", version: "1.0.0", fingerprint: "1.0.0|t" },
          failure: { reason: step.reason ?? "supplier_unreachable", message: "It failed." },
        },
      });
      expect(result(outcome), at).toBe(step.expect);
    } else if ("fold" in step) {
      const outcome = s.foldPlain({ ...claims.get(step.fold)!, identity: step.identity });
      expect(result(outcome), at).toBe(step.expect);
      if (step.personal !== undefined && outcome.ok) expect(outcome.folded.personal, at).toEqual(step.personal);
    } else if ("addMedia" in step) {
      addMedia(s, db, step.addMedia);
    } else if ("removeMedia" in step) {
      removeMedia(s, db, step.removeMedia);
    } else if ("appliedAt" in step) {
      applied.set(step.appliedAt, s.read().activation?.appliedAt);
    } else if ("view" in step) {
      const view = s.read();
      const { switchPending, edits, values, revision } = step.view;
      if (switchPending !== undefined) expect(view.switchPending, at).toBe(switchPending);
      if (edits !== undefined) expect(view.layers.edits, at).toEqual(edits);
      if (values !== undefined) expect(view.values, at).toMatchObject(values);
      if (revision !== undefined) expect(view.revision, at).toBe(revision);
    }
  });
  return { view: s.read(), db, applied };
}

describe("commits under a claim", () => {
  it.each(claimRows.map((row) => [row.name, row] as const))("%s", (_name, row) => {
    const { view, db, applied } = runClaimRow(row);
    const { final } = row;
    if (final.values) expect(view.values).toMatchObject(final.values);
    if (final.sources) expect(view.sources).toMatchObject(final.sources);
    if (final.issues) expect(view.issues).toEqual(final.issues.map((issue) => expect.objectContaining(issue)));
    if (final.revision !== undefined) expect(view.revision).toBe(final.revision);
    if (final.seq !== undefined) expect(view.seq).toBe(final.seq);
    if (final.activationRev !== undefined) expect(view.activationRev).toBe(final.activationRev);
    if (final.edits) expect(view.layers.edits).toEqual(final.edits);
    if (final.base) expect(view.layers.base).toEqual(final.base);
    if (final.preset !== undefined) expect(view.layers.preset).toEqual(final.preset);
    if (final.switchPending !== undefined) expect(view.switchPending).toBe(final.switchPending);
    if (final.claim !== undefined) expect(view.claim).toBe(final.claim);
    if (final.activation === null) expect(view.activation).toBeNull();
    else if (final.activation !== undefined) expect(view.activation).toMatchObject(final.activation);
    if (final.appliedAtAs !== undefined) expect(view.activation?.appliedAt).toBe(applied.get(final.appliedAtAs));
    if (final.media !== undefined) expect(db.prepare("SELECT count(*) FROM background_media").pluck().get()).toBe(final.media);
  });

  it("a failed activation has no digest, and its failure is recorded", () => {
    const { view } = runClaimRow({
      name: "failed",
      steps: [
        { claim: "theme:b", as: "g1" },
        { fail: "g1", identity: "theme:b", reason: "timeout", expect: "changed" },
      ],
      final: {},
    });
    expect(view.activation).not.toHaveProperty("digest");
    expect(view.activation).toMatchObject({ failure: { reason: "timeout", message: "It failed." }, appliedAt: expect.any(Number) });
  });

  it("the fold records the theme and the personal paths it folded in its revision's cause", () => {
    const { db } = runClaimRow({
      name: "fold cause",
      steps: [
        { claim: "theme:a", as: "g1" },
        { publish: "g1", identity: "theme:a", preset: { [X]: true, "background.glass": 0.4 }, digest: D1, expect: "changed" },
        { claim: "plain:default", as: "g2" },
        { fold: "g2", identity: "plain:default", expect: "changed", personal: [X] },
      ],
      final: {},
    });
    const cause = db.prepare("SELECT cause FROM appearance_revision ORDER BY id DESC LIMIT 1").pluck().get() as string;
    expect(cause.startsWith("fold ")).toBe(true);
    expect(JSON.parse(cause.slice("fold ".length))).toEqual({ from: "theme:a", to: "plain:default", personal: [X] });
  });

  it.each(["publish", "reapply", "fail", "fold"] as const)("%s: a throw from the fault hook inside the transaction rolls everything back", (op) => {
    const db = database();
    migrate(db);
    const s = createAppearanceStore(db, { paths: kindPaths, families: kindFamilies, copy: backgroundCopy });
    s.start();
    const a = s.claim("theme:a");
    s.publishPreset({ ...a, activation: { identity: "theme:a", digest: D1 }, preset: { "background.glass": 0.4 } });
    s.transact((tx) => tx.write({ expected: null, set: { "background.glass": 0.2 }, cause: "edit" }));
    const before = s.read();
    const fault = () => {
      throw new Error("crash");
    };
    const target = op === "fold" ? "plain:default" : op === "fail" ? "theme:b" : "theme:a";
    const claim = s.claim(target);
    const pending = s.read();
    expect(() => {
      if (op === "fold") s.foldPlain({ ...claim, identity: target, fault });
      else if (op === "fail") s.failActivation({ ...claim, activation: { identity: target, failure: { reason: "timeout", message: "x" } }, fault });
      else s.publishPreset({ ...claim, activation: { identity: target, digest: D2 }, preset: { "background.glass": 0.9 }, reapply: op === "reapply", fault });
    }).toThrow("crash");
    const after = s.read();
    expect({ ...after, epoch: "" }).toEqual({ ...pending, epoch: "" });
    expect(after.layers).toEqual(before.layers);
  });
});

describe("checking what a Reset to theme confirmation showed", () => {
  function applied() {
    const db = database();
    migrate(db);
    const s = createAppearanceStore(db, { paths: kindPaths, families: kindFamilies, copy: backgroundCopy });
    s.start();
    const a = s.claim("theme:a");
    s.publishPreset({ ...a, activation: { identity: "theme:a", digest: D1 }, preset: { "background.glass": 0.4 } });
    s.transact((tx) => tx.write({ expected: null, set: { "background.glass": 0.2 }, cause: "edit" }));
    const view = s.read();
    const reviewed = { epoch: view.epoch, revision: view.revision, identity: "theme:a", activationRev: view.activationRev };
    return { s, reviewed };
  }
  const edit = (s: AppearanceStore, set: Record<string, unknown>) => s.transact((tx) => tx.write({ expected: null, set, cause: "edit" }));

  it("nothing since: it holds", () => {
    const { s, reviewed } = applied();
    expect(s.checkReview(reviewed)).toEqual({ ok: true });
  });

  it("a personal choice since: it holds, since Reset to theme keeps personal choices", () => {
    const { s, reviewed } = applied();
    edit(s, { [X]: true });
    expect(s.checkReview(reviewed)).toEqual({ ok: true });
  });

  it("a themed edit since: leaf, naming it with its current value", () => {
    const { s, reviewed } = applied();
    edit(s, { "background.opacity": 0.5 });
    expect(s.checkReview(reviewed)).toEqual({ ok: false, code: "conflict", reason: "leaf", conflicts: [{ path: "background.opacity", current: 0.5 }] });
  });

  it("a claim for another palette, not yet committed: activation", () => {
    const { s, reviewed } = applied();
    s.claim("theme:b");
    expect(s.checkReview(reviewed)).toMatchObject({ ok: false, reason: "activation", conflicts: [{ path: "background.glass", current: 0.2 }] });
  });

  it("the reviewed activation is not the head's: activation", () => {
    const { s, reviewed } = applied();
    expect(s.checkReview({ ...reviewed, activationRev: reviewed.activationRev - 1 })).toMatchObject({ ok: false, reason: "activation" });
  });

  it("a publish of the same palette since, retiring nothing: activation", () => {
    const { s, reviewed } = applied();
    const again = s.claim("theme:a");
    s.publishPreset({ ...again, activation: { identity: "theme:a", digest: D2 }, preset: { "background.glass": 0.45 } });
    expect(s.read().activationRev).toBe(reviewed.activationRev);
    expect(s.checkReview(reviewed)).toMatchObject({ ok: false, reason: "activation" });
  });

  it("another epoch: epoch", () => {
    const { s, reviewed } = applied();
    expect(s.checkReview({ ...reviewed, epoch: "elsewhere" })).toMatchObject({ ok: false, reason: "epoch" });
  });

  it("a revision the store never committed: invalid", () => {
    const { s, reviewed } = applied();
    expect(s.checkReview({ ...reviewed, revision: reviewed.revision + 5 })).toMatchObject({ ok: false, code: "invalid" });
    expect(s.checkReview({ ...reviewed, revision: -1 })).toMatchObject({ ok: false, code: "invalid" });
  });

  it("A→B→A with B never published: the head is as reviewed, so it holds, and the reset clears exactly the reviewed edits", () => {
    const { s, reviewed } = applied();
    edit(s, { [X]: true });
    const shown = { ...reviewed, revision: s.read().revision };
    s.claim("theme:b");
    s.claim("theme:a");
    expect(s.read()).toMatchObject({ claim: "theme:a", switchPending: true, activationRev: reviewed.activationRev });
    expect(s.checkReview(shown)).toEqual({ ok: true });
    const claim = s.claim("theme:a");
    s.publishPreset({ ...claim, activation: { identity: "theme:a", digest: D1 }, preset: { "background.glass": 0.4 }, reapply: true, keepEditsAfter: shown.revision });
    const after = s.read();
    expect(after.layers.edits).toEqual({});
    expect(after.layers.base[X]).toBe(true);
    expect(after.values["background.glass"]).toBe(0.4);
    expect(after.switchPending).toBe(false);
  });

  it("a reset against the reviewed revision keeps edits made after it, even ones before its claim", () => {
    const { s, reviewed } = applied();
    edit(s, { "background.opacity": 0.5 });
    const claim = s.claim("theme:a");
    s.publishPreset({ ...claim, activation: { identity: "theme:a", digest: D1 }, preset: { "background.glass": 0.4 }, reapply: true, keepEditsAfter: reviewed.revision });
    expect(s.read().layers.edits).toEqual({ "background.opacity": 0.5 });
  });
});
