// Theme imports end to end, one table row per interleaving: claim, stage,
// publish with promotion, and what the appearance resolves to. A numbered
// row name is the interleaving's number in the design notes. Real SQLite with
// the shipped migrations, real files; the network is stubbed and the hasher
// is released step by step.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { appearancePaths } from "../appearance/paths";
import { createAppearanceStore, type AppearanceStore, type PathSpec } from "../appearance/store";
import { assetIdentity, presetDigest } from "../contract/digest";
import { MIGRATIONS } from "../migrations";
import { presetContract } from "../settings";
import type { FailureCode, StageSource } from "./content";
import { expectContentInvariant } from "./content-invariant.fixture";
import { withContent } from "./content-store";
import { commitRow, startMediaHasher, type MediaHasher } from "./hasher";
import { backgroundCopy } from "./legacy-copy";
import { MAX_LIBRARY_ENTRIES } from "./model";
import type { PresetClip } from "./preset";
import { promoteStaged } from "./promote";
import { createStager, presetEntry, type StageOutcome } from "./stage";
import { fetchStub, lookupStub, mp4, ok, png, redirect, webm } from "./test-helpers";

const BYTES = {
  sea: mp4(3000),
  sky: webm(3100),
  seaCut2: mp4(3200),
  mine: png(500),
} as const;
type BytesName = keyof typeof BYTES;
const content = (name: BytesName) => assetIdentity(BYTES[name]);

const URL_SEA = "https://cdn.example.com/sea.mp4";
const URL_BLOCKED = "https://cdn.example.com/blocked.mp4";

/** The clips a theme can name. */
const CLIPS = {
  sea: { name: "Sea", file: "./assets/sea.mp4" },
  sky: { name: "Sky", file: "./assets/sky.mp4" },
  remoteSea: { name: "Sea", url: URL_SEA },
  blocked: { name: "Blocked", url: URL_BLOCKED },
  outside: { name: "Outside", file: "./assets/outside.mp4" },
} satisfies Record<string, PresetClip>;
type ClipName = keyof typeof CLIPS;

type Step =
  | { claim: string; as: string }
  /** Stages a clip under a claim. `claimDuringFetch` lands a newer claim while the bytes are in flight; `abort` cancels the run then. */
  | {
      stage: string;
      clip: ClipName;
      as: string;
      refetch?: boolean;
      version?: string;
      claimDuringFetch?: string;
      abort?: boolean;
      /** Runs while the run waits for the hasher, after the memo was read. */
      duringHashWait?: { remove: BytesName };
      expect: "fetched" | "stage" | "library" | FailureCode | "superseded" | "aborted";
    }
  /** Publishes a staged clip (and any other leaves) under its claim, promoting inside the publish. */
  | {
      publish: string;
      identity: string;
      staged: string;
      leaves?: Record<string, unknown>;
      digestAs?: string;
      crash?: true;
      expect: "ok" | "superseded" | "throws";
    }
  | { fill: number }
  /** The person's own upload: hashed at insert. */
  | { upload: BytesName }
  /** An older build's insert: no hash. */
  | { olderBuild: BytesName }
  /** The person removes every hashed entry holding these bytes. */
  | { remove: BytesName }
  /** The person selects the entry holding these bytes (a base-layer write). */
  | { select: BytesName }
  | { editFile: ClipName; bytes: BytesName }
  /** Releases the hasher until no row is left unhashed. */
  | { hash: true }
  /** Drops every stage hold through the content store, as the kind's quota does for an older claim's. */
  | { dropStageHolds: true }
  /** A server restart: a new store and stager over the same database. */
  | { restart: true };

interface Row {
  name: string;
  quotaBytes?: number;
  steps: Step[];
  final: {
    library?: number;
    /** Stage rows still holding their content's pieces. */
    stagedBytes?: number;
    stageRows?: number;
    /** What background.media resolves to: the entry holding these bytes (the oldest), or null. */
    media?: BytesName | null;
    requested?: { content: BytesName } | StageSource;
    outcome?: string;
    values?: Record<string, unknown>;
    sameDigest?: [string, string];
    differentDigest?: [string, string];
    legacyActive?: BytesName | null;
    seqDelta?: number;
    /** What a build whose preset schema takes ids only shows for background.media. */
    olderBuildMedia?: BytesName | null;
  };
}

