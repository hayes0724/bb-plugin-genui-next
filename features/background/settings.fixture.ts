// Test-only: the background's settings round-trip fixture.
import { act, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { vi } from "vitest";
import { defineSettingsFixture, type SettingsHost } from "../contract/round-trip";
import { backgroundSettings, type Snapshot } from "./model";
import { mp4 } from "./test-helpers";

const ROOT_PANEL = "root-compose-main-panel";
const TIMELINE_PANEL = "thread-detail-timeline-panel";

const call = (host: SettingsHost, method: string, input?: unknown) =>
  host.harness.behavior.callRpc(`background.${method}`, input);

/** Makes a small video the active entry, once per host. */
async function ensureActiveVideo(host: SettingsHost): Promise<void> {
  if (((await call(host, "get")) as Snapshot).activeId !== null) return;
  const bytes = mp4(4096);
  const { uploadId } = (await call(host, "beginUpload", { name: "surface", mime: "video/mp4", size: bytes.length })) as {
    uploadId: string;
  };
  await call(host, "appendChunk", { uploadId, index: 0, base64: bytes.toString("base64") });
  await call(host, "finishUpload", { uploadId });
}

const panel = (id: string) => document.getElementById(id);
const layerOf = (id: string) => panel(id)?.querySelector<HTMLElement>(":scope > .gnx-bg-layer") ?? null;
const backdropCss = () => document.querySelector("style[data-gnx-background]")?.textContent ?? "";

/** A CSS variable as the backdrop's style element sets it on the host panels. */
function cssVariable(name: string): string | undefined {
  return new RegExp(`${name}: ([^;]+);`).exec(backdropCss())?.[1];
}

/**
 * The real overlay (BackgroundSync and its backdrop) over the host's RPC, with
 * a New thread panel and a timeline panel in the page, the page visible and
 * the window blurred, so the play policy shows `pauseOnBlur`.
 */
async function renderBackdrop(host: SettingsHost): Promise<() => Promise<void>> {
  await ensureActiveVideo(host);
  const paused = new WeakMap<HTMLMediaElement, boolean>();
  const pausedDescriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "paused");
  Object.defineProperty(HTMLMediaElement.prototype, "paused", {
    configurable: true,
    get(this: HTMLMediaElement) {
      return paused.get(this) ?? true;
    },
  });
  const spies = [
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      paused.set(this, false);
      return Promise.resolve();
    }),
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
      paused.set(this, true);
    }),
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {}),
    vi.spyOn(document, "hasFocus").mockImplementation(() => false),
  ];
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  for (const id of [ROOT_PANEL, TIMELINE_PANEL]) {
    const element = document.createElement("div");
    element.id = id;
    document.body.append(element);
  }

  const app = await loadPluginApp(() => import("../../app"));
  const sync = app.appOverlays.find((registration) => registration.id === "background-sync")!;
  const rpc = Object.fromEntries(
    host.harness.registrations.rpcMethods.map((method) => [
      method,
      (input: unknown) => host.harness.behavior.callRpc(method, input),
    ]),
  );
  const slot = renderSlot(sync, {}, { rpc: rpc as never });
  await waitFor(() => {
    if (cssVariable("--gnx-bg-opacity") === undefined) throw new Error("the backdrop has not applied a snapshot");
  });

  return async () => {
    await act(async () => slot.lifecycle.unmount());
    for (const id of [ROOT_PANEL, TIMELINE_PANEL]) panel(id)?.remove();
    for (const spy of spies) spy.mockRestore();
    delete (document as { visibilityState?: unknown }).visibilityState;
    if (pausedDescriptor === undefined) delete (HTMLMediaElement.prototype as { paused?: unknown }).paused;
    else Object.defineProperty(HTMLMediaElement.prototype, "paused", pausedDescriptor);
  };
}

export const backgroundFixture = defineSettingsFixture({
  group: backgroundSettings,
  samples: {
    enabled: false,
    scope: "new-thread",
    halfOnNewThread: true,
    opacity: 0.4,
    glass: 0.5,
    fit: "contain",
    pauseOnBlur: false,
  },
  read: async (host) => ((await call(host, "get")) as Snapshot).settings,
  readCli: async (host) => {
    const result = await host.harness.behavior.runCli(["background", "status", "--json"]);
    return (JSON.parse(result.stdout) as { settings: Snapshot["settings"] }).settings;
  },
  apply: async (host, patch) => {
    await call(host, "updateSettings", patch);
  },
  // Each probe reads its leaf back from the surface its descriptor names.
  surface: {
    render: renderBackdrop,
    probes: {
      // backdrop layer: the New thread panel carries one.
      enabled: () => layerOf(ROOT_PANEL) !== null,
      // eligible thread panels: the timeline panel carries one only for "all".
      scope: () => (layerOf(TIMELINE_PANEL) !== null ? "all" : "new-thread"),
      // half-height fade on New thread.
      halfOnNewThread: () => layerOf(ROOT_PANEL)?.hasAttribute("data-gnx-half") ?? null,
      // media layer.
      opacity: () => Number(cssVariable("--gnx-bg-opacity")),
      // reading column and footer surface: the variable, and the blur that exists only above 0.
      glass: () => {
        const glass = Number(cssVariable("--gnx-bg-glass"));
        const blurred = backdropCss().includes("backdrop-filter");
        return blurred === glass > 0 ? glass : `blur ${blurred} at glass ${glass}`;
      },
      // media object fit.
      fit: () => cssVariable("--gnx-bg-fit"),
      // visible, unfocused video playback: the window is blurred, so the video pauses only with pauseOnBlur on.
      pauseOnBlur: () => layerOf(ROOT_PANEL)?.querySelector("video")?.paused ?? null,
    },
  },
});
