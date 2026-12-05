// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import plugin from "./server";
import type { Snapshot } from "./features/background/model";
import { SLIDER_DEBOUNCE_MS } from "./features/background/editor";
import { mp4 } from "./features/background/test-helpers";
import { INTEGRATION_TIMEOUT_MS, useIntegrationTimeouts } from "./features/test-timeouts";

useIntegrationTimeouts();

describe("plugin shell", () => {
  it("runs with the integration time limit, set before its tests are declared", (context) => {
    expect(context.task.timeout).toBe(INTEGRATION_TIMEOUT_MS);
  });

  it("loads the server entry and registers the genui-next CLI", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "genui-next" });
    await plugin(bb);
    expect(harness.registrations.cli?.name).toBe("genui-next");
    const help = await harness.behavior.runCli(["--help"]);
    expect(help.exitCode).toBe(0);
    await harness.lifecycle.dispose();
  });

  it("loads the app entry", async () => {
    const app = await loadPluginApp(() => import("./app"));
    expect(app).toBeDefined();
  });
});

// The production server entry and the production app slots on one fake BB:
// slot RPC goes to the server's registered methods, and the realtime signals
// the server publishes are relayed to the slots as BB would deliver them.
type Host = ReturnType<typeof createFakePluginHost>;
type Slot = ReturnType<typeof renderSlot>;

/** One fake BB host running genui-next, with any number of rendered slots. */
async function fakeBb() {
  let host: Host = createFakePluginHost({ pluginId: "genui-next" });
  await plugin(host.bb);
  const app = await loadPluginApp(() => import("./app"));
  const slots: Slot[] = [];
  let relayed = 0;
  const delivered: string[] = [];

  // Every method name the slots call goes to whichever host is current.
  const rpc = new Proxy({} as Record<string, (input: unknown) => Promise<unknown>>, {
    get: (_target, method) => (input: unknown) => host.harness.behavior.callRpc(String(method), input),
  });

  return {
    get host() {
      return host;
    },
    delivered,
    overlay(): Slot {
      const registration = app.appOverlays.find((overlay) => overlay.id === "background-sync")!;
      const slot = renderSlot(registration, {}, { rpc, pluginId: "genui-next" });
      slots.push(slot);
      return slot;
    },
    settings(): Slot {
      const registration = app.settingsSections.find((section) => section.id === "background")!;
      const slot = renderSlot(registration, {}, { rpc, pluginId: "genui-next" });
      slots.push(slot);
      return slot;
    },
    /** Hands every signal published since the last call to every slot. */
    async deliver() {
      const signals = host.harness.inspection.realtimeSignals;
      while (relayed < signals.length) {
        const signal = signals[relayed]!;
        relayed += 1;
        delivered.push(signal.channel);
        for (const slot of slots) await slot.behavior.emitRealtime(signal.channel, signal.payload);
      }
    },
    /** Restarts the plugin: the slots lose the connection, miss what happens meanwhile, and reconnect. */
    async restart(meanwhile: (host: Host) => Promise<void>) {
      for (const slot of slots) await slot.behavior.setRealtimeConnectionState("reconnecting");
      host = await host.harness.lifecycle.reload(plugin);
      await meanwhile(host);
      relayed = host.harness.inspection.realtimeSignals.length; // signals are not replayed
      for (const slot of slots) await slot.behavior.setRealtimeConnectionState("connected");
    },
    async dispose() {
      for (const slot of slots.splice(0)) slot.lifecycle.unmount();
      await host.harness.lifecycle.dispose();
    },
  };
}

const settle = () => act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)); });

const bbs: Array<Awaited<ReturnType<typeof fakeBb>>> = [];
beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
afterEach(async () => {
  await Promise.all(bbs.splice(0).map((bb) => bb.dispose()));
  cleanup();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  document.head.innerHTML = "";
});

