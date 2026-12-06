// Test-only: the background's settings round-trip fixture.
import { act, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { vi } from "vitest";
import { defineSettingsFixture, realtimeBridge, type SettingsHost, type SurfaceMount } from "../contract/round-trip";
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

const ROOT_LAYER = `#${ROOT_PANEL} > .gnx-bg-layer`;
const TIMELINE_LAYER = `#${TIMELINE_PANEL} > .gnx-bg-layer`;
const ROOT_VIDEO = `${ROOT_LAYER} > video`;
const TIMELINE_VIDEO = `${TIMELINE_LAYER} > video`;
/** BB's reading column and footer column, as BB renders them inside the timeline panel. */
const COLUMN = `#${TIMELINE_PANEL} .thread-scrollbar > div > .mx-auto`;
const FOOTER_COLUMN = `#${TIMELINE_PANEL} [data-scroll-footer] > .bg-background > .mx-auto`;

/** The timeline panel's content as BB renders it: the scroll area with the reading column, and the sticky footer. */
const TIMELINE_MARKUP = `
  <div class="thread-scrollbar"><div><div class="mx-auto">reply</div></div></div>
  <div data-scroll-footer><div class="relative shrink-0 bg-background"><div class="mx-auto">composer</div></div></div>`;

/** A theme's variables, as BB's theme CSS defines them on the root. */
const THEME_CSS = ":root { --background: ivory; --border: gray; }";

/** The reading columns' fill at a glass value. */
const fill = (glass: number) => `color-mix(in oklab, ivory calc(100% - ${glass} * 45%), transparent)`;
/** A column the backdrop does not style: no fill, no blur. */
const STOCK_FILL = "";
const NO_BLUR = "none";
const NO_MASK = "none";
/** jsdom has no initial value for the prefixed property, so an undeclared one reads as "". */
const NO_WEBKIT_MASK = "";
const HALF_MASK = "linear-gradient(black 0%, black 35%, transparent 55%)";

/**
 * The real overlay (BackgroundSync and its backdrop) over the host's RPC, with
 * a New thread panel and a timeline panel holding BB's reading and footer
 * columns, a theme's variables, the page visible and the window blurred, so
 * the play policy shows `pauseOnBlur`.
 */
async function renderBackdrop(host: SettingsHost): Promise<SurfaceMount> {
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
  const theme = document.createElement("style");
  theme.textContent = THEME_CSS;
  document.head.append(theme);
  const panels = [ROOT_PANEL, TIMELINE_PANEL].map((id) => {
    const element = document.createElement("div");
    element.id = id;
    if (id === TIMELINE_PANEL) element.innerHTML = TIMELINE_MARKUP;
    document.body.append(element);
    return element;
  });

  const app = await loadPluginApp(() => import("../../app"));
  const sync = app.appOverlays.find((registration) => registration.id === "background-sync")!;
  const rpc = Object.fromEntries(
    host.harness.registrations.rpcMethods.map((method) => [
      method,
      (input: unknown) => host.harness.behavior.callRpc(method, input),
    ]),
  );
  const slot = renderSlot(sync, {}, { rpc: rpc as never });
  const update = realtimeBridge(host, slot);
  await waitFor(() => {
    if (document.querySelector("style[data-gnx-background]")?.textContent?.includes("--gnx-bg-opacity") !== true) {
      throw new Error("the backdrop has not applied a snapshot");
    }
  });

  return {
    update,
    dispose: async () => {
      await act(async () => slot.lifecycle.unmount());
      for (const element of panels) element.remove();
      theme.remove();
      for (const spy of spies) spy.mockRestore();
      delete (document as { visibilityState?: unknown }).visibilityState;
      if (pausedDescriptor === undefined) delete (HTMLMediaElement.prototype as { paused?: unknown }).paused;
      else Object.defineProperty(HTMLMediaElement.prototype, "paused", pausedDescriptor);
    },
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
  // The surface table: each leaf's consuming elements and what they show at
  // the default and at the sample above, read from the effective result.
  surface: {
    render: renderBackdrop,
    readings: {
      // backdrop layer
      enabled: [
        { consumer: ROOT_LAYER, read: { present: true }, atDefault: true, atSample: false },
        { consumer: TIMELINE_LAYER, read: { present: true }, atDefault: true, atSample: false },
        { consumer: COLUMN, read: { css: "background" }, atDefault: fill(0), atSample: STOCK_FILL },
      ],
      // eligible thread panels
      scope: [
        { consumer: ROOT_LAYER, read: { present: true }, atDefault: true, atSample: true },
        { consumer: TIMELINE_LAYER, read: { present: true }, atDefault: true, atSample: false },
        { consumer: COLUMN, read: { css: "background" }, atDefault: fill(0), atSample: STOCK_FILL },
        { consumer: FOOTER_COLUMN, read: { css: "background" }, atDefault: fill(0), atSample: STOCK_FILL },
      ],
      // half-height fade on New thread
      halfOnNewThread: [
        { consumer: ROOT_LAYER, read: { css: "mask-image" }, atDefault: NO_MASK, atSample: HALF_MASK },
        { consumer: ROOT_LAYER, read: { css: "-webkit-mask-image" }, atDefault: NO_WEBKIT_MASK, atSample: HALF_MASK },
        { consumer: TIMELINE_LAYER, read: { css: "mask-image" }, atDefault: NO_MASK, atSample: NO_MASK },
      ],
      // media layer
      opacity: [
        { consumer: ROOT_LAYER, read: { css: "opacity" }, atDefault: "1", atSample: "0.4" },
        { consumer: TIMELINE_LAYER, read: { css: "opacity" }, atDefault: "1", atSample: "0.4" },
      ],
      // reading column and footer surface
      glass: [
        { consumer: COLUMN, read: { css: "background" }, atDefault: fill(0), atSample: fill(0.5) },
        { consumer: FOOTER_COLUMN, read: { css: "background" }, atDefault: fill(0), atSample: fill(0.5) },
        { consumer: COLUMN, read: { css: "backdrop-filter" }, atDefault: NO_BLUR, atSample: "blur(calc(0.5 * 16px))" },
        { consumer: FOOTER_COLUMN, read: { css: "backdrop-filter" }, atDefault: NO_BLUR, atSample: "blur(calc(0.5 * 16px))" },
      ],
      // media object fit
      fit: [
        { consumer: ROOT_VIDEO, read: { css: "object-fit" }, atDefault: "cover", atSample: "contain" },
        { consumer: TIMELINE_VIDEO, read: { css: "object-fit" }, atDefault: "cover", atSample: "contain" },
      ],
      // visible, unfocused video playback: the window is blurred
      pauseOnBlur: [
        { consumer: ROOT_VIDEO, read: { dom: "paused" }, atDefault: true, atSample: false },
        { consumer: TIMELINE_VIDEO, read: { dom: "paused" }, atDefault: true, atSample: false },
      ],
    },
  },
});
