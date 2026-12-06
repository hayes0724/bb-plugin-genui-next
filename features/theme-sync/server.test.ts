// Theme sync through the whole plugin on the SDK's fake host: the service as
// BB runs it, `theme status` in each phase over RPC and the CLI (the two
// entry points agree), inherit, retry and reapply, a preset's generative UI
// settings reaching the preset layer, and the engine's two static rules.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../../server";
import type { ThemeInheritReply, ThemeRunReply, ThemeStatus } from "./model";
import { FakeBb, okAnswer } from "./harness";
import { THEME_SYNC_SERVICE } from "./server";

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];
const services: AbortController[] = [];
afterEach(async () => {
  services.splice(0).forEach((controller) => controller.abort());
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

/** Waits until `check` holds; the service runs on real timers here. */
async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The plugin on a fake host whose bb.sdk theme area, plugin list, callRpc and events are `bb`'s. */
async function load(bb: FakeBb): Promise<Host> {
  const { host: sync } = bb;
  const host = createFakePluginHost({
    pluginId: "genui-next",
    sdk: {
      theme: {
        get: ({ signal }: { signal: AbortSignal }) => sync.themeGet(signal),
        catalog: ({ signal }: { signal: AbortSignal }) => sync.themeCatalog(signal),
        set: () => {
          bb.counts.set += 1;
          throw new Error("the engine must never write the palette selection");
        },
      },
      plugins: {
        list: ({ signal }: { signal: AbortSignal }) => sync.pluginsList(signal),
        callRpc: ({ input, signal }: { input: { themeId: string }; signal: AbortSignal }) =>
          sync.callPreset({ pluginId: "", localId: input.themeId, signal }),
      },
      subscribe: ({ event, callback }: { event: never; callback: (payload: unknown) => void }) => sync.subscribe(event, callback),
    } as never,
  });
  hosts.push(host);
  await plugin(host.bb);
  const { controller } = host.harness.behavior.runService(THEME_SYNC_SERVICE);
  services.push(controller);
  return host;
}

const rpc = <T>(host: Host, method: string, input: unknown = null) => host.harness.behavior.callRpc(`theme.${method}`, input) as Promise<T>;
async function cli<T>(host: Host, ...argv: string[]): Promise<{ exitCode: number; json: T }> {
  const result = await host.harness.behavior.runCli(["theme", ...argv, "--json"]);
  return { exitCode: result.exitCode, json: JSON.parse(result.stdout) as T };
}
const status = (host: Host) => rpc<ThemeStatus>(host, "status");

function world() {
  const bb = new FakeBb();
  bb.answers.set("a", okAnswer("a", { background: { glass: 0.4 } }));
  bb.answers.set("b", okAnswer("b", { background: { glass: 7 } }));
  return bb;
}

describe("theme status in each phase, over RPC and the CLI", () => {
  it("plain, applied, failed, waiting_supplier and holding; the CLI answers the same", async () => {
    const bb = world();
    const host = await load(bb);
    await until(async () => (await status(host)).identity === "plain:default", "the startup run");
    expect(await status(host)).toMatchObject({ phase: "plain", identity: "plain:default", themeId: "default", kind: "builtin", supplier: null });

    bb.select("plugin:acme:a");
    await until(async () => (await status(host)).phase === "applied", "A applied");
    const applied = await status(host);
    expect(applied).toMatchObject({
      identity: "acme:plugin:acme:a",
      themeId: "plugin:acme:a",
      kind: "plugin",
      supplier: { pluginId: "acme", version: "1.0.0", status: "running" },
      digest: expect.stringMatching(/^sha256:/),
      leaves: { "background.glass": { value: 0.4, source: "preset", preset: 0.4 } },
    });
    expect((await cli<ThemeStatus>(host, "status")).json).toEqual({ ...applied, memory: expect.any(Object) });

    bb.select("plugin:acme:b");
    await until(async () => (await status(host)).phase === "failed", "B failed");
    expect(await status(host)).toMatchObject({ phase: "failed", identity: "acme:plugin:acme:b", reason: "invalid_preset", path: "preset.settings.background.glass" });

    bb.setPlugin("acme", { status: "starting" });
    bb.emit("system:changed");
    await until(async () => (await status(host)).phase === "waiting_supplier", "waiting");
    expect(await status(host)).toMatchObject({ reason: "supplier_not_running", supplier: { status: "starting" } });

    bb.setPlugin("acme", {});
    bb.select("plugin:acme:a");
    await until(async () => (await status(host)).phase === "applied", "A again");
    bb.setPlugin("acme", null);
    bb.select("default");
    await until(async () => (await status(host)).phase === "holding", "held");
    expect(await status(host)).toMatchObject({ identity: "acme:plugin:acme:a", reason: "supplier_away", memory: { hold: { supplierId: "acme" } } });
    expect(bb.counts.set).toBe(0);
  });

  it("BB restarts the service on the one registered object: one set of subscriptions, and status carries no failure from before", async () => {
    const bb = world();
    bb.answers.set("b", { error: "plugin_not_running" });
    bb.select("plugin:acme:b", { silent: true });
    const host = await load(bb);
    await until(async () => (await status(host)).phase === "waiting_retry", "B's retry");
    expect(await status(host)).toMatchObject({ reason: "supplier_unreachable" });
    services.pop()!.abort(new Error("restart"));
    await until(() => bb.listenerCount === 0, "the stop");
    bb.answers.set("b", okAnswer("b", { background: { glass: 0.7 } }));
    const gate = bb.hold();
    services.push(host.harness.behavior.runService(THEME_SYNC_SERVICE).controller);
    await until(async () => (await status(host)).phase === "running", "the startup run");
    const restarted = await status(host);
    expect(restarted.reason).toBeUndefined();
    expect(bb.listenerCount).toBe(3);
    gate.release();
    bb.gate = null;
    await until(async () => (await status(host)).phase === "applied", "B applied");
  });

  it("a reapply over RPC, then CLI status; a reapply over the CLI, then RPC status: the entry points agree", async () => {
    const bb = world();
    bb.select("plugin:acme:a", { silent: true });
    const host = await load(bb);
    await until(async () => (await status(host)).phase === "applied", "A applied");
    await host.harness.behavior.runCli(["background", "set", "glass", "0.2"]);
    const viaRpc = await rpc<ThemeRunReply>(host, "reapply");
    expect(viaRpc).toMatchObject({ outcome: "published", status: { leaves: { "background.glass": { value: 0.4, source: "preset" } } } });
    expect((await cli<ThemeStatus>(host, "status")).json).toEqual({ ...viaRpc.status, memory: expect.any(Object) });
    await host.harness.behavior.runCli(["background", "set", "glass", "0.2"]);
    const viaCli = await cli<ThemeRunReply>(host, "reapply");
    expect(viaCli.json.outcome).toBe("published");
    expect(await status(host)).toEqual({ ...viaCli.json.status, memory: expect.any(Object) });
  });

  it("retry with nothing to retry is unchanged; retry after a failure runs the theme again", async () => {
    const bb = world();
    bb.select("plugin:acme:b", { silent: true });
    const host = await load(bb);
    await until(async () => (await status(host)).phase === "failed", "B failed");
    expect(await rpc<ThemeRunReply>(host, "retry")).toMatchObject({ outcome: "failed", reason: "invalid_preset" });
    bb.answers.set("b", okAnswer("b", { background: { glass: 0.7 } }));
    expect(await rpc<ThemeRunReply>(host, "retry")).toMatchObject({ outcome: "published", status: { phase: "applied" } });
    expect(await rpc<ThemeRunReply>(host, "retry")).toMatchObject({ outcome: "unchanged", message: "Nothing to retry." });
  });

  it("inherit: under a theme it deletes the edit; under a plain palette the base leaf; a stale --expected conflicts", async () => {
    const bb = world();
    bb.select("plugin:acme:a", { silent: true });
    const host = await load(bb);
    await until(async () => (await status(host)).phase === "applied", "A applied");
    await host.harness.behavior.runCli(["background", "set", "glass", "0.2"]);
    const under = await rpc<ThemeInheritReply>(host, "inherit", { paths: ["background.glass"] });
    expect(under).toMatchObject({ changed: true, status: { leaves: { "background.glass": { value: 0.4, source: "preset" } } } });
    bb.select("default");
    await until(async () => (await status(host)).phase === "plain", "plain");
    const before = (await status(host)).revision;
    await host.harness.behavior.runCli(["background", "set", "opacity", "0.5"]);
    expect((await cli<ThemeInheritReply>(host, "inherit", "background.opacity", "--expected", String(before))).exitCode).toBe(1);
    const plain = await cli<ThemeInheritReply>(host, "inherit", "background.opacity");
    expect(plain.json).toMatchObject({ changed: true, status: { leaves: { "background.opacity": { value: 1, source: "default" } } } });
  });

  it("inherit: a signal that throws after the edit committed is logged, and the RPC answers with the committed change", async () => {
    const bb = world();
    bb.select("plugin:acme:a", { silent: true });
    const host = await load(bb);
    await until(async () => (await status(host)).phase === "applied", "A applied");
    await host.harness.behavior.runCli(["background", "set", "glass", "0.2"]);
    const publish = host.bb.realtime.publish.bind(host.bb.realtime);
    let failures = 1;
    host.bb.realtime.publish = ((channel: string, payload: unknown) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("realtime is down");
      }
      return publish(channel, payload as never);
    }) as typeof host.bb.realtime.publish;
    const warnings: string[] = [];
    const warn = host.bb.log.warn.bind(host.bb.log);
    host.bb.log.warn = ((message: string, ...rest: unknown[]) => {
      warnings.push(message);
      return warn(message, ...(rest as []));
    }) as typeof host.bb.log.warn;
    const reply = await rpc<ThemeInheritReply>(host, "inherit", { paths: ["background.glass"] });
    expect(reply).toMatchObject({ changed: true, status: { leaves: { "background.glass": { value: 0.4, source: "preset" } } } });
    expect(failures).toBe(0);
    expect(warnings.some((message) => message.includes("realtime is down"))).toBe(true);
    // The first channel's publish threw (signalAll still tried the others); the guard signalled the head again as the edit ended, so every channel has it.
    const seq = reply.status.seq;
    const channels = host.harness.inspection.realtimeSignals.filter((signal) => (signal.payload as { seq?: number } | null)?.seq === seq).map((signal) => signal.channel);
    expect([...new Set(channels)].sort()).toEqual(["appearance:changed", "background:changed", "chat:changed"]);
  });
});

