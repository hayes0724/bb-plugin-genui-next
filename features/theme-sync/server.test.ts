// Theme sync through the whole plugin on the SDK's fake host: the service as
// BB runs it, `theme status` in each phase over RPC and the CLI (the two
// entry points agree), inherit, retry and reapply, a preset's generative UI
// settings reaching the preset layer, and the engine's two static rules.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { experimental_BbHttpError } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../../server";
import { presetJsonSchema, settingsInventory } from "../contract/contract";
import { presetAssets, presetSections, settingsGroups } from "../settings";
import type { ThemeInheritReply, ThemeRunReply, ThemeStatus } from "./model";
import type { ThemePreview } from "./preview";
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
async function load(bb: FakeBb, hooks: { beforeThemeGet?: () => Promise<void> } = {}): Promise<Host> {
  const { host: sync } = bb;
  const host = createFakePluginHost({
    pluginId: "genui-next",
    sdk: {
      theme: {
        get: async ({ signal }: { signal: AbortSignal }) => {
          await hooks.beforeThemeGet?.();
          return sync.themeGet(signal);
        },
        catalog: ({ signal }: { signal: AbortSignal }) => sync.themeCatalog(signal),
        resolve: ({ themeId }: { themeId: string }) => bb.resolveTheme(themeId),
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
    expect([...new Set(channels)].sort()).toEqual(["appearance:changed", "background:changed", "chat:changed", "fonts:changed"]);
  });
});

describe("a feature's own commit and theme sync's catch-up", () => {
  /** A same-version reload: one run that fetches A again and commits nothing, then the catch-up as it ends (signalIfBehind). */
  async function noOpRun(bb: FakeBb, host: Host): Promise<void> {
    const fetched = bb.counts.preset;
    bb.setPlugin("acme", { updatedAt: "2026-12-02T00:00:00.000Z" });
    bb.emit("system:changed");
    await until(async () => bb.counts.preset > fetched && (await status(host)).phase === "applied", "the no-op run");
  }
  const channelsFor = (host: Host, seq: number) =>
    [...new Set(host.harness.inspection.realtimeSignals.filter((signal) => (signal.payload as { seq?: number } | null)?.seq === seq).map((signal) => signal.channel))].sort();

  it("a generative UI write reaches the appearance channel only: the catch-up when a run ends does not send it to background, chat or fonts", async () => {
    const bb = world();
    bb.select("plugin:acme:a", { silent: true });
    const host = await load(bb);
    await until(async () => (await status(host)).phase === "applied", "A applied");
    const bind = await host.harness.behavior.runCli(["genui", "component", "bind", "core/table@1", "core.table-stacked", "--json"]);
    expect(bind.exitCode).toBe(0);
    const seq = (await status(host)).seq;
    expect(channelsFor(host, seq)).toEqual(["appearance:changed"]);
    await noOpRun(bb, host);
    expect((await status(host)).seq).toBe(seq);
    expect(channelsFor(host, seq)).toEqual(["appearance:changed"]);
  });

  it.each([
    ["background", ["background", "set", "glass", "0.2"], "background:changed"],
    ["chat", ["chat", "set", "toolChips", "plain"], "chat:changed"],
    ["fonts", ["fonts", "disable"], "fonts:changed"],
  ])("a %s write reaches its own channel and appearance only, through the same catch-up", async (_feature, argv, channel) => {
    const bb = world();
    bb.select("plugin:acme:a", { silent: true });
    const host = await load(bb);
    await until(async () => (await status(host)).phase === "applied", "A applied");
    expect((await host.harness.behavior.runCli(argv)).exitCode).toBe(0);
    const seq = (await status(host)).seq;
    await noOpRun(bb, host);
    expect((await status(host)).seq).toBe(seq);
    expect(channelsFor(host, seq)).toEqual(["appearance:changed", channel].sort());
  });
});

describe("Reset to theme against what the person reviewed", () => {
  type Reviewed = { epoch: string; revision: number; identity: string; activationRev: number };
  const reviewed = (s: ThemeStatus): Reviewed => ({ epoch: s.epoch, revision: s.revision, identity: s.identity!, activationRev: s.activationRev });
  const reapply = (host: Host, expected: Reviewed) => rpc<ThemeRunReply>(host, "reapply", { expected });
  const applied = async (host: Host, identity: string) => {
    const s = await status(host);
    return s.identity === identity && s.phase === "applied";
  };
  const set = (host: Host, key: string, value: string) => host.harness.behavior.runCli(["background", "set", key, value]);

  async function onA(bb = world()) {
    bb.answers.set("c", okAnswer("c", { background: { glass: 0.6 } }));
    bb.select("plugin:acme:a", { silent: true });
    const host = await load(bb);
    await until(async () => (await status(host)).phase === "applied", "A applied");
    return { bb, host };
  }

  it("status names the revision whose activation last retired the edits", async () => {
    const { host } = await onA();
    const before = await status(host);
    expect(before.activationRev).toBeGreaterThan(0);
    await set(host, "glass", "0.2");
    expect((await status(host)).activationRev).toBe(before.activationRev);
    await rpc<ThemeRunReply>(host, "reapply");
    expect((await status(host)).activationRev).toBeGreaterThan(before.activationRev);
  });

  it("nothing changed since the review: it resets, and the reply is published", async () => {
    const { host } = await onA();
    await set(host, "glass", "0.2");
    const answer = await reapply(host, reviewed(await status(host)));
    expect(answer).toMatchObject({ outcome: "published", status: { leaves: { "background.glass": { value: 0.4, source: "preset" } } } });
    expect(answer.conflict).toBeUndefined();
  });

  it("A→B with the same edits: refused as an activation conflict, and B's edits stay", async () => {
    const { bb, host } = await onA();
    await set(host, "glass", "0.2");
    const onReview = reviewed(await status(host));
    bb.select("plugin:other:c");
    await until(async () => await applied(host, "other:plugin:other:c"), "C applied");
    await set(host, "glass", "0.2");
    const before = await status(host);
    const answer = await reapply(host, onReview);
    expect(answer).toMatchObject({ outcome: "conflict", conflict: { reason: "activation" } });
    expect(answer.status.revision).toBe(before.revision);
    expect(answer.status.leaves["background.glass"]).toMatchObject({ value: 0.2, source: "edit" });
  });

  it("A→B with no edits on either: refused as an activation conflict; nothing commits", async () => {
    const { bb, host } = await onA();
    const onReview = reviewed(await status(host));
    bb.select("plugin:other:c");
    await until(async () => await applied(host, "other:plugin:other:c"), "C applied");
    const before = await status(host);
    const answer = await reapply(host, onReview);
    expect(answer).toMatchObject({ outcome: "conflict", conflict: { reason: "activation" } });
    expect(answer.status.revision).toBe(before.revision);
    expect(bb.presetCalls.filter((id) => id === "c")).toHaveLength(1);
  });

  it("A→B→A: the palette matches again but its activation does not, so it is refused", async () => {
    const { bb, host } = await onA();
    const onReview = reviewed(await status(host));
    bb.select("plugin:other:c");
    await until(async () => await applied(host, "other:plugin:other:c"), "C applied");
    bb.select("plugin:acme:a");
    await until(async () => await applied(host, "acme:plugin:acme:a"), "A again");
    expect(await reapply(host, onReview)).toMatchObject({ outcome: "conflict", conflict: { reason: "activation" } });
  });

  it("an edit between the dialog opening and confirm: refused as a leaf conflict naming it; nothing resets", async () => {
    const { host } = await onA();
    await set(host, "glass", "0.2");
    const onReview = reviewed(await status(host));
    await set(host, "opacity", "0.5");
    const answer = await reapply(host, onReview);
    expect(answer).toMatchObject({ outcome: "conflict", conflict: { reason: "leaf", conflicts: [{ path: "background.opacity", current: 0.5 }] } });
    expect(answer.status.leaves["background.glass"]).toMatchObject({ value: 0.2, source: "edit" });
  });

  it("another Reset to theme between opening and confirm: refused as an activation conflict", async () => {
    const { host } = await onA();
    await set(host, "glass", "0.2");
    const onReview = reviewed(await status(host));
    await rpc<ThemeRunReply>(host, "reapply");
    expect(await reapply(host, onReview)).toMatchObject({ outcome: "conflict", conflict: { reason: "activation" } });
  });

  it("the theme's preset refreshed between opening and confirm: refused as an activation conflict", async () => {
    const { bb, host } = await onA();
    const onReview = reviewed(await status(host));
    bb.answers.set("a", okAnswer("a", { background: { glass: 0.45 } }));
    bb.setPlugin("acme", { version: "1.0.1" });
    bb.emit("system:changed");
    await until(async () => (await status(host)).leaves["background.glass"]?.value === 0.45, "A refreshed");
    expect(await reapply(host, onReview)).toMatchObject({ outcome: "conflict", conflict: { reason: "activation" } });
  });

  it("another epoch: refused as an epoch conflict", async () => {
    const { host } = await onA();
    expect(await reapply(host, { ...reviewed(await status(host)), epoch: "elsewhere" })).toMatchObject({ outcome: "conflict", conflict: { reason: "epoch" } });
  });

  it("an edit that lands after the check but before the run claims survives the reset", async () => {
    const bb = world();
    bb.select("plugin:acme:a", { silent: true });
    let during: (() => Promise<void>) | null = null;
    const host = await load(bb, { beforeThemeGet: async () => { const once = during; during = null; await once?.(); } });
    await until(async () => (await status(host)).phase === "applied", "A applied");
    await set(host, "glass", "0.2");
    const onReview = reviewed(await status(host));
    during = async () => {
      await set(host, "opacity", "0.5");
    };
    const answer = await reapply(host, onReview);
    expect(answer.outcome).toBe("published");
    expect(answer.status.leaves["background.glass"]).toMatchObject({ value: 0.4, source: "preset" });
    expect(answer.status.leaves["background.opacity"]).toMatchObject({ value: 0.5, source: "edit" });
  });
});

describe("what woke the last run, in theme status", () => {
  it("RPC status and the CLI's JSON carry memory.lastRun; the CLI's text names it", async () => {
    const bb = world();
    bb.select("plugin:acme:a", { silent: true });
    const host = await load(bb);
    await until(async () => (await status(host)).phase === "applied", "A applied");
    expect((await status(host)).memory.lastRun).toEqual({ cause: "startup", followUp: false, identity: "acme:plugin:acme:a", at: expect.any(Number) });

    bb.answers.set("c", okAnswer("c", { background: { glass: 0.6 } }));
    bb.select("plugin:other:c");
    await until(async () => (await status(host)).memory.lastRun?.identity === "other:plugin:other:c", "C's run");
    const shown = await status(host);
    expect(shown.memory.lastRun).toMatchObject({ cause: "event:system:config-changed", followUp: false });
    expect((await cli<ThemeStatus>(host, "status")).json.memory.lastRun).toEqual(shown.memory.lastRun);
    const text = (await host.harness.behavior.runCli(["theme", "status"])).stdout;
    expect(text).toContain(`Last run: event:system:config-changed for other:plugin:other:c at ${new Date(shown.memory.lastRun!.at).toISOString()}`);

    await rpc<ThemeRunReply>(host, "reapply");
    expect((await host.harness.behavior.runCli(["theme", "status"])).stdout).toContain("Last run: request:reapply for other:plugin:other:c");

    // A second Reset to theme while one runs joins its follow-up.
    const held = bb.hold();
    const first = rpc<ThemeRunReply>(host, "reapply");
    await until(() => bb.presetCalls.filter((id) => id === "c").length >= 3, "the first reset fetching");
    const joined = rpc<ThemeRunReply>(host, "reapply");
    await new Promise((resolve) => setTimeout(resolve, 50));
    bb.gate = null;
    held.release();
    await Promise.all([first, joined]);
    expect((await host.harness.behavior.runCli(["theme", "status"])).stdout).toContain("Last run: request:reapply (follow-up) for other:plugin:other:c");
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

describe("theme status --filter, theme schema and theme preview", () => {
  const MISSING_MEDIA = "0".repeat(24);

  it("--filter overrides keeps only your edits and personal choices; problems only issues, fallbacks and assets not in use; RPC and CLI agree", async () => {
    const bb = world();
    bb.select("plugin:acme:a", { silent: true });
    const host = await load(bb);
    await until(async () => (await status(host)).phase === "applied", "A applied");
    await host.harness.behavior.runCli(["background", "set", "glass", "0.2"]);
    // A personal choice of a library entry, then the entry removed: base, resolving to its fallback.
    const db = host.bb.storage.database();
    db.prepare(
      `INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at, content_hash)
       VALUES (?, 'gone', 'image', 'image/png', 1, x'00', 'upload', NULL, 1, 'sha256:gone')`,
    ).run(MISSING_MEDIA);
    expect((await host.harness.behavior.runCli(["background", "use", MISSING_MEDIA])).exitCode).toBe(0);
    expect((await host.harness.behavior.runCli(["background", "remove", MISSING_MEDIA])).exitCode).toBe(0);

    // A personal choice: a base leaf that resolves as itself.
    expect((await host.harness.behavior.runCli(["genui", "component", "disable", "core/card@1"])).exitCode).toBe(0);

    const overrides = await rpc<ThemeStatus>(host, "status", { filter: "overrides" });
    expect(Object.keys(overrides.leaves).sort()).toEqual(["background.glass", "genui.components.core/card@1"]);
    expect(overrides.leaves["background.glass"]).toMatchObject({ value: 0.2, source: "edit", preset: 0.4 });
    expect(overrides.leaves["genui.components.core/card@1"]).toMatchObject({ value: false, source: "base", base: false });
    expect(overrides).toMatchObject({ phase: "applied", identity: "acme:plugin:acme:a" });
    expect((await cli<ThemeStatus>(host, "status", "--filter", "overrides")).json).toEqual({ ...overrides, memory: expect.any(Object) });

    const problems = await rpc<ThemeStatus>(host, "status", { filter: "problems" });
    expect(Object.keys(problems.leaves)).toEqual(["background.media"]);
    expect(problems.leaves["background.media"]).toMatchObject({ source: "fallback", requested: MISSING_MEDIA, issue: "The referenced asset does not exist." });
    expect(problems.assets).toEqual({});
    expect((await cli<ThemeStatus>(host, "status", "--filter", "problems")).json).toEqual({ ...problems, memory: expect.any(Object) });

    const text = await host.harness.behavior.runCli(["theme", "status", "--filter", "overrides"]);
    expect(text.stdout).toContain("background.glass = 0.2 (edit)");
    expect((await host.harness.behavior.runCli(["theme", "status", "--filter", "everything"])).exitCode).toBe(2);
  });

  it("--filter on a theme with nothing to show says so in words", async () => {
    const host = await load(world());
    await until(async () => (await status(host)).identity === "plain:default", "the startup run");
    expect((await host.harness.behavior.runCli(["theme", "status", "--filter", "overrides"])).stdout).toContain("No overrides");
    expect((await host.harness.behavior.runCli(["theme", "status", "--filter", "problems"])).stdout).toContain("No problems in the settings.");
  });

  it("theme schema: the registry's inventory and the author's JSON Schema, as the vendored contract is generated; the text lists each setting", async () => {
    const host = await load(world());
    const json = await cli<Record<string, unknown>>(host, "schema");
    expect(json.exitCode).toBe(0);
    expect(json.json).toEqual({
      version: 2,
      settings: settingsInventory(settingsGroups, presetAssets, presetSections),
      presetSchema: presetJsonSchema(settingsGroups, presetAssets, presetSections),
    });
    const text = (await host.harness.behavior.runCli(["theme", "schema"])).stdout;
    expect(text).toContain("background.glass: 0 to 1 (default 0).");
    expect(text).toContain("chat.loader: ");
    expect(text).toContain("genui.libraries: Libraries, personal");
    expect(text).toContain("clip (background): Background clip");
  });

  it("theme preview: a preset palette, one that fails, and a plain one, each without choosing it or writing anything", async () => {
    const bb = world();
    const host = await load(bb);
    await until(async () => (await status(host)).identity === "plain:default", "the startup run");
    const before = await status(host);

    const a = await rpc<ThemePreview>(host, "preview", { themeId: "plugin:acme:a" });
    expect(a).toMatchObject({ outcome: "preset", identity: "acme:plugin:acme:a", kind: "plugin", retiresEdits: false, revision: before.revision });
    expect(a.changes).toEqual([{ path: "background.glass", now: { value: 0, source: "default" }, after: { value: 0.4, source: "preset" } }]);
    expect((await cli<ThemePreview>(host, "preview", "plugin:acme:a")).json).toEqual(a);

    expect(await rpc<ThemePreview>(host, "preview", { themeId: "plugin:acme:b" })).toMatchObject({
      outcome: "unavailable",
      reason: "invalid_preset",
      path: "preset.settings.background.glass",
      changes: [],
    });
    expect(await rpc<ThemePreview>(host, "preview", { themeId: "file:sepia" })).toMatchObject({ outcome: "plain", kind: "file", changes: [] });
    bb.setPlugin("other", { status: "starting" });
    expect(await rpc<ThemePreview>(host, "preview", { themeId: "plugin:other:c" })).toMatchObject({ outcome: "waiting_supplier", reason: "supplier_not_running" });

    const text = (await host.harness.behavior.runCli(["theme", "preview", "plugin:acme:a"])).stdout;
    expect(text).toContain("background.glass: 0 (default) -> 0.4 (preset)");
    expect(text).toContain("Nothing was changed.");
    // Nothing chosen, nothing written.
    expect(bb.themeId).toBe("default");
    expect(bb.counts.set).toBe(0);
    expect((await status(host)).revision).toBe(before.revision);
  });

  it("theme preview of the current theme keeps your edits; of another theme it retires them", async () => {
    const bb = world();
    bb.answers.set("c", okAnswer("c", { background: { glass: 0.9 } }));
    bb.select("plugin:acme:a", { silent: true });
    const host = await load(bb);
    await until(async () => (await status(host)).phase === "applied", "A applied");
    await host.harness.behavior.runCli(["background", "set", "glass", "0.2"]);
    expect(await rpc<ThemePreview>(host, "preview", { themeId: "plugin:acme:a" })).toMatchObject({ outcome: "preset", retiresEdits: false, changes: [] });
    expect(await rpc<ThemePreview>(host, "preview", { themeId: "plugin:other:c" })).toMatchObject({
      outcome: "preset",
      retiresEdits: true,
      changes: [{ path: "background.glass", now: { value: 0.2, source: "edit" }, after: { value: 0.9, source: "preset" } }],
    });
  });
});

describe("theme preview of a palette BB does not have", () => {
  const unknown = async (host: Host, themeId: string) => {
    await expect(rpc(host, "preview", { themeId })).rejects.toThrow(`BB has no palette "${themeId}". Run \`bb theme list\` for the ids.`);
    const refused = await host.harness.behavior.runCli(["theme", "preview", themeId, "--json"]);
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.stdout)).toEqual({ ok: false, error: { code: "unknown_theme", message: `BB has no palette "${themeId}".`, hint: "Run `bb theme list` for the ids." } });
  };

  it("refuses a plugin palette not in BB's catalog, a custom one not in its list and an id BB's lookup refuses, over RPC and the CLI", async () => {
    const bb = world();
    const host = await load(bb);
    await until(async () => (await status(host)).identity === "plain:default", "the startup run");
    await unknown(host, "plugin:nosuch:a"); // no such plugin
    await unknown(host, "plugin:acme:zzz"); // acme runs, and lists no such palette
    await unknown(host, "file:nosuch");
    await unknown(host, "nonsense");
    // The issue names the stable code, as the CLI's error.code does.
    await expect(rpc(host, "preview", { themeId: "nonsense" })).rejects.toMatchObject({ code: "not_found", issues: [{ message: "unknown_theme", path: ["themeId"] }] });
    const text = await host.harness.behavior.runCli(["theme", "preview", "nonsense"]);
    expect(text.exitCode).toBe(1);
    expect(text.stderr).toContain("BB has no palette");
    expect(bb.counts.preset).toBe(0);
  });

  it("answers for a built-in palette BB's lookup knows, and for a palette of a plugin that is installed but not running", async () => {
    const bb = world();
    const host = await load(bb);
    await until(async () => (await status(host)).identity === "plain:default", "the startup run");
    expect(await rpc<ThemePreview>(host, "preview", { themeId: "nord" })).toMatchObject({ outcome: "plain", kind: "builtin" });
    // BB lists a plugin's palettes only while it runs.
    bb.setPlugin("other", { status: "stopped" });
    bb.catalog = { ...bb.catalog, plugins: bb.catalog.plugins.filter((entry) => entry.pluginId !== "other") };
    expect(await rpc<ThemePreview>(host, "preview", { themeId: "plugin:other:c" })).toMatchObject({ outcome: "waiting_supplier", reason: "supplier_not_running" });
  });

  it("a failed read of BB's catalog is refused as unavailable, with the read's own message", async () => {
    const bb = world();
    const host = await load(bb);
    await until(async () => (await status(host)).identity === "plain:default", "the startup run");
    const catalog = bb.host.themeCatalog;
    bb.host.themeCatalog = async () => {
      throw new Error("catalog down");
    };
    const down = await host.harness.behavior.runCli(["theme", "preview", "nord", "--json"]);
    expect(down.exitCode).toBe(1);
    expect(JSON.parse(down.stdout)).toMatchObject({ ok: false, error: { code: "unavailable", message: expect.stringContaining("catalog down") } });
    bb.host.themeCatalog = catalog;
    expect((await host.harness.behavior.runCli(["theme", "preview", "nord", "--json"])).exitCode).toBe(0);
  });

  it("a lookup BB fails (HTTP 500) is refused as unavailable, not as an unknown palette", async () => {
    const bb = world();
    const host = await load(bb);
    await until(async () => (await status(host)).identity === "plain:default", "the startup run");
    bb.resolveTheme = async () => {
      throw new experimental_BbHttpError({ status: 500, code: "internal", message: "lookup down", body: null });
    };
    const down = await host.harness.behavior.runCli(["theme", "preview", "nord", "--json"]);
    expect(down.exitCode).toBe(1);
    expect(JSON.parse(down.stdout)).toMatchObject({ ok: false, error: { code: "unavailable", message: expect.stringContaining("lookup down"), hint: "Try again in a moment." } });
    await expect(rpc(host, "preview", { themeId: "nord" })).rejects.not.toMatchObject({ code: "not_found" });
  });
});

describe("theme retry PATH, over RPC and the CLI", () => {
  it("a path naming none of the theme's assets is refused with a hint; under a failed theme, a path is refused and plain retry runs it", async () => {
    const bb = world();
    bb.select("plugin:acme:a", { silent: true });
    const host = await load(bb);
    await until(async () => (await status(host)).phase === "applied", "A applied");
    await expect(rpc(host, "retry", { path: "background.media" })).rejects.toThrow(/names none of the current theme's assets \(it has none\)/);
    // One code for both entry points: the CLI's error.code is the RPC refusal's issue, and both carry the hint.
    await expect(rpc(host, "retry", { path: "background.media" })).rejects.toMatchObject({
      code: "invalid",
      message: expect.stringContaining("--filter problems"),
      issues: [{ message: "invalid_path", path: ["path"] }],
    });
    const refused = await host.harness.behavior.runCli(["theme", "retry", "chat.loader", "--json"]);
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.stdout)).toMatchObject({ ok: false, error: { code: "invalid_path", hint: expect.stringContaining("--filter problems") } });

    bb.select("plugin:acme:b");
    await until(async () => (await status(host)).phase === "failed", "B failed");
    await expect(rpc(host, "retry", { path: "clip" })).rejects.toThrow(/could not be read \(invalid_preset\); run `theme retry` without a path/);
    expect(await rpc<ThemeRunReply>(host, "retry")).toMatchObject({ outcome: "failed", reason: "invalid_preset" });
  });
});

describe("the full appearance reset under a theme, and the kept-from label", () => {
  type Reset = { applied: boolean; changed: boolean; revision: { before: number; after: number }; note: string; clear: string[]; kept: string[] };
  const reset = async (host: Host, ...argv: string[]) => {
    const result = await host.harness.behavior.runCli(["reset", ...argv, "--json"]);
    return { exitCode: result.exitCode, json: JSON.parse(result.stdout) as Reset };
  };

  it("under an applied preset, reset --yes resolves the preset at once: no fetch, the activation moved, and an open Reset to theme review conflicts", async () => {
    const bb = world();
    bb.select("plugin:acme:a", { silent: true });
    const host = await load(bb);
    await until(async () => (await status(host)).phase === "applied", "A applied");
    await host.harness.behavior.runCli(["background", "set", "glass", "0.2"]);
    const onReview = await status(host);
    const fetches = bb.counts.preset;

    const done = await reset(host, "--yes");
    expect(done.exitCode).toBe(0);
    expect(done.json).toMatchObject({ applied: true, changed: true, clear: ["background.glass"] });
    expect(done.json.note).toContain("The theme's preset (plugin:acme:a) applies at once");
    const after = await status(host);
    expect(after.leaves["background.glass"]).toMatchObject({ value: 0.4, source: "preset" });
    expect(after).toMatchObject({ phase: "applied", identity: "acme:plugin:acme:a", revision: done.json.revision.after, activationRev: done.json.revision.after });
    expect(bb.counts.preset).toBe(fetches);

    const answer = await rpc<ThemeRunReply>(host, "reapply", {
      expected: { epoch: onReview.epoch, revision: onReview.revision, identity: onReview.identity, activationRev: onReview.activationRev },
    });
    expect(answer).toMatchObject({ outcome: "conflict", conflict: { reason: "activation" } });
  });

  // appearance.reset with a basis and no digest: the activation check is its only guard against a theme change since the preview.
  const resetPreview = (host: Host) => host.harness.behavior.callRpc("appearance.resetPreview", null) as Promise<{ epoch: string; revision: { before: number } }>;
  const resetAt = (host: Host, preview: { epoch: string; revision: { before: number } }) =>
    host.harness.behavior.callRpc("appearance.reset", { expected: { epoch: preview.epoch, revision: preview.revision.before } });

  it("appearance.reset without a digest: a Reset to theme or a theme switch after the preview is refused as an activation conflict", async () => {
    const bb = world();
    bb.answers.set("c", okAnswer("c", { background: { glass: 0.6 } }));
    bb.select("plugin:acme:a", { silent: true });
    const host = await load(bb);
    await until(async () => (await status(host)).phase === "applied", "A applied");
    await host.harness.behavior.runCli(["background", "set", "glass", "0.2"]);

    const beforeReapply = await resetPreview(host);
    await rpc<ThemeRunReply>(host, "reapply");
    const reapplied = await status(host);
    await expect(resetAt(host, beforeReapply)).rejects.toThrow(/changed since the preview \(activation\)/);
    expect((await status(host)).revision).toBe(reapplied.revision);

    await host.harness.behavior.runCli(["background", "set", "glass", "0.2"]);
    const beforeSwitch = await resetPreview(host);
    bb.select("plugin:other:c");
    await until(async () => (await status(host)).identity === "other:plugin:other:c" && (await status(host)).phase === "applied", "C applied");
    const switched = await status(host);
    await expect(resetAt(host, beforeSwitch)).rejects.toThrow(/changed since the preview \(activation\)/);
    expect((await status(host)).revision).toBe(switched.revision);
  });

  it("appearance.reset without a digest: the same theme's preset refreshed after the preview, its activation unchanged, is refused as an activation conflict", async () => {
    const bb = world();
    bb.select("plugin:acme:a", { silent: true });
    const host = await load(bb);
    await until(async () => (await status(host)).phase === "applied", "A applied");
    await host.harness.behavior.runCli(["background", "set", "glass", "0.2"]);
    const before = await status(host);
    const preview = await resetPreview(host);

    bb.answers.set("a", okAnswer("a", { background: { glass: 0.45 } }));
    bb.setPlugin("acme", { version: "1.0.1" });
    bb.emit("system:changed");
    await until(async () => (await status(host)).leaves["background.glass"]?.preset === 0.45, "A refreshed");
    const refreshed = await status(host);
    // A refresh publishes the preset and keeps the edits: activation_rev stays, so only the theme-since check sees it.
    expect(refreshed.activationRev).toBe(before.activationRev);
    expect(refreshed.leaves["background.glass"]).toMatchObject({ value: 0.2, source: "edit" });

    await expect(resetAt(host, preview)).rejects.toThrow(/changed since the preview \(activation\)/);
    expect((await status(host)).revision).toBe(refreshed.revision);
  });

  it("under a theme that failed, the reset says the settings go to factory defaults and points at theme retry", async () => {
    const bb = world();
    bb.select("plugin:acme:b", { silent: true });
    const host = await load(bb);
    await until(async () => (await status(host)).phase === "failed", "B failed");
    await host.harness.behavior.runCli(["background", "set", "glass", "0.2"]);
    const preview = await reset(host);
    expect(preview.json).toMatchObject({ applied: false, clear: ["background.glass"] });
    expect(preview.json.note).toContain("factory default");
    expect(preview.json.note).toContain("theme retry");
    // Under a failed activation the person's change is an edit, and the reset clears it to the default.
    const text = (await host.harness.behavior.runCli(["reset"])).stdout;
    expect(text).toContain("background.glass: 0.2 (edit) -> 0 (default)");
    expect(text).toContain("Nothing was changed.");
  });

  it("kept from A shows only while the folded entry stands: a reset keeps a folded choice and its label, a write of it ends the label", async () => {
    const CARD = "genui.components.core/card@1";
    const bb = world();
    bb.answers.set("a", okAnswer("a", { background: { glass: 0.4 }, genui: { components: { "core/card@1": false } } }));
    bb.select("plugin:acme:a", { silent: true });
    const host = await load(bb);
    await until(async () => (await status(host)).phase === "applied", "A applied");
    await host.harness.behavior.runCli(["background", "set", "glass", "0.2"]);
    bb.select("default");
    await until(async () => (await status(host)).identity === "plain:default", "the plain palette");

    const folded = await status(host);
    expect(folded.leaves[CARD]).toMatchObject({ value: false, source: "base", keptFrom: "acme:plugin:acme:a" });
    expect(folded.leaves["background.glass"]).toMatchObject({ value: 0.2, source: "base" });
    expect(folded.leaves["background.glass"]!.keptFrom).toBeUndefined();

    // The reset clears the look and keeps the choice: the label stays on the entry the fold wrote.
    const done = await reset(host, "--yes");
    expect(done.json).toMatchObject({ changed: true, clear: ["background.glass"], kept: [CARD] });
    const afterReset = await status(host);
    expect(afterReset.leaves["background.glass"]).toMatchObject({ value: 0, source: "default" });
    expect(afterReset.leaves[CARD]).toMatchObject({ value: false, source: "base", keptFrom: "acme:plugin:acme:a" });

    // A write of the folded path, even to the same source: the entry is yours now, not kept from A.
    expect((await host.harness.behavior.runCli(["genui", "component", "enable", "core/card@1"])).exitCode).toBe(0);
    const written = await status(host);
    expect(written.leaves[CARD]).toMatchObject({ value: true, source: "base" });
    expect(written.leaves[CARD]!.keptFrom).toBeUndefined();
    expect((await host.harness.behavior.runCli(["theme", "status"])).stdout).not.toContain("kept from");
  });
});