describe("root server → signal → app slots", () => {
  it("keeps the server, the editor, and the overlay in agreement through edits, a restart, and dispose", async () => {
    const bb = await fakeBb();
    bbs.push(bb);
    const panel = document.createElement("div");
    panel.id = "root-compose-main-panel";
    document.body.append(panel);
    const read = () => bb.host.harness.behavior.callRpc("background.get", null) as Promise<Snapshot>;
    const video = () => panel.querySelector(":scope > .gnx-bg-layer video");
    const style = () => document.querySelector("style[data-gnx-background]")?.textContent ?? "";

    bb.overlay();
    const editor = bb.settings();
    await editor.findByText(/Library/);
    await settle();
    expect(video()).toBeNull();

    // Upload through the editor's file picker: the real chunked upload RPCs.
    const picker = editor.getByLabelText("Choose a video or image file");
    fireEvent.change(picker, { target: { files: [new File([new Uint8Array(mp4())], "night city.mp4", { type: "video/mp4" })] } });
    expect(await editor.findByText("Active: night city")).toBeTruthy();
    const uploaded = await read();
    expect(uploaded.activeId).not.toBeNull();

    // The overlay only learns of it from the server's signal.
    expect(video()).toBeNull();
    await bb.deliver();
    await settle();
    expect(bb.delivered).toContain("background:changed");
    expect(new Set(bb.delivered)).toEqual(new Set(["background:changed"]));
    expect(video()?.getAttribute("src")).toBe(uploaded.library[0]!.url);

    // A slider edit: saved, persisted, and shown by the overlay after the signal.
    const opacity = editor.getByRole("slider", { name: "Opacity" });
    fireEvent.change(opacity, { target: { value: "0.4" } });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, SLIDER_DEBOUNCE_MS + 30)); });
    await settle();
    expect((await read()).settings.opacity).toBe(0.4);
    expect(style()).not.toContain("--gnx-bg-opacity: 0.4");
    await bb.deliver();
    await settle();
    expect(style()).toContain("--gnx-bg-opacity: 0.4");

    // A change from outside (the CLI) while connected reaches both slots only through the signal.
    const slider = () => (editor.getByRole("slider", { name: "Opacity" }) as HTMLInputElement).value;
    const external = await bb.host.harness.behavior.runCli(["background", "set", "opacity", "0.55"]);
    expect(external.exitCode).toBe(0);
    await settle();
    expect((await read()).settings.opacity).toBe(0.55);
    expect(slider()).toBe("0.4");
    expect(style()).toContain("--gnx-bg-opacity: 0.4");
    await bb.deliver();
    await settle();
    expect(slider()).toBe("0.55");
    expect(style()).toContain("--gnx-bg-opacity: 0.55");

    // Turning it off through the checkbox removes the layer everywhere.
    fireEvent.click(editor.getByRole("checkbox", { name: /Show the background/ }));
    await settle();
    expect((await read()).settings.enabled).toBe(false);
    await bb.deliver();
    await settle();
    expect(video()).toBeNull();

    // A restart: a change made while the slots are disconnected reaches both on reconnect.
    await bb.restart(async (host) => {
      const result = await host.harness.behavior.runCli(["background", "enable"]);
      expect(result.exitCode).toBe(0);
      await host.harness.behavior.callRpc("background.updateSettings", { opacity: 0.7 });
    });
    await settle();
    const restarted = await read();
    expect(restarted.settings).toMatchObject({ enabled: true, opacity: 0.7 });
    expect(restarted.activeId).toBe(uploaded.activeId);
    expect(video()?.getAttribute("src")).toBe(uploaded.library[0]!.url);
    expect(style()).toContain("--gnx-bg-opacity: 0.7");
    expect((editor.getByRole("slider", { name: "Opacity" }) as HTMLInputElement).value).toBe("0.7");
    expect(editor.getByRole("checkbox", { name: /Show the background/ }).getAttribute("aria-checked")).toBe("true");

    // Dispose: every layer, style, and host attribute goes, and the server stops answering.
    const host = bb.host;
    await bb.dispose();
    expect(document.querySelector(".gnx-bg-layer")).toBeNull();
    expect(document.querySelector("style[data-gnx-background]")).toBeNull();
    expect(panel.hasAttribute("data-gnx-bg-host")).toBe(false);
    await expect(host.harness.behavior.callRpc("background.get", null)).rejects.toThrow();
  });
});
