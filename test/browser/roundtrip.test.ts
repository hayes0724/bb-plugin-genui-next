// @vitest-environment jsdom
// The roundtrip probe's `enabled` step against a stub page: the DOM is jsdom,
// CDP and request events are scripted. It checks the probe's own logic (which
// media count as the positive control), not BB or Chromium.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const MEDIA_ID = "a".repeat(24);
const BUNDLE = "http://bb.test/api/v1/plugin-app-assets/0123456789abcdef/app.js";
const MEDIA_SRC = `/api/v1/plugins/genui-next/http/background/media?id=${MEDIA_ID}`;

type Failure = { check: string };
type Result = { pass: boolean; failures: Failure[] };
type Video = { readyState: number; paused: boolean; times: number[]; frames: number[] };

/** Compiles the probe like the runner does, with its waits shortened 50 times. */
function loadProbe(): (browser: unknown, base: string, params: unknown) => Promise<string> {
  let source = readFileSync(join(__dirname, "roundtrip.js"), "utf8");
  const sleep = "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));";
  if (!source.includes(sleep)) throw new Error("the probe's sleep helper changed; update this test");
  source = source.replace(sleep, "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms / 50));");
  const at = source.lastIndexOf("\nJSON.stringify(");
  const body = `${source.slice(0, at)}\nreturn JSON.stringify(${source.slice(at + "\nJSON.stringify(".length)}`;
  return new Function("browser", "BASE", "PARAMS", `return (async () => {${body}\n})();`) as never;
}

/** A New thread panel the plugin has decorated, holding `media` in its layer. */
function decoratedPage(media: HTMLElement) {
  document.head.innerHTML = '<style data-gnx-background="">.gnx-bg-layer{}</style>';
  const panel = document.createElement("div");
  panel.id = "root-compose-main-panel";
  panel.setAttribute("data-gnx-bg-host", "");
  const layer = document.createElement("div");
  layer.className = "gnx-bg-layer";
  layer.append(media);
  panel.append(layer);
  document.body.append(panel);
  // The plugin's MutationObserver: an added panel gets a layer.
  const observer = new MutationObserver(() => {
    for (const stray of document.querySelectorAll("[data-roundtrip-probe]")) {
      if (stray.querySelector(".gnx-bg-layer") === null) {
        const added = document.createElement("div");
        added.className = "gnx-bg-layer";
        stray.append(added);
      }
    }
  });
  observer.observe(document.body, { childList: true });
  (window as unknown as { __gnxRoundtripBaseline: unknown }).__gnxRoundtripBaseline = { surfaces: {}, diagnostics: { headChildren: [] } };
  return () => observer.disconnect();
}

function image(): HTMLElement {
  const img = document.createElement("img");
  img.setAttribute("src", MEDIA_SRC);
  return img;
}

/** A <video> whose playback state follows `state`: each read of currentTime takes the next sample. */
function video(state: Video): HTMLElement {
  const element = document.createElement("video");
  element.setAttribute("src", MEDIA_SRC);
  let sample = 0;
  Object.defineProperty(element, "readyState", { get: () => state.readyState });
  Object.defineProperty(element, "paused", { get: () => state.paused });
  Object.defineProperty(element, "currentTime", { get: () => state.times[Math.min(sample, state.times.length - 1)] });
  Object.defineProperty(element, "getVideoPlaybackQuality", {
    value: () => {
      const frames = state.frames[Math.min(sample, state.frames.length - 1)];
      sample += 1;
      return { totalVideoFrames: frames };
    },
  });
  return element;
}

/** A browser whose page runs evaluate() in jsdom and answers CDP like a page with the plugin loaded. */
function stubBrowser() {
  const requestHandlers = new Set<(request: { url: () => string }) => void>();
  const onFocus = () => {
    for (const handler of requestHandlers) handler({ url: () => "http://bb.test/api/v1/plugins/genui-next/rpc/background.get" });
  };
  window.addEventListener("focus", onFocus);
  const page = {
    evaluate: async (fn: (arg: unknown) => unknown, arg?: unknown) => fn(arg),
    emulateFocusedPage: async () => {},
    on: (_: string, handler: never) => requestHandlers.add(handler),
    off: (_: string, handler: never) => requestHandlers.delete(handler),
    createCDPSession: async () => {
      let parsed: ((event: { scriptId: string; url: string }) => void) | null = null;
      return {
        on: (_: string, handler: typeof parsed) => { parsed = handler; },
        detach: async () => {},
        send: async (method: string, params: { objectId?: string; expression?: string } = {}) => {
          if (method === "Debugger.enable") parsed?.({ scriptId: "1", url: BUNDLE });
          if (method === "Debugger.getScriptSource") return { scriptSource: "/* data-gnx-background */" };
          if (method === "Runtime.evaluate") return { result: { objectId: params.expression } };
          if (method === "DOMDebugger.getEventListeners") {
            return { listeners: params.objectId === "window" ? [{ type: "focus", scriptId: "1", lineNumber: 1 }] : [] };
          }
          return {};
        },
      };
    },
  };
  return { browser: { getPage: async () => page }, dispose: () => window.removeEventListener("focus", onFocus) };
}

async function runEnabled(media: HTMLElement, mediaKind: string | undefined): Promise<Result> {
  const undecorate = decoratedPage(media);
  const { browser, dispose } = stubBrowser();
  try {
    const params = { step: "enabled", path: "/", mediaId: MEDIA_ID, mediaKind, timeoutMs: 300 };
    return JSON.parse(await loadProbe()(browser, "http://bb.test", params)) as Result;
  } finally {
    dispose();
    undecorate();
  }
}

const checks = (result: Result) => result.failures.map((failure) => failure.check);
const playing: Video = { readyState: 4, paused: false, times: [0.4, 1.2], frames: [12, 36] };

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

describe("roundtrip probe, enabled step", () => {
  it("passes with the expected video decoding and advancing", async () => {
    const result = await runEnabled(video(playing), "video");
    expect(checks(result)).toEqual([]);
  });

  it("fails when an image stands in for the expected video", async () => {
    const result = await runEnabled(image(), "video");
    expect(result.pass).toBe(false);
    expect(checks(result)).toContain("enabled: background layer with the expected media mounts");
  });

  it("fails when the video is paused and its frames do not advance", async () => {
    const result = await runEnabled(video({ readyState: 4, paused: true, times: [0.4, 0.4], frames: [12, 12] }), "video");
    expect(checks(result)).toContain("enabled: background video plays (time moves and frames are decoded)");
  });

  it("fails when the video never decodes", async () => {
    const result = await runEnabled(video({ readyState: 0, paused: true, times: [0, 0], frames: [0, 0] }), "video");
    expect(checks(result)).toContain("enabled: background video decodes (readyState >= 2)");
  });

  it("passes with the expected image when the fixture is an image", async () => {
    const result = await runEnabled(image(), "image");
    expect(checks(result)).toEqual([]);
  });

  it("fails when a video stands in for the expected image", async () => {
    const result = await runEnabled(video(playing), "image");
    expect(checks(result)).toContain("enabled: background layer with the expected media mounts");
  });

  it("refuses to run the enabled step without the expected media kind", async () => {
    await expect(runEnabled(video(playing), undefined)).rejects.toThrow(/mediaKind/);
  });
});
