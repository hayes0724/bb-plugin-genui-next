// Test-only: a scriptable BB for the theme sync service (theme area, catalog,
// plugin list, preset.get, events), a fake clock, and a started store on real
// SQLite. Each test drives it step by step.
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { experimental_BbHttpError } from "@get-bb/plugin-sdk";
import type { ChangeSignal } from "../appearance/model";
import { appearanceFamilies, appearancePaths } from "../appearance/paths";
import { createAppearanceStore, type AppearanceStore, type AppearanceView } from "../appearance/store";
import { backgroundCopy } from "../background/legacy-copy";
import { MIGRATIONS } from "../migrations";
import { commitRow, startMediaHasher } from "../background/hasher";
import { createStager } from "../background/stage";
import { createFontStager, type FontStagerDeps } from "../fonts/stage";
import { createAssetStep, type AssetStep } from "./assets";
import type { Fault } from "./commit";
import type { PluginRow, Timers } from "./observe";
import { createThemeSync, type SyncEvent, type SyncHost, type ThemeSync } from "./service";

/** Lets every pending promise and immediate run. */
export async function settle(rounds = 30): Promise<void> {
  for (let round = 0; round < rounds; round += 1) await new Promise((resolve) => setImmediate(resolve));
}

export class FakeClock implements Timers {
  t = 1_000_000;
  private queue: Array<{ at: number; id: number; callback: () => void }> = [];
  private ids = 0;
  now = (): number => this.t;
  setTimeout = (callback: () => void, ms: number): unknown => {
    const id = (this.ids += 1);
    this.queue.push({ at: this.t + ms, id, callback });
    return id;
  };
  clearTimeout = (handle: unknown): void => {
    this.queue = this.queue.filter((entry) => entry.id !== handle);
  };
  get pending(): number {
    return this.queue.length;
  }
  /** Moves time forward, firing each due timer in order and settling after each. */
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      await settle();
      const due = this.queue.filter((entry) => entry.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (due === undefined) break;
      this.queue = this.queue.filter((entry) => entry !== due);
      this.t = due.at;
      due.callback();
    }
    this.t = end;
    await settle();
  }
  /** Advances poll interval by poll interval: `count` ticks of 10 s. */
  async ticks(count: number, pollMs = 10_000): Promise<void> {
    for (let tick = 0; tick < count; tick += 1) await this.advance(pollMs);
  }
}

export const plugin = (id: string, extra: Partial<PluginRow> = {}): PluginRow => ({
  id,
  enabled: true,
  status: "running",
  version: "1.0.0",
  updatedAt: "2026-12-01T00:00:00.000Z",
  rootDir: `/plugins/${id}`,
  ...extra,
});

/** A supplier's `ok` envelope for a palette with these settings. */
export function okAnswer(localId: string, settings: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { envelopeVersion: 1, themeId: localId, status: "ok", preset: { version: 2, themeId: localId, settings, ...extra } };
}

type Answer = Record<string, unknown> | { error: string } | "hang";

