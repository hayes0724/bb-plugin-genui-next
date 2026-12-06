// The composed theme server on BB's fake host: registration order, the hook
// bound to the real bb (KV, theme area, subscribe, onDispose) through
// lifecycle.install, and no hook for a theme without firstInstall.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import presetSchema from "../../contract/preset.schema.json" with { type: "json" };
import envelopeSchema from "../../contract/preset-envelope.schema.json" with { type: "json" };
import { RECEIPT_KEY } from "./install-hook";
import { themeServer } from "./theme-server";

const PKG = "theme-x";
const contract = { preset: presetSchema, envelope: envelopeSchema };
const manifest = (firstInstall: string | null) => ({
  name: `bb-plugin-${PKG}`,
  version: "1.2.3",
  bb: { themes: [{ id: "dawn", name: "Dawn" }, { id: "dusk", name: "Dusk" }] },
  genuiNext: { firstInstall },
});

const hosts: Array<ReturnType<typeof createFakePluginHost>> = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

function load(firstInstall: string | null) {
  const selection = { themeId: "nord", faviconColor: "teal" };
  const sets: unknown[] = [];
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const host = createFakePluginHost({
    pluginId: PKG,
    sdk: {
      theme: {
        get: async () => ({ ...selection, customCss: null, resolvedCodeTheme: { dark: "x", light: "y", files: {} } }),
        set: async (input: { themeId: string; faviconColor: string }) => {
          sets.push(input);
          selection.themeId = input.themeId;
          return { ...selection, customCss: null, resolvedCodeTheme: { dark: "x", light: "y", files: {} } };
        },
      },
      subscribe: ({ event, callback }: { event: string; callback: (payload: unknown) => void }) => {
        let set = listeners.get(event);
        if (set === undefined) listeners.set(event, (set = new Set()));
        set.add(callback);
        // An open socket: the SDK replays "connected" to a new connection listener.
        if (event === "realtime:connection") queueMicrotask(() => callback({ state: "connected", reconnected: false, reconnectDelayMs: null }));
        return () => set.delete(callback);
      },
      plugins: { list: async () => ({ plugins: [] }) },
    } as never,
  });
  hosts.push(host);
  themeServer({ manifest: manifest(firstInstall), presets: {}, contract })(host.bb);
  return { host, sets, listeners };
}

describe("themeServer", () => {
  it("registers preset.get and install.status, both discoverable", () => {
    const { host } = load("dawn");
    expect(host.harness.registrations.rpcMethods).toEqual(["preset.get", "install.status"]);
    expect(host.harness.registrations.experimental_publishedRpcMethods.map((entry) => entry.method)).toEqual(["preset.get", "install.status"]);
  });

  it("selects the first-install palette through the real bb on a fresh install, once", async () => {
    const { host, sets, listeners } = load("dawn");
    await host.harness.lifecycle.install();
    expect(sets).toEqual([{ themeId: `plugin:${PKG}:dawn`, faviconColor: "teal" }]);
    expect(await host.bb.storage.kv.get(RECEIPT_KEY)).toMatchObject({ outcome: "selected", attemptedVersion: "1.2.3", initialThemeId: "nord", eventsLive: true });
    for (const set of listeners.values()) expect(set.size, "every subscription disposed").toBe(0);
    await host.harness.lifecycle.install();
    expect(sets).toHaveLength(1);
  });

  it("selects with the engine absent; with no preset, install.status says colours only and offers no engine", async () => {
    const { host } = load("dawn");
    await host.harness.lifecycle.install();
    const status = (await host.harness.behavior.callRpc("install.status", {})) as { engine: unknown; selection: unknown; view: unknown };
    expect(status.engine).toEqual({ state: "absent" });
    expect(status.selection).toEqual({ themeId: `plugin:${PKG}:dawn`, kind: "target" });
    expect(status.view).toEqual({ state: "in-use", history: "selected-on-install", action: null, engine: { key: "colours-only", action: null, palette: "dawn", features: [] }, refetchAt: null });
  });

  it("registers no hook without genuiNext.firstInstall", async () => {
    const { host, sets } = load(null);
    await host.harness.lifecycle.install();
    expect(sets).toEqual([]);
    expect(await host.bb.storage.kv.get(RECEIPT_KEY)).toBeUndefined();
  });
});
