// A run's commit step (design §3 steps 6.2–7) and the crash and restart rows
// (.30.2 acceptance): for each fault point × operation, the run dies there,
// the database is closed and reopened (a process restart) or kept open (a
// service restart in the same process), and the store started again. The read
// must be the complete old snapshot or the complete new one, field for field.
// Real SQLite in a temp file.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { backgroundCopy } from "../background/legacy-copy";
import { appearanceFamilies, appearancePaths } from "../appearance/paths";
import { genuiCatalog } from "../appearance/server";
import { createAppearanceStore, type AppearanceStore, type AppearanceView } from "../appearance/store";
import { MIGRATIONS } from "../migrations";
import { commitStep, type CommitOp, type FaultPoint } from "./commit";

const dirs: string[] = [];
const opened: Database.Database[] = [];
afterEach(() => {
  opened.splice(0).forEach((db) => db.open && db.close());
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

function open(file: string): { db: Database.Database; store: AppearanceStore } {
  const db = new Database(file);
  opened.push(db);
  const store = createAppearanceStore(db, {
    paths: appearancePaths,
    families: appearanceFamilies,
    copy: backgroundCopy,
    catalog: genuiCatalog,
    now: () => 5_000,
  });
  store.start();
  return { db, store };
}

const A = "acme:plugin:acme:a";
const B = "acme:plugin:acme:b";
const D1 = "sha256:" + "d1".repeat(32);
const D2 = "sha256:" + "d2".repeat(32);
const supplier = { pluginId: "acme", version: "1.0.0", fingerprint: "1.0.0|t" };

/** A applied (glass 0.4) with the edit glass 0.2: the old snapshot every row starts from. */
function seeded() {
  const dir = mkdtempSync(join(tmpdir(), "theme-sync-"));
  dirs.push(dir);
  const file = join(dir, "plugin.db");
  const first = new Database(file);
  for (const statement of MIGRATIONS) first.exec(statement);
  first.close();
  const { db, store } = open(file);
  const claim = store.claim(A);
  store.publishPreset({ ...claim, activation: { identity: A, themeId: "plugin:acme:a", supplier, digest: D1 }, preset: { "background.glass": 0.4 } });
  store.transact((tx) => tx.write({ expected: null, set: { "background.glass": 0.2 }, cause: "edit" }));
  return { file, db, store };
}

/** Each operation as a run reaches its commit: claim, then the commit step's input. */
const OPERATIONS: Record<string, { target: string; op: (claim: { generation: number; expected: number }) => CommitOp }> = {
  "publish (switch to B)": {
    target: B,
    op: (claim) => ({
      kind: "publish",
      input: { ...claim, activation: { identity: B, themeId: "plugin:acme:b", supplier, digest: D2 }, preset: { "background.fit": "contain" } },
    }),
  },
  "fold (plain)": { target: "plain:default", op: (claim) => ({ kind: "fold", input: { ...claim, identity: "plain:default" } }) },
  "failed activation (B)": {
    target: B,
    op: (claim) => ({
      kind: "fail",
      input: { ...claim, activation: { identity: B, themeId: "plugin:acme:b", supplier, failure: { reason: "invalid_preset", message: "bad" } } },
    }),
  },
};

/** What a reader sees, without the per-start epoch. */
const snapshot = (view: AppearanceView) => {
  const { epoch: _epoch, ...rest } = view;
  return rest;
};

/** The complete new snapshot: the same operation with no fault. */
function expectedNew(name: string) {
  const { store } = seeded();
  const { target, op } = OPERATIONS[name]!;
  const outcome = commitStep({ store, signal: () => {} }, op(store.claim(target)));
  expect(outcome).toMatchObject({ ok: true, changed: true });
  return snapshot(store.read());
}

const FAULTS: Array<[FaultPoint, "old" | "new"]> = [
  ["before-commit", "old"],
  ["after-commit", "new"],
  ["before-signal", "new"],
];

describe("the commit step", () => {
  it("signals once, with the commit's seq and epoch, when the commit changed something", () => {
    const { store } = seeded();
    const signal = vi.fn();
    const { target, op } = OPERATIONS["publish (switch to B)"]!;
    commitStep({ store, signal }, op(store.claim(target)));
    const view = store.read();
    expect(signal.mock.calls).toEqual([[{ seq: view.seq, epoch: view.epoch }]]);
  });

  it("does not signal a superseded commit or one that changed nothing", () => {
    const { store } = seeded();
    const signal = vi.fn();
    const stale = store.claim(B);
    store.claim("plain:default");
    expect(commitStep({ store, signal }, OPERATIONS["publish (switch to B)"]!.op(stale))).toMatchObject({ ok: false, code: "superseded" });
    // A refresh of A with A's digest, on a store where A is claimed and applied: the no-op.
    const fresh = seeded().store;
    const again = fresh.claim(A);
    const outcome = commitStep(
      { store: fresh, signal },
      { kind: "publish", input: { ...again, activation: { identity: A, supplier, digest: D1 }, preset: { "background.glass": 0.4 } } },
    );
    expect(outcome).toMatchObject({ ok: true, changed: false });
    expect(signal).not.toHaveBeenCalled();
  });

  describe.each(Object.keys(OPERATIONS))("%s", (name) => {
    it.each(FAULTS)("dies at %s: after a process restart the read is the complete %s snapshot", (point, which) => {
      const { file, db, store } = seeded();
      const old = snapshot(store.read());
      const { target, op } = OPERATIONS[name]!;
      const claim = store.claim(target);
      const claimed = snapshot(store.read());
      const signal = vi.fn();
      const fault = (at: FaultPoint) => {
        if (at !== point) return undefined;
        if (point === "before-signal") return "drop" as const;
        throw new Error(`crash at ${at}`);
      };
      const run = () => commitStep({ store, signal, fault }, op(claim));
      if (point === "before-signal") expect(run()).toMatchObject({ ok: true, changed: true, signalled: false });
      else expect(run).toThrow(`crash at ${point}`);
      expect(signal).not.toHaveBeenCalled();
      db.close();
      const reopened = snapshot(open(file).store.read());
      // The claim itself committed before the run's commit step.
      const expected = which === "old" ? claimed : expectedNew(name);
      expect(reopened).toEqual(expected);
      if (which === "old") {
        expect(reopened.layers).toEqual(old.layers);
        expect(reopened.values).toEqual(old.values);
        expect(reopened.activation).toEqual(old.activation);
        expect(reopened.seq).toBe(old.seq);
      }
    });

    it.each(FAULTS)("dies at %s: after a service restart in the same process the read is the complete %s snapshot", (point, which) => {
      const { db, store } = seeded();
      const { target, op } = OPERATIONS[name]!;
      const claim = store.claim(target);
      const claimed = snapshot(store.read());
      const fault = (at: FaultPoint) => {
        if (at !== point) return undefined;
        if (point === "before-signal") return "drop" as const;
        throw new Error(`crash at ${at}`);
      };
      const run = () => commitStep({ store, signal: () => {}, fault }, op(claim));
      if (point === "before-signal") expect(run()).toMatchObject({ ok: true, changed: true, signalled: false });
      else expect(run).toThrow(`crash at ${point}`);
      // The store stays open; the new service reads through a fresh store object.
      const again = createAppearanceStore(db, { paths: appearancePaths, families: appearanceFamilies, copy: backgroundCopy, catalog: genuiCatalog, now: () => 5_000 });
      expect(snapshot(again.read())).toEqual(which === "old" ? claimed : expectedNew(name));
    });
  });
});