const rows: Row[] = [
  {
    name: "1: a newer claim lands while A's bytes are in flight: nothing is stored",
    steps: [
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "remoteSea", as: "a", claimDuringFetch: "acme:b", expect: "superseded" },
    ],
    final: { library: 0, stageRows: 0, media: null },
  },
  {
    name: "2: A staged, B claimed, A publishes: superseded, nothing promoted",
    steps: [
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a", expect: "fetched" },
      { claim: "acme:b", as: "g2" },
      { publish: "g1", identity: "acme:a", staged: "a", expect: "superseded" },
    ],
    final: { library: 0, stagedBytes: 1, media: null },
  },
  {
    name: "3: A→B→A reuses A's staged bytes by source key and promotes them",
    steps: [
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a1", expect: "fetched" },
      { claim: "acme:b", as: "g2" },
      { stage: "g2", clip: "sky", as: "b", expect: "fetched" },
      { publish: "g2", identity: "acme:b", staged: "b", expect: "ok" },
      { claim: "acme:a", as: "g3" },
      { stage: "g3", clip: "sea", as: "a3", expect: "stage" },
      { publish: "g3", identity: "acme:a", staged: "a3", expect: "ok" },
    ],
    final: { library: 2, media: "sea", outcome: "promoted", stagedBytes: 0 },
  },
  {
    name: "4: new content at 32 of 32: full, nothing evicted, the plain backdrop with the content requested",
    steps: [
      { fill: MAX_LIBRARY_ENTRIES },
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a", expect: "fetched" },
      { publish: "g1", identity: "acme:a", staged: "a", leaves: { "background.glass": 0.5 }, expect: "ok" },
    ],
    final: {
      library: MAX_LIBRARY_ENTRIES,
      media: null,
      requested: { content: "sea" },
      outcome: "full",
      values: { "background.glass": 0.5 },
      stagedBytes: 1,
    },
  },
  {
    name: "5: content equal to the person's own upload at 32 of 32: reused, no slot, no copy",
    steps: [
      { upload: "sea" },
      { fill: MAX_LIBRARY_ENTRIES - 1 },
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a", expect: "library" },
      { publish: "g1", identity: "acme:a", staged: "a", expect: "ok" },
    ],
    final: { library: MAX_LIBRARY_ENTRIES, media: "sea", outcome: "reused", stagedBytes: 0 },
  },
  {
    name: "6: the person deletes the theme's entry, then Retry re-reads and promotes it again",
    steps: [
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a", expect: "fetched" },
      { publish: "g1", identity: "acme:a", staged: "a", expect: "ok" },
      { remove: "sea" },
      { claim: "acme:a", as: "g2" },
      { stage: "g2", clip: "sea", as: "retry", refetch: true, expect: "fetched" },
      { publish: "g2", identity: "acme:a", staged: "retry", expect: "ok" },
    ],
    final: { library: 1, media: "sea", outcome: "promoted" },
  },
  {
    name: "6 (before Retry): the removed entry leaves the plain backdrop with the content requested",
    steps: [
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a", expect: "fetched" },
      { publish: "g1", identity: "acme:a", staged: "a", expect: "ok" },
      { remove: "sea" },
    ],
    final: { library: 0, media: null, requested: { content: "sea" } },
  },
  {
    name: "7: an upload takes the last slot between stage and publish: the publish records full",
    steps: [
      { fill: MAX_LIBRARY_ENTRIES - 1 },
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a", expect: "fetched" },
      { upload: "mine" },
      { publish: "g1", identity: "acme:a", staged: "a", expect: "ok" },
    ],
    final: { library: MAX_LIBRARY_ENTRIES, media: null, outcome: "full" },
  },
  {
    name: "8: a restart between stage and publish: the new run re-tags the staged bytes and promotes",
    steps: [
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a1", expect: "fetched" },
      { restart: true },
      { claim: "acme:a", as: "g2" },
      { stage: "g2", clip: "sea", as: "a2", expect: "stage" },
      { publish: "g2", identity: "acme:a", staged: "a2", expect: "ok" },
    ],
    final: { library: 1, media: "sea", outcome: "promoted" },
  },
  {
    name: "9: a crash inside the publish rolls back the entry and the revision; the bytes stay staged",
    steps: [
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a", expect: "fetched" },
      { publish: "g1", identity: "acme:a", staged: "a", crash: true, expect: "throws" },
    ],
    final: { library: 0, stagedBytes: 1, media: null, seqDelta: 0 },
  },
  {
    name: "10: a reload cancels the download: the run throws and stores nothing",
    steps: [
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "remoteSea", as: "a", abort: true, expect: "aborted" },
    ],
    final: { stageRows: 0, library: 0 },
  },
  {
    name: "11: a supplier update during a run: the new version reads afresh, the older run is superseded",
    steps: [
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "remoteSea", as: "v1", expect: "fetched" },
      { claim: "acme:a", as: "g2" },
      { stage: "g2", clip: "remoteSea", as: "v2", version: "1.1.0", expect: "fetched" },
      { publish: "g1", identity: "acme:a", staged: "v1", expect: "superseded" },
      { publish: "g2", identity: "acme:a", staged: "v2", expect: "ok" },
    ],
    final: { library: 1, media: "sea", stageRows: 2 },
  },
  {
    name: "12: a theme file edited in place under the same version: new content, the old entry kept",
    steps: [
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a1", expect: "fetched" },
      { publish: "g1", identity: "acme:a", staged: "a1", expect: "ok" },
      { editFile: "sea", bytes: "seaCut2" },
      { claim: "acme:a", as: "g2" },
      { stage: "g2", clip: "sea", as: "a2", expect: "fetched" },
      { publish: "g2", identity: "acme:a", staged: "a2", expect: "ok" },
    ],
    final: { library: 2, media: "seaCut2" },
  },
  {
    name: "13 and 19: a clip symlinked outside the package: escape, the plain backdrop with the file requested",
    steps: [
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "outside", as: "a", expect: "escape" },
      { publish: "g1", identity: "acme:a", staged: "a", expect: "ok" },
    ],
    final: { library: 0, stageRows: 0, media: null, requested: { file: "./assets/outside.mp4" }, outcome: "escape" },
  },
  {
    name: "16: an older build shows the base's media under the theme's content; back here it resolves again",
    steps: [
      { upload: "mine" },
      { select: "mine" },
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a", expect: "fetched" },
      { publish: "g1", identity: "acme:a", staged: "a", expect: "ok" },
    ],
    final: { media: "sea", olderBuildMedia: "mine" },
  },
  {
    name: "17: two entries with the same bytes: the content resolves to the oldest",
    steps: [
      { upload: "sea" },
      { upload: "sea" },
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a", expect: "library" },
      { publish: "g1", identity: "acme:a", staged: "a", expect: "ok" },
    ],
    final: { library: 2, media: "sea", outcome: "reused" },
  },
  {
    name: "18: a URL redirecting to a private address: blocked, other leaves publish, the URL requested",
    steps: [
      { upload: "mine" },
      { select: "mine" },
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "blocked", as: "a", expect: "blocked" },
      { publish: "g1", identity: "acme:a", staged: "a", leaves: { "background.glass": 0.5 }, expect: "ok" },
    ],
    final: { media: null, requested: { url: URL_BLOCKED }, outcome: "blocked", values: { "background.glass": 0.5 }, stageRows: 0 },
  },
  {
    name: "20: the staging quota is full: stage_full, published as a failure",
    quotaBytes: 1000,
    steps: [
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a", expect: "stage_full" },
      { publish: "g1", identity: "acme:a", staged: "a", expect: "ok" },
    ],
    final: { media: null, requested: { file: "./assets/sea.mp4" }, outcome: "stage_full", stageRows: 0 },
  },
  {
    name: "21: a refresh that still fails the same way keeps the digest",
    steps: [
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "blocked", as: "a1", expect: "blocked" },
      { publish: "g1", identity: "acme:a", staged: "a1", digestAs: "first", expect: "ok" },
      { claim: "acme:a", as: "g2" },
      { stage: "g2", clip: "blocked", as: "a2", expect: "blocked" },
      { publish: "g2", identity: "acme:a", staged: "a2", digestAs: "refresh", expect: "ok" },
    ],
    final: { sameDigest: ["first", "refresh"] },
  },
  {
    name: "22: Retry after a failure succeeds: the digest changes and the content replaces the marker",
    steps: [
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "outside", as: "a1", expect: "escape" },
      { publish: "g1", identity: "acme:a", staged: "a1", digestAs: "failed", expect: "ok" },
      { claim: "acme:a", as: "g2" },
      { stage: "g2", clip: "sea", as: "a2", refetch: true, expect: "fetched" },
      { publish: "g2", identity: "acme:a", staged: "a2", digestAs: "retried", expect: "ok" },
    ],
    final: { differentDigest: ["failed", "retried"], media: "sea", outcome: "promoted" },
  },
  {
    name: "23: a later theme version fixes the clip: a new key, a success, a new digest",
    steps: [
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "outside", as: "a1", expect: "escape" },
      { publish: "g1", identity: "acme:a", staged: "a1", digestAs: "v1", expect: "ok" },
      { claim: "acme:a", as: "g2" },
      { stage: "g2", clip: "sea", as: "a2", version: "1.1.0", expect: "fetched" },
      { publish: "g2", identity: "acme:a", staged: "a2", digestAs: "v2", expect: "ok" },
    ],
    final: { differentDigest: ["v1", "v2"], media: "sea" },
  },
  {
    name: "24: the entry the memo relied on is removed before the stage commit: the run reads again",
    steps: [
      { upload: "sea" },
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a1", expect: "library" },
      { claim: "acme:a", as: "g2" },
      { stage: "g2", clip: "sea", as: "a2", duringHashWait: { remove: "sea" }, expect: "fetched" },
      { publish: "g2", identity: "acme:a", staged: "a2", expect: "ok" },
    ],
    final: { library: 1, media: "sea", outcome: "promoted" },
  },
  {
    name: "25: the memo's entry is removed after the stage commit: the publish records missing",
    steps: [
      { upload: "sea" },
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a", expect: "library" },
      { remove: "sea" },
      { publish: "g1", identity: "acme:a", staged: "a", expect: "ok" },
    ],
    final: { library: 0, media: null, requested: { content: "sea" }, outcome: "missing" },
  },
  {
    name: "25 (pieces): the stage hold is dropped before the publish: the publish commits with missing and the plain backdrop",
    steps: [
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a", expect: "fetched" },
      { dropStageHolds: true },
      { publish: "g1", identity: "acme:a", staged: "a", leaves: { "background.glass": 0.5 }, expect: "ok" },
    ],
    final: {
      library: 0,
      stagedBytes: 0,
      media: null,
      requested: { content: "sea" },
      outcome: "missing",
      values: { "background.glass": 0.5 },
    },
  },
  {
    name: "25 (pieces), then Retry: the run reads the file again and promotes",
    steps: [
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a", expect: "fetched" },
      { dropStageHolds: true },
      { publish: "g1", identity: "acme:a", staged: "a", expect: "ok" },
      { claim: "acme:a", as: "g2" },
      { stage: "g2", clip: "sea", as: "a2", refetch: true, expect: "fetched" },
      { publish: "g2", identity: "acme:a", staged: "a2", expect: "ok" },
    ],
    final: { library: 1, stagedBytes: 0, media: "sea", outcome: "promoted" },
  },
  {
    name: "26: an older build's unhashed copy of the same bytes, with the library full: reused, not full",
    steps: [
      { olderBuild: "sea" },
      { fill: MAX_LIBRARY_ENTRIES - 1 },
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a", expect: "library" },
      { publish: "g1", identity: "acme:a", staged: "a", expect: "ok" },
    ],
    final: { library: MAX_LIBRARY_ENTRIES, media: "sea", outcome: "reused" },
  },
  {
    name: "27: a filled hash makes the theme's content resolve again: a commit, the legacy copy rewritten",
    steps: [
      { claim: "acme:a", as: "g1" },
      { stage: "g1", clip: "sea", as: "a", expect: "fetched" },
      { publish: "g1", identity: "acme:a", staged: "a", expect: "ok" },
      { olderBuild: "sea" },
      { remove: "sea" },
      { hash: true },
    ],
    final: { library: 1, media: "sea", legacyActive: "sea" },
  },
];

