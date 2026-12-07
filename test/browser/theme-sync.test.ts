// The theme-sync sampler against a stub page and CDP session. It checks the probe's own logic: the
// frame filter (only system "changed" frames on BB's socket), the positive control's mark, the
// alternating read order, the skip while reads are out, and the early end after `mark`. Not BB.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const BASE = "http://127.0.0.1:41000";
const THEME = "plugin:theme-fixture-dawn:dawn";
const PLUGIN = "theme-fixture-dawn";

type Frame = { t: number; changes: string[]; control?: true };
type Tick = { i: number; due: number; fired: number; order: string; list: { row?: { status: string } | null; error?: string }; theme: { activeThemeId?: string; listed?: boolean; error?: string }; status: { phase?: string } };
type Result = {
  pass: boolean;
  failures: Array<{ check: string }>;
  frames: Frame[];
  sockets: Array<{ url: string }>;
  subscribedSystem: number | null;
  control: { sentAt: number | null; frameAt: number | null; status: number | null };
  ticks: Tick[];
  skipped: Array<{ skipped: string; i: number }>;
  start: number;
  end: number;
};

/** Compiles the probe as the runner does (its last statement returned), with its fixed waits shortened 100 times. */
function loadProbe(): (browser: unknown, base: string, params: unknown) => Promise<string> {
  let source = readFileSync(join(__dirname, "theme-sync.js"), "utf8");
  for (const [name, ms] of [["CONTROL_MS", 5000], ["SOCKET_MS", 15000], ["NAMED_MS", 30000]] as const) {
    const line = `const ${name} = ${ms};`;
    if (!source.includes(line)) throw new Error(`the probe's ${name} changed; update this test`);
    source = source.replace(line, `const ${name} = ${ms / 100};`);
  }
  const at = source.lastIndexOf("\nJSON.stringify(");
  const body = `${source.slice(0, at)}\nreturn JSON.stringify(${source.slice(at + "\nJSON.stringify(".length)}`;
  return new Function("browser", "BASE", "PARAMS", `return (async () => {${body}\n})();`) as never;
}

interface Stage {
  /** The supplier's status per call of the plugin list (default running). */
  list?: () => string | null;
  /** Milliseconds each plugin list read takes. */
  listMs?: () => number;
  /** Whether BB's page subscribes to system changes when its socket opens. */
  subscribes?: boolean;
  /** Whether the control's PUT is answered with a config-changed frame. */
  answersControl?: boolean;
}

const globals = globalThis as unknown as Record<string, unknown>;
afterEach(() => {
  delete globals.window;
  delete globals.location;
});

/** A page whose fetches answer as `stage` says, with a CDP session that reports BB's socket and its frames. */
function stubBrowser(stage: Stage = {}) {
  const handlers = new Map<string, Array<(event: unknown) => void>>();
  const emit = (name: string, event: unknown) => (handlers.get(name) ?? []).forEach((handler) => handler(event));
  const frame = (requestId: string, payload: unknown) => emit("Network.webSocketFrameReceived", { requestId, response: { payloadData: typeof payload === "string" ? payload : JSON.stringify(payload) } });
  let networkOn = false;
  const window: Record<string, unknown> = {};
  globals.window = window;
  globals.location = { origin: "about:" };
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  globals.fetch = async (url: string, init?: { method?: string }) => {
    if (url === "/api/v1/plugins") {
      await new Promise((resolve) => setTimeout(resolve, stage.listMs?.() ?? 0));
      const status = stage.list === undefined ? "running" : stage.list();
      return json({ plugins: [{ id: "genui-next", status: "running" }, ...(status === null ? [] : [{ id: PLUGIN, status, version: "1.0.0" }])] });
    }
    if (url === "/api/v1/settings/themes") return json({ active: { themeId: THEME, faviconColor: "#123456" }, plugins: [{ id: THEME }] });
    if (url === "/api/v1/settings/appearance" && init?.method === "PUT") {
      if (stage.answersControl !== false) setTimeout(() => frame("bb", { type: "changed", entity: "system", changes: ["config-changed"] }), 5);
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (url === "/api/v1/plugins/genui-next/rpc/theme.status") return json({ ok: true, result: { phase: "applied", identity: `${PLUGIN}:${THEME}`, memory: { observedThemeId: THEME, hold: null, lastRun: null } } });
    throw new Error(`unexpected fetch ${url}`);
  };
  const page = {
    evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg),
    goto: async (url: string) => {
      globals.location = { origin: new URL(url).origin };
      if (!networkOn) return;
      // BB's socket, another socket on the origin, and noise on each.
      emit("Network.webSocketCreated", { requestId: "bb", url: "ws://127.0.0.1:41000/ws" });
      emit("Network.webSocketCreated", { requestId: "term", url: "ws://127.0.0.1:41000/ws/terminals/t1" });
      if (stage.subscribes !== false) emit("Network.webSocketFrameSent", { requestId: "bb", response: { payloadData: JSON.stringify({ type: "subscribe", targets: [{ kind: "thread-list" }, { kind: "system" }] }) } });
      frame("bb", { type: "changed", entity: "system", changes: ["ui-preferences-changed"] });
      frame("bb", { type: "changed", entity: "thread", id: "thr_1", changes: ["updated"] });
      frame("term", { type: "changed", entity: "system", changes: ["plugins-changed"] });
      frame("bb", "not json");
      frame("bb", { type: "pong" });
    },
    createCDPSession: async () => ({
      on: (name: string, handler: (event: unknown) => void) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
      send: async (method: string) => {
        if (method === "Network.enable") networkOn = true;
      },
      detach: async () => {},
    }),
  };
  return { browser: { getPage: async () => page }, frame, window };
}

