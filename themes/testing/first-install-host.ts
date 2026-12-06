// Test-only: a scripted BB for the first-install hook. One shared "server"
// (the stored selection, the KV rows of each package, a fake clock) and one
// host per plugin load, each with its own realtime socket, as in BB: a load's
// socket starts opening on its first subscribe and delivers config-changed
// only once it is open. Scripts hook into numbered host calls to commit
// selections, fail calls or move the clock at exact points of an attempt.
import type { FaviconColor, FirstInstallHost, HostEvent } from "../shared/install-hook";

/** Lets every pending promise and immediate run. */
export async function settle(rounds = 20): Promise<void> {
  for (let round = 0; round < rounds; round += 1) await new Promise((resolve) => setImmediate(resolve));
}

export class FakeClock {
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
}

/** What BB keeps: the stored selection, every package's KV, and the order of everything written. */
export class FakeServer {
  readonly clock = new FakeClock();
  selection: { themeId: string; faviconColor: FaviconColor } = { themeId: "default", faviconColor: "default" };
  /** KV per package id. */
  readonly kv = new Map<string, Map<string, unknown>>();
  /** Every selection commit, in order, with who made it. */
  readonly commits: Array<{ themeId: string; by: string }> = [];
  /** Palettes theme.set accepts (built-ins plus each loaded package's). */
  readonly known = new Set(["default", "nord", "dracula", "gruvbox"]);
  private readonly sockets = new Set<FakeLoad>();

  kvOf(pluginId: string): Map<string, unknown> {
    let rows = this.kv.get(pluginId);
    if (rows === undefined) this.kv.set(pluginId, (rows = new Map()));
    return rows;
  }

  /** A committed selection (Appearance, `bb theme set`, or a setter): sends config-changed to every open socket. */
  commit(themeId: string, by = "person"): void {
    this.selection = { ...this.selection, themeId };
    this.commits.push({ themeId, by });
    this.configChanged();
  }

  /** Any committed config change (a keyboard setting, AI service status, ...). */
  configChanged(): void {
    for (const load of this.sockets) load.deliver("system:config-changed", { entity: "system", type: "changed", changes: ["config-changed"] });
  }

  attach(load: FakeLoad): void {
    this.sockets.add(load);
  }
}

type Step = "kvGet" | "kvSet" | "themeGet" | "themeSet";

export interface LoadOptions {
  pluginId: string;
  /** ms from the first subscribe until the socket opens; Infinity never opens; 0 opens at once. */
  openAfterMs?: number;
  /** The socket is already open when the hook starts (another subscription opened it). */
  alreadyOpen?: boolean;
}

/** One load of one package: its host calls, its socket, its log. */
export class FakeLoad implements FirstInstallHost {
  readonly pluginId: string;
  readonly logs: Array<{ level: "info" | "warn"; message: string }> = [];
  readonly setterCalls: Array<{ themeId: string; faviconColor: FaviconColor }> = [];
  /** Host calls per step, counted from 1. */
  readonly counts: Record<Step, number> = { kvGet: 0, kvSet: 0, themeGet: 0, themeSet: 0 };
  /** Runs before the numbered call of a step (or throws to fail it). */
  readonly before = new Map<string, () => void | Promise<void>>();
  /** Awaited before every call: lets a scheduler interleave loads. */
  gate: (step: Step) => Promise<void> = async () => {};
  subscribes = 0;
  unsubscribes = 0;
  private socket: "closed" | "connecting" | "open";
  private lastConnection: { state: string; reconnected: boolean; reconnectDelayMs: null } | null = null;
  private readonly listeners = new Map<HostEvent, Set<(payload: unknown) => void>>();
  private readonly openAfterMs: number;
  private ids = 0;

  constructor(
    readonly server: FakeServer,
    options: LoadOptions,
  ) {
    this.pluginId = options.pluginId;
    this.openAfterMs = options.openAfterMs ?? 200;
    this.socket = options.alreadyOpen === true ? "open" : "closed";
    if (this.socket === "open") this.lastConnection = { state: "connected", reconnected: false, reconnectDelayMs: null };
    server.attach(this);
  }

