// The guarded first-install hook: a theme selects its advertised palette once,
// on its first install, and never over a choice the person made meanwhile.
//
// BB runs `bb.onInstall` handlers only on a fresh install (not on update,
// reload, enable or restart; again after removal and reinstall), outside its
// lifecycle lock, and stops waiting for them after 30 s without cancelling
// them. `theme.set` has no compare-and-set and `theme.get` carries no
// revision. So the hook:
//
//   1. skips when its receipt exists in the package's own KV (KV survives
//      removal; settings do not);
//   2. subscribes to system:config-changed and waits, at most CONNECT_MS, for
//      its realtime socket to report connected, since nothing is delivered
//      before the socket opens;
//   3. reads the selection;
//   4. reserves the receipt ("attempted", with a fresh attemptId) before any
//      setter call, so a failure or a crash still counts as the one attempt;
//   6. re-reads the receipt (still its own attempt?) and
//   7. the selection, the last await before the setter;
//   8. decides with decideGuard, synchronously: abandon when the plugin was
//      unloaded, another load owns the receipt, the selection changed, any
//      config-changed arrived, or the deadline passed;
//   9. unsubscribes and calls the object setter with the observed favicon;
//  10. writes the outcome, only while the receipt still carries its attemptId.
//
// It never retries, never throws, downloads nothing and logs one line.
// install-hook.test.ts replays the interleavings it was checked against.
import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { manifestThemeIds } from "./preset-server";

/** Version-independent and never renamed: every template reads this key. */
export const RECEIPT_KEY = "theme.firstInstall.v1";
/** Under BB's 30 s install wait, measured from the handler's start. */
export const DEADLINE_MS = 25_000;
/** The longest the hook waits for its event socket, counted against the deadline. */
export const CONNECT_MS = 3_000;

export type FaviconColor = string;
export type HostEvent = "system:config-changed" | "realtime:connection";

export type AbandonReason = "unloaded" | "superseded-attempt" | "selection-changed" | "config-changed" | "deadline";
export type FailReason = "setter-error" | "read-error" | "undeclared-palette";
export type Outcome = "attempted" | "selected" | "already-selected" | "abandoned" | "failed";

export interface Receipt {
  schema: 1;
  attemptId: string;
  packageId: string;
  attemptedVersion: string;
  /** ISO time the handler started. */
  attemptedAt: string;
  /** Full id plugin:<packageId>:<palette>. */
  target: string;
  initialThemeId: string;
  /** realtime:connection reported connected before the first selection read. */
  eventsLive: boolean;
  /** Time spent waiting for the socket (0 when it was already open). */
  connectMs: number;
  outcome: Outcome;
  reason?: AbandonReason | FailReason;
  message?: string;
  observedThemeId?: string;
  finishedAt?: string;
  /** From the handler's start; includes connectMs. */
  elapsedMs?: number;
}

/** The narrow part of BB the hook uses; bindHost adapts a plugin's `bb`. */
export interface FirstInstallHost {
  kvGet(key: string): Promise<unknown>;
  kvSet(key: string, value: unknown): Promise<void>;
  themeGet(): Promise<{ themeId: string; faviconColor: FaviconColor }>;
  themeSet(selection: { themeId: string; faviconColor: FaviconColor }): Promise<{ themeId: string }>;
  subscribe(event: HostEvent, callback: (payload: unknown) => void): () => void;
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  randomId(): string;
  log: { info(message: string): void; warn(message: string): void };
}

/** Disposal of the plugin load: set by bb.onDispose (disable, removal, reload). */
export interface Disposal {
  readonly disposed: boolean;
  onDispose(listener: () => void): () => void;
}

// ---- The guard -----------------------------------------------------------------------------

export interface GuardFacts {
  disposed: boolean;
  ownerChanged: boolean;
  selectionChanged: boolean;
  disturbed: boolean;
  expired: boolean;
}

/** The checks in priority order; the first true one names the reason. */
export const GUARD_ORDER = ["disposed", "ownerChanged", "selectionChanged", "disturbed", "expired"] as const satisfies ReadonlyArray<keyof GuardFacts>;
const GUARD_REASON: Record<keyof GuardFacts, AbandonReason> = {
  disposed: "unloaded",
  ownerChanged: "superseded-attempt",
  selectionChanged: "selection-changed",
  disturbed: "config-changed",
  expired: "deadline",
};

/** The only place the abandon decision is made: null means set. */
export function decideGuard(facts: GuardFacts): AbandonReason | null {
  for (const check of GUARD_ORDER) if (facts[check]) return GUARD_REASON[check];
  return null;
}