describe("the contract and the palette selection", () => {
  it("a preset's generative UI settings reach the preset layer, not unsupported", async () => {
    const bb = world();
    bb.answers.set("a", okAnswer("a", { background: { glass: 0.4 }, genui: { style: { density: "compact" }, components: { "core/card@1": false } } }));
    bb.select("plugin:acme:a", { silent: true });
    const host = await load(bb);
    await until(async () => (await status(host)).phase === "applied", "A applied");
    const applied = await status(host);
    expect(applied.unsupported).toEqual([]);
    expect(applied.leaves).toMatchObject({
      "genui.style.density": { value: "compact", source: "preset" },
      "genui.components.core/card@1": { value: false, source: "preset" },
    });
  });

  const sources = () => {
    const dir = join(__dirname);
    return readdirSync(dir)
      .filter((name) => name.endsWith(".ts") && !name.includes(".test.") && name !== "harness.ts")
      .map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") }));
  };

  it("invariant 12: no theme-sync module builds a contract or calls a preset validator directly", () => {
    const forbidden = /\b(presetValidator|registryLookup|presetSections|settingsGroups|presetEnvelopeValidator)\b/;
    expect(sources().filter(({ text }) => forbidden.test(text)).map(({ name }) => name)).toEqual([]);
    expect(sources().some(({ text }) => /\bpresetContract\b/.test(text))).toBe(true);
  });

  it("invariant 1: no theme-sync module writes the palette selection", () => {
    expect(sources().filter(({ text }) => /theme\s*\.\s*set\s*\(/.test(text)).map(({ name }) => name)).toEqual([]);
  });

});