  /** `before("themeGet", 2, fn)`: fn runs right before the second theme read. */
  on(step: Step, n: number, fn: () => void | Promise<void>): this {
    this.before.set(`${step}#${n}`, fn);
    return this;
  }

  private async call<T>(step: Step, body: () => T): Promise<T> {
    await this.gate(step);
    this.counts[step] += 1;
    const hook = this.before.get(`${step}#${this.counts[step]}`);
    if (hook !== undefined) await hook();
    await Promise.resolve();
    return body();
  }

  kvGet(key: string): Promise<unknown> {
    return this.call("kvGet", () => structuredClone(this.server.kvOf(this.pluginId).get(key)));
  }

  kvSet(key: string, value: unknown): Promise<void> {
    return this.call("kvSet", () => {
      this.server.kvOf(this.pluginId).set(key, structuredClone(value));
    });
  }

  themeGet(): Promise<{ themeId: string; faviconColor: FaviconColor }> {
    return this.call("themeGet", () => ({ ...this.server.selection }));
  }

  themeSet(selection: { themeId: string; faviconColor: FaviconColor }): Promise<{ themeId: string }> {
    this.setterCalls.push(selection);
    return this.call("themeSet", () => {
      if (!this.server.known.has(selection.themeId)) throw new Error(`HTTP 400: Invalid theme id '${selection.themeId}'.`);
      this.server.selection = { themeId: selection.themeId, faviconColor: selection.faviconColor };
      this.server.commits.push({ themeId: selection.themeId, by: this.pluginId });
      this.server.configChanged();
      return { themeId: selection.themeId };
    });
  }

  subscribe(event: HostEvent, callback: (payload: unknown) => void): () => void {
    this.subscribes += 1;
    let set = this.listeners.get(event);
    if (set === undefined) this.listeners.set(event, (set = new Set()));
    const wrapped = (payload: unknown) => callback(payload);
    set.add(wrapped);
    if (this.socket === "closed") this.startConnecting();
    if (event === "realtime:connection" && this.lastConnection !== null) {
      // The SDK replays the last connection event to a new listener, in a microtask.
      const snapshot = this.lastConnection;
      queueMicrotask(() => {
        if (set.has(wrapped)) wrapped(snapshot);
      });
    }
    return () => {
      if (set.delete(wrapped)) this.unsubscribes += 1;
    };
  }

  /** Delivered only on an open socket, as BB sends the subscribe frame in onopen. */
  deliver(event: HostEvent, payload: unknown): void {
    if (this.socket !== "open") return;
    for (const listener of [...(this.listeners.get(event) ?? [])]) queueMicrotask(() => listener(payload));
  }

  private startConnecting(): void {
    this.socket = "connecting";
    this.emitConnection("connecting");
    if (this.openAfterMs === Number.POSITIVE_INFINITY) return;
    const open = () => {
      this.socket = "open";
      this.emitConnection("connected");
    };
    if (this.openAfterMs === 0) queueMicrotask(open);
    else this.server.clock.setTimeout(open, this.openAfterMs);
  }

  private emitConnection(state: string): void {
    this.lastConnection = { state, reconnected: false, reconnectDelayMs: null };
    for (const listener of [...(this.listeners.get("realtime:connection") ?? [])]) listener(this.lastConnection);
  }

  get socketOpen(): boolean {
    return this.socket === "open";
  }

  now = (): number => this.server.clock.now();
  setTimeout = (callback: () => void, ms: number): unknown => this.server.clock.setTimeout(callback, ms);
  clearTimeout = (handle: unknown): void => this.server.clock.clearTimeout(handle);
  randomId = (): string => `${this.pluginId}-attempt-${(this.ids += 1)}-${Math.random().toString(36).slice(2, 8)}`;
  log = {
    info: (message: string) => void this.logs.push({ level: "info", message }),
    warn: (message: string) => void this.logs.push({ level: "warn", message }),
  };
}

/** Disposal as BB does it on disable, removal or reload: a flag and its listeners. */
export function disposal() {
  const listeners = new Set<() => void>();
  const state = {
    disposed: false,
    onDispose(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose(): void {
      state.disposed = true;
      for (const listener of [...listeners]) listener();
    },
  };
  return state;
}