// ---- The manifest --------------------------------------------------------------------------

const LOCAL_THEME_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

/** The palette a package selects on its first install: package.json → genuiNext.firstInstall, or null. */
export function firstInstallPalette(manifest: unknown): string | null {
  const value = (manifest as { genuiNext?: { firstInstall?: unknown } } | null)?.genuiNext?.firstInstall;
  return typeof value === "string" && value.length <= 64 && LOCAL_THEME_ID.test(value) ? value : null;
}

// ---- One attempt ---------------------------------------------------------------------------

export interface AttemptOptions {
  pluginId: string;
  version: string;
  manifest: unknown;
  palette: string;
  disposal: Disposal;
}

export type AttemptResult =
  | { kind: "skipped"; receipt: unknown }
  | { kind: "not-reserved"; reason: string }
  | { kind: "finished"; receipt: Receipt; stored: boolean };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const ownedBy = (value: unknown, attemptId: string) => (value as { attemptId?: unknown } | null | undefined)?.attemptId === attemptId;

/** Resolves true once realtime:connection reports connected, false after `ms` or on dispose. */
function waitConnected(host: FirstInstallHost, disposal: Disposal, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    let unsubscribe: (() => void) | null = null;
    let timer: unknown = null;
    let stopListening: (() => void) | null = null;
    const end = (live: boolean) => {
      if (done) return;
      done = true;
      if (timer !== null) host.clearTimeout(timer);
      unsubscribe?.();
      stopListening?.();
      resolve(live);
    };
    if (disposal.disposed) return end(false);
    timer = host.setTimeout(() => end(false), ms);
    stopListening = disposal.onDispose(() => end(false));
    unsubscribe = host.subscribe("realtime:connection", (payload) => {
      if ((payload as { state?: unknown } | null)?.state === "connected") end(true);
    });
    if (done) unsubscribe();
  });
}

function describe(receipt: Receipt): string {
  const why = receipt.reason === undefined ? "" : ` (${receipt.reason}${receipt.message === undefined ? "" : `: ${receipt.message}`})`;
  const recovery = receipt.outcome === "selected" || receipt.outcome === "already-selected" ? "" : "; choose it in Appearance to use it";
  return `first install: ${receipt.outcome}${why}, ${receipt.target}, events ${receipt.eventsLive ? "live" : "not live"} after ${receipt.connectMs} ms, ${receipt.elapsedMs ?? 0} ms in all${recovery}`;
}