// ---- The runner ---------------------------------------------------------------

const opened: Database.Database[] = [];
const dirs: string[] = [];
const controllers: AbortController[] = [];
afterEach(() => {
  controllers.splice(0).forEach((controller) => controller.abort());
  opened.splice(0).forEach((db) => db.close());
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const contract = presetContract;
const OLDER_PATHS: readonly PathSpec[] = appearancePaths.map((spec) =>
  spec.path === "background.media"
    ? { path: spec.path, schema: z.string().regex(/^[0-9a-f]{24}$/).nullable(), default: null, slot: { resolve: (_db, value) => ({ value }) } }
    : spec,
);

async function run(row: Row) {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  const base = mkdtempSync(join(tmpdir(), "imports-"));
  dirs.push(base);
  const root = join(base, "theme");
  mkdirSync(join(root, "assets"), { recursive: true });
  mkdirSync(join(base, "outside"));
  writeFileSync(join(root, "assets/sea.mp4"), BYTES.sea);
  writeFileSync(join(root, "assets/sky.mp4"), BYTES.sky);
  writeFileSync(join(base, "outside/outside.mp4"), BYTES.sky);
  symlinkSync(join(base, "outside/outside.mp4"), join(root, "assets/outside.mp4"));

  const hooks: { duringFetch?: () => void; duringHashWait?: () => void } = {};
  const fetch = fetchStub({
    [URL_SEA]: () => {
      hooks.duringFetch?.();
      return ok(BYTES.sea);
    },
    [URL_BLOCKED]: () => redirect("http://internal.test/x.mp4"),
  });
  const lookup = lookupStub({ "internal.test": ["10.0.0.9"] });

  // The hasher waits at every pause until a step releases it.
  const waiting: Array<() => void> = [];
  const pump = async <T>(done: Promise<T>): Promise<T> => {
    let settled = false;
    const watched = done.finally(() => {
      settled = true;
    });
    // Awaited below; handled now so a rejection while pumping is not reported as unhandled.
    watched.catch(() => {});
    for (let round = 0; !settled && round < 2000; round += 1) {
      waiting.splice(0).forEach((resolve) => resolve());
      await new Promise((resolve) => setImmediate(resolve));
    }
    return watched;
  };

  let store!: AppearanceStore;
  let hasher!: MediaHasher;
  let stager!: ReturnType<typeof createStager>;
  const boot = () => {
    store = createAppearanceStore(db, { paths: appearancePaths, copy: backgroundCopy });
    store.start();
    const controller = new AbortController();
    controllers.push(controller);
    hasher = startMediaHasher({
      db,
      signal: controller.signal,
      pause: () => new Promise<void>((resolve) => waiting.push(resolve)),
      log: () => {},
      commit: (input) => {
        store.transact((tx) => commitRow(db, tx, { ...input, path: "background.media" }));
      },
    });
    stager = createStager({
      db,
      store,
      hasher: {
        hashesFor: (size) => {
          hooks.duringHashWait?.();
          return hasher.hashesFor(size);
        },
      },
      download: { fetch, lookup, timeoutMs: 2000 },
      ...(row.quotaBytes === undefined ? {} : { quota: { clip: { bytes: row.quotaBytes, memoRows: 256 } } }),
    });
  };
  boot();
  const startSeq = store.read().seq;
  let seqBeforeLastPublish = startSeq;

  let created = 0;
  const insert = (bytes: Buffer, hashed: boolean) => {
    created += 1;
    store.transact((tx) => {
      db.prepare(
        `INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at, content_hash)
         VALUES (?, 'entry', 'video', 'video/mp4', ?, ?, 'upload', NULL, ?, ?)`,
      ).run(`e${created.toString(16).padStart(23, "0")}`, bytes.length, bytes, created, hashed ? assetIdentity(bytes) : null);
      tx.bumpSeq();
    });
  };
  const removeContent = (name: BytesName) =>
    store.transact((tx) => {
      const ids = db.prepare("SELECT id FROM background_media WHERE content_hash = ?").pluck().all(content(name)) as string[];
      withContent(db, (c) => ids.forEach((id) => c.removeLibrary(id)));
      tx.bumpSeq();
    });

  const claims = new Map<string, { generation: number; expected: number }>();
  const staged = new Map<string, { outcome: StageOutcome; clip: ClipName; version: string }>();
  const digests = new Map<string, string>();

  for (const [index, step] of row.steps.entries()) {
    const at = `${row.name}, step ${index}`;
    if ("claim" in step) {
      claims.set(step.as, store.claim(step.claim));
    } else if ("stage" in step) {
      const runSignal = new AbortController();
      hooks.duringFetch = () => {
        if (step.claimDuringFetch !== undefined) store.claim(step.claimDuringFetch);
        if (step.abort === true) runSignal.abort(new Error("reloaded"));
      };
      let removeOnce = step.duringHashWait?.remove;
      hooks.duringHashWait = () => {
        if (removeOnce !== undefined) {
          removeContent(removeOnce);
          removeOnce = undefined;
        }
      };
      const version = step.version ?? "1.0.0";
      let outcome: StageOutcome | "aborted";
      try {
        outcome = await pump(
          stager.stageClip({
            generation: claims.get(step.stage)!.generation,
            supplier: { pluginId: "acme-theme", version, rootDir: root },
            clip: CLIPS[step.clip],
            ...(step.refetch === undefined ? {} : { refetch: step.refetch }),
            signal: runSignal.signal,
          }),
        );
      } catch (error) {
        if (!runSignal.signal.aborted) throw error;
        outcome = "aborted";
      }
      hooks.duringFetch = undefined;
      hooks.duringHashWait = undefined;
      const seen = outcome === "aborted" ? "aborted" : outcome.ok ? outcome.via : outcome.code;
      expect(seen, at).toBe(step.expect);
      if (outcome !== "aborted") staged.set(step.as, { outcome, clip: step.clip, version });
    } else if ("publish" in step) {
      const { outcome, clip, version } = staged.get(step.staged)!;
      if (!outcome.ok && outcome.code === "superseded") throw new Error(`${at}: cannot publish a superseded stage`);
      const entry = presetEntry(outcome as Exclude<StageOutcome, { code: "superseded" }>);
      const digest = presetDigest(contract, {
        supplier: { pluginId: "acme-theme", version },
        preset: { version: 2, themeId: "a", clip: CLIPS[clip] },
        assets: { clip: entry.identity },
      });
      if (step.digestAs !== undefined) digests.set(step.digestAs, digest);
      const claim = claims.get(step.publish)!;
      seqBeforeLastPublish = store.read().seq;
      const publish = () =>
        store.publishPreset({
          ...claim,
          activation: {
            identity: step.identity,
            supplier: { pluginId: "acme-theme", version, fingerprint: `${version}|` },
            digest,
            ...(entry.asset === undefined ? {} : { assets: { clip: entry.asset } }),
          },
          preset: { "background.media": entry.value, ...step.leaves },
          beforeCommit: (tx) => {
            const outcomes = outcome.ok
              ? promoteStaged(tx, {
                  refs: [{ id: "clip", content: outcome.content, name: CLIPS[clip].name, source: outcome.source }],
                  origin: step.identity,
                  now: 1_000 + index,
                })
              : {};
            if (step.crash === true) throw new Error("crashed mid-publish");
            return outcomes;
          },
        });
      if (step.expect === "throws") {
        expect(publish, at).toThrow("crashed");
      } else {
        const result = publish();
        expect(result.ok ? "ok" : result.code, at).toBe(step.expect);
      }
    } else if ("fill" in step) {
      for (let index = 0; index < step.fill; index += 1) insert(png(1000 + created), true);
    } else if ("upload" in step) {
      insert(BYTES[step.upload], true);
    } else if ("olderBuild" in step) {
      insert(BYTES[step.olderBuild], false);
    } else if ("remove" in step) {
      removeContent(step.remove);
    } else if ("select" in step) {
      const id = entryHolding(db, step.select);
      const { value } = store.transact((tx) => tx.write({ expected: null, set: { "background.media": id }, cause: "media" }));
      expect(value.ok, at).toBe(true);
    } else if ("editFile" in step) {
      writeFileSync(join(root, (CLIPS[step.editFile] as { file: string }).file), BYTES[step.bytes]);
    } else if ("hash" in step) {
      await pump(hasher.hashesFor());
    } else if ("restart" in step) {
      boot();
    } else if ("dropStageHolds" in step) {
      const keys = db.prepare("SELECT source_key FROM background_stage WHERE held = 1").pluck().all() as string[];
      db.transaction(() => withContent(db, (c) => keys.forEach((key) => c.unholdStage(key))))();
    }
    // Every step leaves the content store whole: pieces exactly where a holder needs them.
    expectContentInvariant(db);
  }
  return { db, store, digests, seqBeforeLastPublish };
}

const entryHolding = (db: Database.Database, name: BytesName) =>
  db
    .prepare("SELECT id FROM background_media WHERE content_hash = ? OR (content_hash IS NULL AND bytes = ?) ORDER BY created_at, rowid LIMIT 1")
    .pluck()
    .get(content(name), BYTES[name]) as string | undefined;

describe("theme imports", () => {
  it.each(rows.map((row) => [row.name, row] as const))("%s", async (_name, row) => {
    const { db, store, digests, seqBeforeLastPublish } = await run(row);
    const { final } = row;
    const view = store.read();
    const count = (sql: string) => db.prepare(sql).pluck().get() as number;
    if (final.library !== undefined) expect(count("SELECT count(*) FROM background_media"), "library").toBe(final.library);
    if (final.stagedBytes !== undefined) expect(count("SELECT count(*) FROM background_stage WHERE held = 1"), "staged bytes").toBe(final.stagedBytes);
    if (final.stageRows !== undefined) expect(count("SELECT count(*) FROM background_stage"), "stage rows").toBe(final.stageRows);
    if (final.media !== undefined) {
      const expected = final.media === null ? null : entryHolding(db, final.media);
      expect(expected, "an entry holds the expected bytes").not.toBeUndefined();
      expect(view.values["background.media"], "resolved media").toBe(expected);
    }
    if (final.requested !== undefined) {
      const requested = "content" in final.requested ? content(final.requested.content) : final.requested;
      expect(view.issues).toContainEqual(expect.objectContaining({ path: "background.media", layer: "preset", kind: "missing", requested }));
    }
    if (final.outcome !== undefined) expect(view.activation?.assets?.clip?.outcome, "asset outcome").toBe(final.outcome);
    if (final.values !== undefined) expect(view.values).toMatchObject(final.values);
    if (final.sameDigest !== undefined) expect(digests.get(final.sameDigest[0])).toBe(digests.get(final.sameDigest[1]));
    if (final.differentDigest !== undefined) expect(digests.get(final.differentDigest[0])).not.toBe(digests.get(final.differentDigest[1]));
    if (final.legacyActive !== undefined) {
      const active = db.prepare("SELECT active_id FROM background_state WHERE id = 1").pluck().get();
      expect(active, "legacy copy").toBe(final.legacyActive === null ? null : entryHolding(db, final.legacyActive));
    }
    if (final.seqDelta !== undefined) expect(view.seq - seqBeforeLastPublish, "seq").toBe(final.seqDelta);
    if (final.olderBuildMedia !== undefined) {
      const older = createAppearanceStore(db, { paths: OLDER_PATHS }).read();
      expect(older.values["background.media"], "older build").toBe(final.olderBuildMedia === null ? null : entryHolding(db, final.olderBuildMedia));
      expect(store.read().values["background.media"], "back on this build").toBe(view.values["background.media"]);
    }
  });
});