const sample = { phase: "sample", durationMs: 400, intervalMs: 40, settleMs: 100, themeId: THEME, pluginId: PLUGIN };

describe("the theme-sync sampler", () => {
  it("keeps only system changed frames from BB's socket, marks the control's, and sees BB's subscription", async () => {
    const stub = stubBrowser();
    const result = JSON.parse(await loadProbe()(stub.browser, BASE, sample)) as Result;
    expect(result.pass).toBe(true);
    expect(result.sockets.map((s) => s.url)).toEqual(["ws://127.0.0.1:41000/ws", "ws://127.0.0.1:41000/ws/terminals/t1"]);
    expect(result.frames.map((f) => [f.changes, f.control ?? false])).toEqual([[["ui-preferences-changed"], false], [["config-changed"], true]]);
    expect(result.control.status).toBe(200);
    expect(result.control.frameAt).toBe(result.frames[1].t);
    expect(result.control.frameAt! - result.control.sentAt!).toBeLessThan(50);
    expect(result.subscribedSystem).not.toBeNull();
    expect(result.start).toBeGreaterThanOrEqual(result.control.frameAt!);
  });

  it("reads on a fixed grid in alternating order, each read timed; runs to durationMs without a mark", async () => {
    const stub = stubBrowser();
    const result = JSON.parse(await loadProbe()(stub.browser, BASE, sample)) as Result;
    expect(result.ticks.length).toBeGreaterThanOrEqual(8);
    expect(result.end - result.start).toBeGreaterThanOrEqual(400);
    result.ticks.forEach((tick) => {
      expect(tick.order).toBe(tick.i % 2 === 0 ? "list-first" : "theme-first");
      expect(tick.due).toBe(result.start + tick.i * 40);
      expect(tick.list.row?.status).toBe("running");
      expect(tick.theme.activeThemeId).toBe(THEME);
      expect(tick.status.phase).toBe("applied");
    });
    const [even, odd] = result.ticks as unknown as Array<Record<string, { start: number }>>;
    expect(even.list.start).toBeLessThanOrEqual(even.theme.start);
    expect(odd.theme.start).toBeLessThanOrEqual(odd.list.start);
    expect(result.skipped).toEqual([]);
  });

  it("skips a tick while the previous tick's reads are out, and records the supplier absent as a null row", async () => {
    let calls = 0;
    const stub = stubBrowser({ listMs: () => (calls === 3 ? 130 : 0), list: () => (++calls === 3 ? null : "running") });
    const result = JSON.parse(await loadProbe()(stub.browser, BASE, sample)) as Result;
    expect(result.skipped.length).toBeGreaterThanOrEqual(2);
    expect(result.skipped.every((s) => s.skipped === "reads out")).toBe(true);
    expect(result.ticks.some((tick) => tick.list.row === null)).toBe(true);
    const done = new Set(result.ticks.map((tick) => tick.i));
    expect(result.skipped.every((s) => !done.has(s.i))).toBe(true);
  });

  it("ends early once mark is seen and settleMs has passed stable, not before", async () => {
    const stub = stubBrowser();
    const running = loadProbe()(stub.browser, BASE, { ...sample, durationMs: 5000 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const marked = JSON.parse(await loadProbe()(stub.browser, BASE, { phase: "mark" })) as { at: number };
    const result = JSON.parse(await running) as Result;
    expect(result.end - marked.at).toBeGreaterThanOrEqual(100);
    expect(result.end - result.start).toBeLessThan(2000);
  });

  it("ready answers once the sample with its token has started the grid, at the grid's start; another token is not ready", async () => {
    const stub = stubBrowser();
    stub.window.__gnxSampleReady = { token: "S1-old", at: 1 };
    const running = loadProbe()(stub.browser, BASE, { ...sample, token: "S2-new" });
    const stale = JSON.parse(await loadProbe()(stub.browser, BASE, { phase: "ready", token: "S2-new", timeoutMs: 1 })) as { pass: boolean; at: number | null };
    expect(stale).toMatchObject({ pass: false, at: null });
    const ready = JSON.parse(await loadProbe()(stub.browser, BASE, { phase: "ready", token: "S2-new", timeoutMs: 2000 })) as { pass: boolean; at: number };
    const result = JSON.parse(await running) as Result;
    expect(ready.pass).toBe(true);
    expect(ready.at).toBe(result.start);
    expect(result.ticks[0].due).toBe(result.start);
  });

  it("reports the control unseen when no config-changed frame comes back", async () => {
    const stub = stubBrowser({ answersControl: false, subscribes: false });
    const result = JSON.parse(await loadProbe()(stub.browser, BASE, { ...sample, durationMs: 80 })) as Result;
    expect(result.control.sentAt).not.toBeNull();
    expect(result.control.frameAt).toBeNull();
    expect(result.subscribedSystem).toBeNull();
  });
});