/** Runs one first-install attempt. Never throws. */
export async function runFirstInstall(host: FirstInstallHost, options: AttemptOptions): Promise<AttemptResult> {
  const t0 = host.now();
  const target = `plugin:${options.pluginId}:${options.palette}`;
  let unsubscribeConfig: (() => void) | null = null;
  const unsubscribe = () => {
    unsubscribeConfig?.();
    unsubscribeConfig = null;
  };
  try {
    // 1. One attempt per KV lifetime.
    const existing = await host.kvGet(RECEIPT_KEY);
    if (existing !== undefined) {
      host.log.info(`first install: skipped, a receipt exists (${String((existing as { outcome?: unknown } | null)?.outcome)})`);
      return { kind: "skipped", receipt: existing };
    }

    // 2. Subscribe, then wait (bounded) for the socket, so events can arrive at all.
    let disturbed = false;
    unsubscribeConfig = host.subscribe("system:config-changed", () => {
      disturbed = true;
    });
    const c0 = host.now();
    const eventsLive = await waitConnected(host, options.disposal, CONNECT_MS);
    const connectMs = host.now() - c0;
    if (options.disposal.disposed) {
      unsubscribe();
      host.log.info("first install: not attempted, the plugin was unloaded while it waited");
      return { kind: "not-reserved", reason: "unloaded" };
    }
    // Nothing could be delivered before connected; the window starts at the read below.
    disturbed = false;

    // 3-4. Read the selection, then reserve.
    const initial = await host.themeGet();
    const attemptId = host.randomId();
    const reserved: Receipt = {
      schema: 1,
      attemptId,
      packageId: options.pluginId,
      attemptedVersion: options.version,
      attemptedAt: new Date(t0).toISOString(),
      target,
      initialThemeId: initial.themeId,
      eventsLive,
      connectMs,
      outcome: "attempted",
    };
    try {
      await host.kvSet(RECEIPT_KEY, reserved);
    } catch (error) {
      unsubscribe();
      host.log.warn(`first install: not attempted, the receipt could not be stored: ${messageOf(error)}`);
      return { kind: "not-reserved", reason: "kv" };
    }

    const finish = async (patch: Pick<Receipt, "outcome"> & Partial<Receipt>): Promise<AttemptResult> => {
      unsubscribe();
      const now = host.now();
      const receipt: Receipt = { ...reserved, ...patch, finishedAt: new Date(now).toISOString(), elapsedMs: now - t0 };
      let stored = false;
      let note = "";
      try {
        // 10. Only the load whose attempt the receipt carries writes the outcome.
        if (ownedBy(await host.kvGet(RECEIPT_KEY), attemptId)) {
          await host.kvSet(RECEIPT_KEY, receipt);
          stored = true;
        } else {
          note = "; another load owns the receipt, so this outcome was not stored";
        }
      } catch (error) {
        note = `; the outcome could not be stored: ${messageOf(error)}`;
      }
      (stored ? host.log.info : host.log.warn)(`${describe(receipt)}${note}`);
      return { kind: "finished", receipt, stored };
    };

    // 5. Nothing to set.
    if (!manifestThemeIds(options.manifest).includes(options.palette)) return finish({ outcome: "failed", reason: "undeclared-palette" });
    if (initial.themeId === target) return finish({ outcome: "already-selected" });

    // 6-7. The re-reads; the selection read is the last await before the setter.
    let mine: unknown;
    let now: { themeId: string; faviconColor: FaviconColor };
    try {
      mine = await host.kvGet(RECEIPT_KEY);
      now = await host.themeGet();
    } catch (error) {
      return finish({ outcome: "failed", reason: "read-error", message: messageOf(error) });
    }

    // 8-9. Synchronous from here to the setter call.
    const reason = decideGuard({
      disposed: options.disposal.disposed,
      ownerChanged: !ownedBy(mine, attemptId),
      selectionChanged: now.themeId !== initial.themeId,
      disturbed,
      expired: host.now() - t0 > DEADLINE_MS,
    });
    if (reason !== null) {
      return finish({ outcome: "abandoned", reason, ...(reason === "selection-changed" ? { observedThemeId: now.themeId } : {}) });
    }
    unsubscribe();
    let setter: Promise<unknown>;
    try {
      setter = host.themeSet({ themeId: target, faviconColor: now.faviconColor });
    } catch (error) {
      setter = Promise.reject(error);
    }
    try {
      await setter;
    } catch (error) {
      return finish({ outcome: "failed", reason: "setter-error", message: messageOf(error) });
    }
    return finish({ outcome: "selected" });
  } catch (error) {
    unsubscribe();
    host.log.warn(`first install: not attempted: ${messageOf(error)}`);
    return { kind: "not-reserved", reason: "error" };
  }
}

// ---- Binding to a plugin -------------------------------------------------------------------

/** The hook's view of a plugin's `bb`. */
export function bindHost(bb: BbPluginApi): FirstInstallHost {
  return {
    kvGet: (key) => bb.storage.kv.get(key),
    kvSet: (key, value) => bb.storage.kv.set(key, value),
    themeGet: () => bb.sdk.theme.get(),
    themeSet: (selection) => bb.sdk.theme.set(selection as Parameters<BbPluginApi["sdk"]["theme"]["set"]>[0] & object),
    subscribe: (event, callback) => bb.sdk.subscribe({ event, callback } as Parameters<BbPluginApi["sdk"]["subscribe"]>[0]),
    now: () => Date.now(),
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    randomId: () => randomUUID(),
    log: { info: (message) => bb.log.info(message), warn: (message) => bb.log.warn(message) },
  };
}

/**
 * Registers the first-install hook, in the factory. A manifest without
 * genuiNext.firstInstall registers nothing: the theme never selects itself.
 */
export function registerFirstInstall(bb: BbPluginApi, options: { manifest: unknown }): void {
  const palette = firstInstallPalette(options.manifest);
  if (palette === null) return;
  const listeners = new Set<() => void>();
  const disposal = {
    disposed: false,
    onDispose(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  bb.onDispose(() => {
    disposal.disposed = true;
    for (const listener of [...listeners]) listener();
  });
  const version = String((options.manifest as { version?: unknown } | null)?.version ?? "");
  bb.onInstall(async () => {
    await runFirstInstall(bindHost(bb), { pluginId: bb.pluginId, version, manifest: options.manifest, palette, disposal });
  });
}
