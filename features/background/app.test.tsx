// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { FOCUS_REFETCH_MS } from "./app";
import { DEFAULT_SETTINGS, type Snapshot } from "./model";
import { useIntegrationTimeouts } from "../test-timeouts";

useIntegrationTimeouts();

const A = "a".repeat(24);
const B = "b".repeat(24);

function snapshot(id = A, opacity = 1): Snapshot {
  return {
    settings: { ...DEFAULT_SETTINGS, opacity },
    activeId: id,
    library: [
      {
        id,
        name: "clip",
        kind: "video",
        mime: "video/mp4",
        size: 1000,
        source: "url",
        sourceUrl: null,
        createdAt: 1,
        url: `/api/v1/plugins/genui-next/http/background/media?id=${id}`,
      },
    ],
  };
}

function addPanel(id: string) {
  const panel = document.createElement("div");
  panel.id = id;
  document.body.append(panel);
  return panel;
}

const flush = () => act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)); });

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  document.head.innerHTML = "";
});

async function overlay(rpc: Record<string, (input: unknown) => unknown>, connection: "connected" | "reconnecting" = "connected") {
  const app = await loadPluginApp(() => import("../../app"));
  const sync = app.appOverlays.find((registration) => registration.id === "background-sync");
  expect(sync).toBeDefined();
  const prefixed = Object.fromEntries(Object.entries(rpc).map(([name, fn]) => [`background.${name}`, fn]));
  return renderSlot(sync!, {}, { rpc: prefixed as never, realtimeConnectionState: connection });
}