interface Deferred {
  promise: Promise<void>;
  release(): void;
}
function deferred(): Deferred {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

/** BB as the service sees it. Palettes: plugin:acme:a, plugin:acme:b, plugin:other:c, file:sepia, default. */
export class FakeBb {
  themeId = "default";
  catalog = {
    custom: ["file:sepia"],
    plugins: [
      { id: "plugin:acme:a", pluginId: "acme" },
      { id: "plugin:acme:b", pluginId: "acme" },
      { id: "plugin:other:c", pluginId: "other" },
    ],
  };
  plugins: PluginRow[] = [plugin("acme"), plugin("other")];
  /** BB's built-in palettes, which the catalog does not list. */
  builtins = ["default", "nord"];
  answers = new Map<string, Answer>();
  /** Suppliers served by a real package (see loadFixture), by plugin id; they answer before `answers`. */
  suppliers = new Map<string, (localId: string, signal: AbortSignal) => Promise<unknown>>();
  /** When set, the next preset.get calls wait for release(). */
  gate: Deferred | null = null;
  /** Called on each preset.get, before it answers (tests change the world here). */
  onPreset: ((localId: string) => void) | null = null;
  /** Called on each theme.get; may return a different theme id for this read only. */
  onThemeGet: ((count: number) => string | "hang" | "fail" | void) | null = null;
  /** Called on each plugins.list; "hang" makes this read wait until it is aborted. */
  onList: ((count: number) => "hang" | void) | null = null;
  /** Called on each subscribe; a throw is what a failing bb.sdk.subscribe does. */
  onSubscribe: ((event: SyncEvent) => void) | null = null;
  counts = { themeGet: 0, catalog: 0, list: 0, preset: 0, set: 0 };
  presetCalls: string[] = [];
  listeners = new Map<string, Set<(payload: unknown) => void>>();

  hold(): Deferred {
    this.gate = deferred();
    return this.gate;
  }

  emit(event: SyncEvent, payload: unknown = {}): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(payload);
  }

  /** The person selects a palette; BB commits it and raises the config event unless `silent`. */
  select(themeId: string, options: { silent?: boolean } = {}): void {
    this.themeId = themeId;
    if (options.silent !== true) this.emit("system:config-changed");
  }

  setPlugin(id: string, extra: Partial<PluginRow> | null): void {
    this.plugins = this.plugins.filter((row) => row.id !== id);
    if (extra !== null) this.plugins.push(plugin(id, extra));
  }

  /** bb.sdk.theme.resolve: a palette BB has, or BB's 404 for one it does not. */
  resolveTheme = async (themeId: string): Promise<{ themeId: string }> => {
    const known = this.builtins.includes(themeId) || this.catalog.custom.includes(themeId) || this.catalog.plugins.some((entry) => entry.id === themeId);
    if (!known) throw new experimental_BbHttpError({ status: 404, code: "theme_not_found", message: `Custom theme '${themeId}' not found.`, body: null });
    return { themeId };
  };

  get listenerCount(): number {
    return [...this.listeners.values()].reduce((sum, set) => sum + set.size, 0);
  }

  host: SyncHost = {
    themeGet: async (signal) => {
      this.counts.themeGet += 1;
      const override = this.onThemeGet?.(this.counts.themeGet);
      if (override === "hang") await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      if (override === "fail") throw new Error("theme.get failed");
      return { themeId: typeof override === "string" ? override : this.themeId };
    },
    themeCatalog: async () => {
      this.counts.catalog += 1;
      return this.catalog;
    },
    pluginsList: async (signal) => {
      this.counts.list += 1;
      if (this.onList?.(this.counts.list) === "hang") {
        await new Promise((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return { plugins: this.plugins.map((row) => ({ ...row })) };
    },
    callPreset: async ({ pluginId, localId, signal }) => {
      this.counts.preset += 1;
      this.presetCalls.push(localId);
      if (this.gate !== null) {
        const gate = this.gate;
        await gate.promise;
      }
      this.onPreset?.(localId);
      const served = this.suppliers.get(pluginId);
      if (served !== undefined) return served(localId, signal);
      const answer = this.answers.get(localId);
      if (answer === undefined) throw Object.assign(new Error("unknown method"), { code: "unknown_method" });
      if (answer === "hang") {
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
      if (typeof answer === "object" && typeof answer.error === "string") throw Object.assign(new Error(answer.error), { code: answer.error });
      return answer;
    },
    subscribe: (event, callback) => {
      this.onSubscribe?.(event);
      let set = this.listeners.get(event);
      if (set === undefined) this.listeners.set(event, (set = new Set()));
      set.add(callback);
      return () => set!.delete(callback);
    },
  };
}

/** No asset is named in these presets; staging must not be reached. */
export const noAssets: AssetStep = {
  prepare: async (input) => {
    if (Object.keys(input.reading.assets).length > 0) throw new Error("this harness stages no assets");
    return { ok: true, layer: {}, identities: {}, assets: {} };
  },
};

export interface World {
  db: Database.Database;
  file: string;
  store: AppearanceStore;
  bb: FakeBb;
  clock: FakeClock;
  signals: ChangeSignal[];
  /** While set, a signal the service sends is lost on the way: the publish returns, nothing arrives. */
  loseSignals: boolean;
  /** While above 0, the service's signal throws (and counts down): a publish that fails. */
  failSignals: number;
  /** What the service logged (bb.log.warn in production). */
  logs: string[];
  /** Claims the store saw (generation numbers in order). */
  sync: ThemeSync;
  start(): Promise<void>;
  stop(): Promise<void>;
  /**
   * A service restart in the same process: BB stops the service and starts it
   * again on the same object, as production's registration does. `fault`
   * replaces the commit fault from then on.
   */
  restartService(options?: { fault?: Fault }): Promise<void>;
  head(): AppearanceView;
  /** With `stage`: each stage's result, `via` for staged bytes (library, stage, fetched) or the failure code; a font file's prefixed `font:`. */
  stageLog: string[];
  edit(set: Record<string, unknown>): void;
  generation(): number;
  close(): void;
}

const cleanups: Array<() => void> = [];
export function cleanupWorlds(): void {
  cleanups.splice(0).forEach((cleanup) => cleanup());
}

/** The schema, migrated once per worker; each database starts as a copy of it. */
let template: string | null = null;

/**
 * A migrated plugin database in a temp directory of its own; `dispose` (a
 * cleanup list) removes it. Migrating takes most of a fresh file's time, so
 * the schema is migrated once and copied.
 */
export function migratedFile(dispose: Array<() => void> = cleanups): string {
  if (template === null) {
    const dir = mkdtempSync(join(tmpdir(), "theme-sync-template-"));
    process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "plugin.db");
    const db = new Database(file);
    // Before any table: auto_vacuum takes effect only on a database created with it.
    db.pragma("auto_vacuum = INCREMENTAL");
    db.pragma("synchronous = OFF");
    for (const statement of MIGRATIONS) db.exec(statement);
    db.close();
    template = file;
  }
  const dir = mkdtempSync(join(tmpdir(), "theme-sync-"));
  dispose.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "plugin.db");
  copyFileSync(template, file);
  return file;
}

/**
 * Opens `file` as BB opens a plugin's database (incremental auto_vacuum, WAL,
 * busy timeout 5000), but without fsync: the rows model process and service
 * restarts (close and reopen), which fsync does not affect, and under a
 * full-suite run each fsync waited on the disk long enough to hit the
 * per-test limit.
 */
export function openDatabase(file: string): Database.Database {
  const db = new Database(file);
  db.pragma("auto_vacuum = INCREMENTAL");
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("synchronous = OFF");
  return db;
}

export function openStore(db: Database.Database, now: () => number): AppearanceStore {
  const store = createAppearanceStore(db, { paths: appearancePaths, families: appearanceFamilies, copy: backgroundCopy, now });
  store.start();
  return store;
}

export interface WorldOptions {
  file?: string;
  bb?: FakeBb;
  clock?: FakeClock;
  fault?: Fault;
  assets?: AssetStep;
  /** Stage the presets' clips and font files for real (the stagers over this world's store) instead of `noAssets`. */
  stage?: boolean;
  /** The font stager's network seams, when a preset names a font by URL. */
  fontDownload?: FontStagerDeps["download"];
  /** Wraps the asset step (a test reaching into the publish's promoter). */
  wrapAssets?: (step: AssetStep) => AssetStep;
}

export function world(options: WorldOptions = {}): World {
  const file = options.file ?? migratedFile();
  const db = openDatabase(file);
  cleanups.push(() => db.open && db.close());
  const clock = options.clock ?? new FakeClock();
  const bb = options.bb ?? new FakeBb();
  const store = openStore(db, clock.now);
  const signals: ChangeSignal[] = [];
  const logs: string[] = [];
  let assets = options.assets ?? noAssets;
  const stageLog: string[] = [];
  if (options.stage === true) {
    const hasherStop = new AbortController();
    cleanups.push(() => hasherStop.abort(new Error("cleanup")));
    const hasher = startMediaHasher({
      db,
      signal: hasherStop.signal,
      log: () => {},
      // As the background feature commits a hashed row, without its signal.
      commit: (input) => {
        store.transact((tx) => commitRow(db, tx, { ...input, path: "background.media" }));
      },
    });
    const stager = createStager({ db, store, hasher, now: clock.now });
    const fontStager = createFontStager({ db, store, now: clock.now, ...(options.fontDownload === undefined ? {} : { download: options.fontDownload }) });
    assets = createAssetStep({
      stageClip: async (request) => {
        const outcome = await stager.stageClip(request);
        stageLog.push(outcome.ok ? outcome.via : outcome.code);
        return outcome;
      },
      stageFont: async (request) => {
        const outcome = await fontStager.stageFont(request);
        stageLog.push(outcome.ok ? `font:${outcome.via}` : `font:${outcome.code}`);
        return outcome;
      },
      now: clock.now,
    });
  }
  if (options.wrapAssets !== undefined) assets = options.wrapAssets(assets);
  let controller = new AbortController();
  let running: Promise<void> = Promise.resolve();
  let fault = options.fault;
  const sync = createThemeSync({
    host: bb.host,
    store,
    assets,
    signal: (view) => {
      if (w.failSignals > 0) {
        w.failSignals -= 1;
        throw new Error("publish failed");
      }
      if (!w.loseSignals) signals.push(view);
    },
    now: clock.now,
    timers: clock,
    fault: (point) => fault?.(point),
    log: (message) => logs.push(message),
  });
  const w: World = {
    db,
    file,
    store,
    bb,
    clock,
    signals,
    logs,
    loseSignals: false,
    failSignals: 0,
    sync,
    async start() {
      controller = new AbortController();
      running = w.sync.start(controller.signal);
      await settle();
    },
    async stop() {
      controller.abort(new Error("stopped"));
      await running;
      await settle();
    },
    async restartService(restart = {}) {
      await w.stop();
      if ("fault" in restart) fault = restart.fault;
      await w.start();
    },
    head: () => store.read(),
    stageLog,
    edit(set) {
      store.transact((tx) => tx.write({ expected: null, set, cause: "edit" }));
    },
    generation: () => (db.prepare("SELECT generation FROM appearance_head WHERE id = 1").pluck().get() as number),
    close() {
      controller.abort(new Error("closed"));
    },
  };
  cleanups.push(() => controller.abort(new Error("cleanup")));
  return w;
}

export const A = "acme:plugin:acme:a";
export const B = "acme:plugin:acme:b";
export const C = "other:plugin:other:c";