describe("BackgroundSync", () => {
  it("renders nothing, fetches the snapshot on mount, and feeds the backdrop", async () => {
    const panel = addPanel("root-compose-main-panel");
    const get = vi.fn(() => snapshot());
    const slot = await overlay({ get });
    await flush();
    expect(get).toHaveBeenCalledTimes(1);
    expect(slot.container.innerHTML).toBe("");
    expect(panel.querySelector(":scope > .gnx-bg-layer video")).not.toBeNull();
    expect(document.querySelectorAll("style[data-gnx-background]")).toHaveLength(1);
    slot.lifecycle.unmount();
  });

  it("refetches on the background:changed signal and applies the new snapshot", async () => {
    const panel = addPanel("root-compose-main-panel");
    let current = snapshot(A);
    const get = vi.fn(() => current);
    const slot = await overlay({ get });
    await flush();
    current = snapshot(B, 0.5);
    await slot.behavior.emitRealtime("background:changed", null);
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
    expect(panel.querySelector("video")?.getAttribute("src")).toContain(B);
    expect(document.querySelector("style[data-gnx-background]")?.textContent).toContain(
      "--gnx-bg-opacity: 0.5",
    );
    slot.lifecycle.unmount();
  });

  it("ignores other realtime channels", async () => {
    addPanel("root-compose-main-panel");
    const get = vi.fn(() => snapshot());
    const slot = await overlay({ get });
    await flush();
    await slot.behavior.emitRealtime("something:else", null);
    await flush();
    expect(get).toHaveBeenCalledTimes(1);
    slot.lifecycle.unmount();
  });

  it("refetches on window focus at most once per two seconds", async () => {
    addPanel("root-compose-main-panel");
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const get = vi.fn(() => snapshot());
    const slot = await overlay({ get });
    await flush();
    expect(get).toHaveBeenCalledTimes(1);

    now += FOCUS_REFETCH_MS - 1;
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(get).toHaveBeenCalledTimes(1);

    now += 1;
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(get).toHaveBeenCalledTimes(2);

    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
    slot.lifecycle.unmount();
  });

  it("does not throttle realtime signals", async () => {
    addPanel("root-compose-main-panel");
    const get = vi.fn(() => snapshot());
    const slot = await overlay({ get });
    await flush();
    await slot.behavior.emitRealtime("background:changed", null);
    await slot.behavior.emitRealtime("background:changed", null);
    await flush();
    expect(get).toHaveBeenCalledTimes(3);
    slot.lifecycle.unmount();
  });

  it("keeps the last good snapshot through a failed refetch", async () => {
    const panel = addPanel("root-compose-main-panel");
    let fail = false;
    const get = vi.fn(() => {
      if (fail) throw new Error("server restarting");
      return snapshot();
    });
    const slot = await overlay({ get });
    await flush();
    fail = true;
    await slot.behavior.emitRealtime("background:changed", null);
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
    expect(panel.querySelector(":scope > .gnx-bg-layer video")).not.toBeNull();
    slot.lifecycle.unmount();
  });

  it("refetches when the realtime connection comes back, but not on the first connect", async () => {
    addPanel("root-compose-main-panel");
    const get = vi.fn(() => snapshot());
    const slot = await overlay({ get });
    await flush();
    expect(get).toHaveBeenCalledTimes(1);
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    await flush();
    expect(get).toHaveBeenCalledTimes(1);
    await slot.behavior.setRealtimeConnectionState("connected");
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
    slot.lifecycle.unmount();
  });

  it("recovers a failed mount fetch on the first connection", async () => {
    const panel = addPanel("root-compose-main-panel");
    const get = vi.fn().mockRejectedValueOnce(new Error("server restarting")).mockResolvedValue(snapshot());
    const slot = await overlay({ get }, "reconnecting");
    await flush();
    expect(panel.querySelector("video")).toBeNull();
    await slot.behavior.setRealtimeConnectionState("connected");
    await flush();
    expect(panel.querySelector("video")).not.toBeNull();
    expect(get).toHaveBeenCalledTimes(2);
    slot.lifecycle.unmount();
  });

  it("retries a failed mount request when already connected", async () => {
    const get = vi.fn().mockRejectedValueOnce(new Error("server restarting")).mockResolvedValue(snapshot());
    const slot = await overlay({ get });
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
    slot.lifecycle.unmount();
  });

  it("removes every layer, style, and listener on unmount and stops refetching", async () => {
    const panel = addPanel("root-compose-main-panel");
    const get = vi.fn(() => snapshot());
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const slot = await overlay({ get });
    await flush();
    expect(document.querySelector(".gnx-bg-layer")).not.toBeNull();
    slot.lifecycle.unmount();
    await flush();

    expect(document.querySelector(".gnx-bg-layer")).toBeNull();
    expect(document.querySelector("style[data-gnx-background]")).toBeNull();
    expect(panel.hasAttribute("data-gnx-bg-host")).toBe(false);
    expect(removeSpy.mock.calls.map((call) => call[0])).toEqual(expect.arrayContaining(["focus", "blur"]));

    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("never lets a late mount read replace a newer snapshot, across reconnect and a failed read", async () => {
    const panel = addPanel("root-compose-main-panel");
    let releaseFirst: () => void = () => {};
    let fail = false;
    const get = vi.fn((): Snapshot | Promise<Snapshot> => {
      if (get.mock.calls.length === 1) {
        // The mount read was answered by the server before the change, but arrives last.
        const stale = snapshot(A);
        return new Promise<Snapshot>((resolve) => { releaseFirst = () => resolve(stale); });
      }
      if (fail) throw new Error("server restarting");
      return snapshot(B, 0.5);
    });
    const slot = await overlay({ get });
    await flush();

    await slot.behavior.emitRealtime("background:changed", null);
    await flush();
    const src = () => panel.querySelector("video")?.getAttribute("src");
    expect(src()).toContain(B);

    await slot.behavior.setRealtimeConnectionState("reconnecting");
    await slot.behavior.setRealtimeConnectionState("connected");
    await flush();
    expect(get).toHaveBeenCalledTimes(3);
    expect(src()).toContain(B);

    fail = true;
    await slot.behavior.emitRealtime("background:changed", null);
    await flush();
    expect(get).toHaveBeenCalledTimes(4);

    await act(async () => releaseFirst());
    await flush();
    expect(src()).toContain(B);
    expect(document.querySelector("style[data-gnx-background]")?.textContent).toContain(
      "--gnx-bg-opacity: 0.5",
    );
    slot.lifecycle.unmount();
  });

  it("applies reads in the order they were sent, whatever order they answer in", async () => {
    const panel = addPanel("root-compose-main-panel");
    const releases: Array<() => void> = [];
    const answers = [snapshot(A), snapshot(A), snapshot(B)];
    const get = vi.fn(() => {
      const answer = answers[get.mock.calls.length - 1]!;
      return new Promise<Snapshot>((resolve) => releases.push(() => resolve(answer)));
    });
    const slot = await overlay({ get });
    await flush();
    await slot.behavior.emitRealtime("background:changed", null);
    await slot.behavior.emitRealtime("background:changed", null);
    expect(releases).toHaveLength(3);

    await act(async () => releases[2]!());
    await flush();
    expect(panel.querySelector("video")?.getAttribute("src")).toContain(B);
    await act(async () => releases[1]!());
    await act(async () => releases[0]!());
    await flush();
    expect(panel.querySelector("video")?.getAttribute("src")).toContain(B);
    slot.lifecycle.unmount();
  });

  it("does not apply a response that arrives after unmount", async () => {
    addPanel("root-compose-main-panel");
    let release: (value: Snapshot) => void = () => {};
    const get = vi.fn(() => new Promise<Snapshot>((resolve) => { release = resolve; }));
    const slot = await overlay({ get });
    slot.lifecycle.unmount();
    await act(async () => release(snapshot()));
    expect(document.querySelector(".gnx-bg-layer")).toBeNull();
    expect(document.querySelector("style[data-gnx-background]")).toBeNull();
  });
});
