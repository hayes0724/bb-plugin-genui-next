// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKDROP_CSS, createBackdrop, type Backdrop } from "./backdrop";
import { DEFAULT_SETTINGS, type BackgroundState, type Settings } from "./model";
import { effectiveStyle } from "../contract/surface";

const ROOT = "root-compose-main-panel";
const TIMELINE = "thread-detail-timeline-panel";
const A = "a".repeat(24);
const B = "b".repeat(24);

function entry(kind: "video" | "image", id = A) {
  return {
    id,
    name: `clip-${id.slice(0, 2)}`,
    kind,
    mime: kind === "video" ? ("video/mp4" as const) : ("image/png" as const),
    size: 1000,
    source: "url" as const,
    sourceUrl: null,
    createdAt: 1,
    url: `/api/v1/plugins/genui-next/http/background/media?id=${id}`,
  };
}

function snapshot(
  options: { settings?: Partial<Settings>; kind?: "video" | "image"; id?: string; active?: boolean } = {},
): BackgroundState {
  const media = entry(options.kind ?? "video", options.id ?? A);
  return {
    settings: { ...DEFAULT_SETTINGS, ...options.settings },
    activeId: options.active === false ? null : media.id,
    library: [media],
  };
}

/** A panel shaped like BB's: the id on the element, content inside it. */
function addPanel(id: string, parent: Element = document.body): HTMLElement {
  const panel = document.createElement("div");
  panel.id = id;
  panel.append(document.createElement("div"));
  parent.append(panel);
  return panel;
}

const layerOf = (host: Element) => host.querySelector(":scope > .gnx-bg-layer");
const mediaOf = (host: Element) =>
  layerOf(host)?.querySelector("video, img") as HTMLVideoElement | HTMLImageElement | null | undefined;
const layers = () => document.querySelectorAll(".gnx-bg-layer");
/** MutationObserver callbacks run as microtasks. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

// ---- jsdom has no media pipeline, visibility control, or matchMedia ---------

const pausedState = new WeakMap<HTMLMediaElement, boolean>();
let visibility: "visible" | "hidden" = "visible";
let focused = true;
let reducedMotion = false;
const motionListeners = new Set<() => void>();
const originalPaused = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "paused");
let playSpy: ReturnType<typeof vi.spyOn>;
let pauseSpy: ReturnType<typeof vi.spyOn>;
let loadSpy: ReturnType<typeof vi.spyOn>;

function setReducedMotion(value: boolean) {
  reducedMotion = value;
  for (const listener of [...motionListeners]) listener();
}

beforeEach(() => {
  visibility = "visible";
  focused = true;
  reducedMotion = false;
  motionListeners.clear();
  playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    pausedState.set(this, false);
    return Promise.resolve();
  });
  pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    pausedState.set(this, true);
  });
  loadSpy = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  Object.defineProperty(HTMLMediaElement.prototype, "paused", {
    configurable: true,
    get(this: HTMLMediaElement) {
      return pausedState.get(this) ?? true;
    },
  });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  window.matchMedia = vi.fn((query: string) => ({
    get matches() {
      return query.includes("reduce") && reducedMotion;
    },
    media: query,
    addEventListener: (_type: string, listener: () => void) => motionListeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => motionListeners.delete(listener),
  })) as unknown as typeof window.matchMedia;
});

let backdrop: Backdrop | null = null;
function start(): Backdrop {
  backdrop = createBackdrop();
  return backdrop;
}

afterEach(() => {
  backdrop?.dispose();
  backdrop = null;
  vi.restoreAllMocks();
  if (originalPaused) Object.defineProperty(HTMLMediaElement.prototype, "paused", originalPaused);
  delete (document as { visibilityState?: unknown }).visibilityState;
  delete (window as { matchMedia?: unknown }).matchMedia;
  document.body.innerHTML = "";
  document.head.innerHTML = "";
});

describe("layers", () => {
  it("appends one static style on creation and no layer before a snapshot", () => {
    addPanel(ROOT);
    start();
    expect(document.querySelectorAll("style[data-gnx-background]")).toHaveLength(1);
    expect(layers()).toHaveLength(0);
  });

  it("inserts a layer as the first child of the New thread panel with a video in it", () => {
    const panel = addPanel(ROOT);
    start().apply(snapshot());
    const layer = panel.firstElementChild as HTMLElement;
    expect(layer.classList.contains("gnx-bg-layer")).toBe(true);
    expect(layer.getAttribute("aria-hidden")).toBe("true");
    expect(panel.getAttribute("data-gnx-bg-host")).toBe("new-thread");
    const video = mediaOf(panel) as HTMLVideoElement;
    expect(video.tagName).toBe("VIDEO");
    expect(video.getAttribute("src")).toBe(entry("video").url);
  });

  it("creates the video with the documented attributes and no autoplay", () => {
    const panel = addPanel(ROOT);
    start().apply(snapshot());
    const video = mediaOf(panel) as HTMLVideoElement;
    expect(video.muted).toBe(true);
    expect(video.loop).toBe(true);
    for (const name of ["muted", "loop", "playsinline", "disablepictureinpicture", "disableremoteplayback"]) {
      expect(video.hasAttribute(name), name).toBe(true);
    }
    expect(video.getAttribute("preload")).toBe("auto");
    expect(video.hasAttribute("autoplay")).toBe(false);
    expect(video.hasAttribute("controls")).toBe(false);
  });

  it("creates a still image with async decoding for an image entry", () => {
    const panel = addPanel(ROOT);
    start().apply(snapshot({ kind: "image" }));
    const image = mediaOf(panel) as HTMLImageElement;
    expect(image.tagName).toBe("IMG");
    expect(image.getAttribute("decoding")).toBe("async");
    expect(image.getAttribute("alt")).toBe("");
    expect(layerOf(panel)?.querySelector("video")).toBeNull();
  });

  it("mounts a layer when a target enters the DOM and removes it when the target leaves", async () => {
    start().apply(snapshot());
    expect(layers()).toHaveLength(0);
    const panel = addPanel(TIMELINE);
    await flush();
    expect(layerOf(panel)).not.toBeNull();
    expect(panel.getAttribute("data-gnx-bg-host")).toBe("thread");

    const video = mediaOf(panel) as HTMLVideoElement;
    panel.remove();
    await flush();
    expect(layers()).toHaveLength(0);
    // The decoder is released, not left alive on a detached element.
    expect(video.hasAttribute("src")).toBe(false);
    expect(loadSpy).toHaveBeenCalled();
  });

  it("finds a panel that arrives inside a larger subtree", async () => {
    start().apply(snapshot());
    const route = document.createElement("main");
    const inner = document.createElement("section");
    route.append(inner);
    addPanel(ROOT, inner);
    document.body.append(route);
    await flush();
    expect(layers()).toHaveLength(1);
  });

  it("decorates a panel whose id appears later and drops it when the id goes", async () => {
    start().apply(snapshot());
    const el = document.createElement("div");
    document.body.append(el);
    el.id = TIMELINE;
    await flush();
    expect(layers()).toHaveLength(1);
    el.id = "something-else";
    await flush();
    expect(layers()).toHaveLength(0);
    expect(el.hasAttribute("data-gnx-bg-host")).toBe(false);
  });

  it("restores a layer that something removed", async () => {
    const panel = addPanel(ROOT);
    start().apply(snapshot());
    layerOf(panel)?.remove();
    await flush();
    expect(layers()).toHaveLength(1);
    expect(mediaOf(panel)).not.toBeNull();
  });

  it("re-mounts on the new panel when the host element is replaced", async () => {
    const first = addPanel(TIMELINE);
    start().apply(snapshot());
    const oldVideo = mediaOf(first) as HTMLVideoElement;
    first.remove();
    const second = addPanel(TIMELINE);
    await flush();
    expect(layers()).toHaveLength(1);
    expect(layerOf(second)).not.toBeNull();
    expect(oldVideo.hasAttribute("src")).toBe(false);
  });

  it("decorates every New thread panel", () => {
    const one = addPanel(ROOT);
    const two = addPanel(ROOT);
    start().apply(snapshot());
    expect(layerOf(one)).not.toBeNull();
    expect(layerOf(two)).not.toBeNull();
  });

  it("decorates only the first timeline panel in document order", async () => {
    const first = addPanel(TIMELINE);
    const second = addPanel(TIMELINE);
    start().apply(snapshot());
    expect(layerOf(first)).not.toBeNull();
    expect(layerOf(second)).toBeNull();
    expect(second.hasAttribute("data-gnx-bg-host")).toBe(false);
    expect(layers()).toHaveLength(1);

    // Removing the first hands the layer to the one that is now first.
    first.remove();
    await flush();
    expect(layerOf(second)).not.toBeNull();
    expect(layers()).toHaveLength(1);

    // A panel inserted before it takes the layer; the other goes plain again.
    const before = document.createElement("div");
    before.id = TIMELINE;
    document.body.prepend(before);
    await flush();
    expect(layerOf(before)).not.toBeNull();
    expect(layerOf(second)).toBeNull();
    expect(layers()).toHaveLength(1);
  });

  it("keeps at most one video decoding in a split view", () => {
    addPanel(TIMELINE);
    addPanel(TIMELINE);
    addPanel(TIMELINE);
    start().apply(snapshot());
    expect(document.querySelectorAll("video")).toHaveLength(1);
  });

  it("scope new-thread never decorates the timeline panel", async () => {
    const root = addPanel(ROOT);
    const timeline = addPanel(TIMELINE);
    const controller = start();
    controller.apply(snapshot({ settings: { scope: "new-thread" } }));
    expect(layerOf(root)).not.toBeNull();
    expect(layerOf(timeline)).toBeNull();
    const late = addPanel(TIMELINE);
    await flush();
    expect(layerOf(late)).toBeNull();
    expect(timeline.hasAttribute("data-gnx-bg-host")).toBe(false);

    controller.apply(snapshot({ settings: { scope: "all" } }));
    expect(layerOf(timeline)).not.toBeNull();
    controller.apply(snapshot({ settings: { scope: "new-thread" } }));
    expect(layerOf(timeline)).toBeNull();
    expect(layerOf(root)).not.toBeNull();
  });

  it("removes the layers but keeps the style when disabled or when nothing is active", () => {
    const panel = addPanel(ROOT);
    const controller = start();
    controller.apply(snapshot());
    expect(layers()).toHaveLength(1);

    controller.apply(snapshot({ settings: { enabled: false } }));
    expect(layers()).toHaveLength(0);
    expect(panel.hasAttribute("data-gnx-bg-host")).toBe(false);
    expect(document.querySelectorAll("style[data-gnx-background]")).toHaveLength(1);

    controller.apply(snapshot());
    expect(layers()).toHaveLength(1);
    controller.apply(snapshot({ active: false }));
    expect(layers()).toHaveLength(0);
    expect(document.querySelectorAll("style[data-gnx-background]")).toHaveLength(1);
  });

  it("swaps the source on the same element when the active entry changes kind-compatibly", () => {
    const panel = addPanel(ROOT);
    const controller = start();
    controller.apply(snapshot({ id: A }));
    const video = mediaOf(panel);
    controller.apply(snapshot({ id: B }));
    expect(mediaOf(panel)).toBe(video);
    expect(video?.getAttribute("src")).toBe(entry("video", B).url);
  });

  it("replaces the element when the kind changes", () => {
    const panel = addPanel(ROOT);
    const controller = start();
    controller.apply(snapshot({ kind: "video" }));
    expect(mediaOf(panel)?.tagName).toBe("VIDEO");
    controller.apply(snapshot({ kind: "image" }));
    expect(mediaOf(panel)?.tagName).toBe("IMG");
    expect(layerOf(panel)?.querySelectorAll("video, img")).toHaveLength(1);
  });

  it("ignores a snapshot that does not match the schema, warning once", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const panel = addPanel(ROOT);
    const controller = start();
    controller.apply(snapshot());
    const bad = { settings: { ...DEFAULT_SETTINGS, opacity: 9 }, activeId: A, library: [] } as BackgroundState;
    controller.apply(bad);
    controller.apply(bad);
    expect(layerOf(panel)).not.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

// Surface checks read what the consuming element shows (its computed style
// with var() resolved, through effectiveStyle), never a setting's variable
// text, a marker attribute or the generated CSS: those can be right while a
// rule keyed to the wrong selector or a literal value breaks the surface.

/** A theme's variables and BB's own fade gradients, as BB's stylesheets define them before the plugin loads. */
function addThemeAndBbCss(): void {
  const style = document.createElement("style");
  style.setAttribute("data-test-bb", "");
  style.textContent = `:root { --background: ivory; --border: gray; --bb-app-chrome-row-height: 48px; }
[class*="bg-gradient"] { background-image: linear-gradient(red, blue); }`;
  document.head.prepend(style);
}

/** The reading columns' fill at a glass value, with the theme's ivory background. */
const fill = (glass: number) => `color-mix(in oklab, ivory calc(100% - ${glass} * 45%), transparent)`;
const blur = (glass: number) => `blur(calc(${glass} * 16px))`;
const HALF_MASK = "linear-gradient(black 0%, black 35%, transparent 55%)";

describe("settings reach the surfaces", () => {
  beforeEach(addThemeAndBbCss);

  it("shows opacity on both layers, fit on both media elements and glass on both reading columns", () => {
    const root = addPanel(ROOT);
    const { panel, column, footerColumn } = addBbTimeline();
    start().apply(snapshot({ settings: { opacity: 0.4, fit: "contain", glass: 0.5 } }));
    for (const host of [root, panel]) {
      expect(effectiveStyle(layerOf(host)!, "opacity"), host.id).toBe("0.4");
      expect(effectiveStyle(mediaOf(host)!, "object-fit"), host.id).toBe("contain");
    }
    for (const element of [column, footerColumn]) {
      expect(effectiveStyle(element, "background")).toBe(fill(0.5));
      expect(effectiveStyle(element, "backdrop-filter")).toBe(blur(0.5));
    }
  });

  it("follows a changed setting on the surfaces already on screen", () => {
    const root = addPanel(ROOT);
    const { column } = addBbTimeline();
    const controller = start();
    controller.apply(snapshot({ settings: { opacity: 0.4, fit: "contain", glass: 0.5 } }));
    controller.apply(snapshot({ settings: { opacity: 0.7, fit: "cover", glass: 0.2 } }));
    expect(effectiveStyle(layerOf(root)!, "opacity")).toBe("0.7");
    expect(effectiveStyle(mediaOf(root)!, "object-fit")).toBe("cover");
    expect(effectiveStyle(column, "background")).toBe(fill(0.2));
    expect(effectiveStyle(column, "backdrop-filter")).toBe(blur(0.2));
    expect(effectiveStyle(layerOf(root)!, "position")).toBe("absolute");
  });

  it("shows the factory surfaces at the defaults", () => {
    const root = addPanel(ROOT);
    const { column } = addBbTimeline();
    start().apply(snapshot());
    expect(effectiveStyle(layerOf(root)!, "opacity")).toBe("1");
    expect(effectiveStyle(mediaOf(root)!, "object-fit")).toBe("cover");
    expect(effectiveStyle(column, "background")).toBe(fill(0));
    expect(effectiveStyle(column, "backdrop-filter")).toBe("none");
    expect(effectiveStyle(layerOf(root)!, "mask-image")).toBe("none");
  });

  it("fades only a New thread layer, and only while halfOnNewThread is on", () => {
    const root = addPanel(ROOT);
    const timeline = addPanel(TIMELINE);
    const controller = start();
    controller.apply(snapshot({ settings: { halfOnNewThread: true } }));
    expect(effectiveStyle(layerOf(root)!, "mask-image")).toBe(HALF_MASK);
    expect(effectiveStyle(layerOf(root)!, "-webkit-mask-image")).toBe(HALF_MASK);
    expect(effectiveStyle(layerOf(timeline)!, "mask-image")).toBe("none");
    controller.apply(snapshot({ settings: { halfOnNewThread: false } }));
    expect(effectiveStyle(layerOf(root)!, "mask-image")).toBe("none");
  });

  it("lays the layer out behind the panel's content, filling it, with the media filling the layer", () => {
    const root = addPanel(ROOT);
    start().apply(snapshot());
    const layer = layerOf(root)!;
    expect(["position", "isolation"].map((property) => effectiveStyle(root, property))).toEqual(["relative", "isolate"]);
    expect(
      ["position", "z-index", "overflow", "pointer-events"].map((property) => effectiveStyle(layer, property)),
    ).toEqual(["absolute", "-1", "hidden", "none"]);
    expect(["display", "width", "height"].map((property) => effectiveStyle(mediaOf(root)!, property))).toEqual([
      "block",
      "100%",
      "100%",
    ]);
  });

  // The anti-goals are rules about the CSS itself, so these read its text.
  it("ships static CSS with no filter and no hard-coded colors", () => {
    expect(BACKDROP_CSS).not.toMatch(/\bfilter\s*:/);
    expect(BACKDROP_CSS).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(|rgba\(|hsl\(|oklch\(/i);
  });
});

/** BB's timeline markup as measured in 0.48: a panel holding the scroll area and sticky footer. */
function addBbTimeline(): { panel: HTMLElement; column: HTMLElement; footerWrapper: HTMLElement; footerColumn: HTMLElement; fade: HTMLElement; elsewhere: HTMLElement; scroll: HTMLElement; table: HTMLElement; tableWrapper: HTMLElement } {
  const panel = document.createElement("div");
  panel.id = TIMELINE;
  panel.innerHTML = `
    <div class="flex">
      <div class="thread-scrollbar"><div><div class="mx-auto column">
        <div data-markdown-preview><div class="tableWrapper"><table><tr><td>x</td></tr></table></div></div>
      </div></div></div>
      <div data-scroll-footer><div class="relative shrink-0 bg-background"><div class="pointer-events-none absolute inset-x-0 -top-6 h-6 bg-gradient-to-b from-transparent to-background fade"></div><div class="mx-auto footer-column"></div></div></div>
      <div class="bg-gradient-to-r from-primary to-background elsewhere"></div>
    </div>`;
  document.body.append(panel);
  const q = (selector: string) => panel.querySelector(selector) as HTMLElement;
  return {
    panel,
    scroll: q(".thread-scrollbar"),
    column: q(".column"),
    footerWrapper: q(".bg-background"),
    footerColumn: q(".footer-column"),
    fade: q(".fade"),
    elsewhere: q(".elsewhere"),
    table: q("table"),
    tableWrapper: q(".tableWrapper"),
  };
}

/** Splits a stylesheet into [selector, declarations] pairs. */
function rulesOf(css: string): Array<{ selector: string; body: string }> {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selector: (match[1] ?? "").trim(),
    body: (match[2] ?? "").trim(),
  }));
}

/** Splits a selector list on its top-level commas, not those inside :is() or [attr]. */
function selectorList(selector: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of selector) {
    if (char === "(" || char === "[") depth += 1;
    if (char === ")" || char === "]") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  parts.push(current.trim());
  return parts;
}

const styleText = () => document.querySelector("style[data-gnx-background]")?.textContent ?? "";

describe("reading surface", () => {
  beforeEach(addThemeAndBbCss);

  it("paints the reading column and the footer column with the theme background at glass 0", () => {
    const { column, footerColumn } = addBbTimeline();
    start().apply(snapshot());
    for (const element of [column, footerColumn]) {
      expect(effectiveStyle(element, "background")).toBe(fill(0));
      expect(effectiveStyle(element, "box-shadow")).toBe("0 0 0 1px gray");
    }
  });

  it("makes the sticky footer wrapper and the scroll area transparent so the margins show the media", () => {
    const { footerWrapper, scroll } = addBbTimeline();
    start().apply(snapshot());
    expect(effectiveStyle(footerWrapper, "background")).toBe("transparent");
    expect(effectiveStyle(scroll, "background")).toBe("transparent");
  });

  it("removes BB's footer fade gradient, which would show as a band over the media", () => {
    const { fade, elsewhere } = addBbTimeline();
    const gradient = effectiveStyle(elsewhere, "background-image");
    expect(gradient).not.toBe("none");
    start().apply(snapshot());
    expect(effectiveStyle(fade, "background-image")).toBe("none");
    // Only gradients inside the footer region; other gradients are BB's own business.
    expect(effectiveStyle(elsewhere, "background-image")).toBe(gradient);
  });

  it("leaves the footer fade alone in a panel without a layer", () => {
    addBbTimeline();
    const second = addBbTimeline();
    start().apply(snapshot());
    const bbGradient = effectiveStyle(second.elsewhere, "background-image");
    expect(bbGradient).not.toBe("none");
    expect(effectiveStyle(second.fade, "background-image")).toBe(bbGradient);
  });

  it("starts the thread layer below the top bar so the bar stays solid", () => {
    const { panel } = addBbTimeline();
    const root = addPanel(ROOT);
    start().apply(snapshot());
    expect(effectiveStyle(layerOf(panel)!, "top")).toBe("48px");
    expect(effectiveStyle(layerOf(root)!, "top")).not.toBe("48px");
  });

  it("keeps Markdown tables and their scroll wrappers opaque", () => {
    const { table, tableWrapper } = addBbTimeline();
    start().apply(snapshot());
    expect(effectiveStyle(table, "background")).toBe("ivory");
    expect(effectiveStyle(tableWrapper, "background")).toBe("ivory");
  });

  it("covers a wrapper that scrolls through a Tailwind overflow utility class", () => {
    const { panel } = addBbTimeline();
    const preview = panel.querySelector("[data-markdown-preview]") as HTMLElement;
    const wrapper = document.createElement("div");
    wrapper.className = "my-2 overflow-x-auto";
    const table = document.createElement("table");
    wrapper.append(table);
    preview.append(wrapper);
    start().apply(snapshot());
    expect(effectiveStyle(wrapper, "background")).toBe("ivory");
    expect(effectiveStyle(table, "background")).toBe("ivory");
  });

  /** Every surface the reading-surface rules change, as the page shows it now. */
  const readingSurfaces = (timeline: ReturnType<typeof addBbTimeline>) => [
    effectiveStyle(timeline.column, "background"),
    effectiveStyle(timeline.column, "box-shadow"),
    effectiveStyle(timeline.footerColumn, "background"),
    effectiveStyle(timeline.footerWrapper, "background"),
    effectiveStyle(timeline.scroll, "background"),
    effectiveStyle(timeline.table, "background"),
    effectiveStyle(timeline.fade, "background-image"),
  ];

  it("styles only a timeline panel that carries a layer", () => {
    const first = addBbTimeline();
    const second = addBbTimeline(); // a split or side-chat view's second panel
    const stock = readingSurfaces(second);
    start().apply(snapshot());
    expect(effectiveStyle(first.column, "background")).toBe(fill(0));
    expect(readingSurfaces(second)).toEqual(stock);
  });

  it("leaves the timeline stock for scope new-thread, a disabled background, and no active entry", () => {
    const timeline = addBbTimeline();
    addPanel(ROOT);
    const stock = readingSurfaces(timeline);
    const controller = start();
    for (const settings of [{ scope: "new-thread" as const }, { enabled: false }]) {
      controller.apply(snapshot({ settings }));
      expect(readingSurfaces(timeline), JSON.stringify(settings)).toEqual(stock);
    }
    controller.apply(snapshot({ active: false }));
    expect(readingSurfaces(timeline)).toEqual(stock);
  });

  it("does not style the New thread panel's contents", () => {
    const root = addPanel(ROOT);
    root.innerHTML = '<div class="thread-scrollbar"><div><div class="mx-auto"></div></div></div>';
    const column = root.querySelector(".mx-auto")!;
    const stock = effectiveStyle(column, "background");
    start().apply(snapshot());
    expect(effectiveStyle(column, "background")).toBe(stock);
  });

  // A structural rule about the CSS: every reading-surface rule names the thread marker.
  it("scopes every reading-surface rule to the thread marker", () => {
    start().apply(snapshot({ settings: { glass: 0.5 } }));
    const reading = rulesOf(styleText()).filter((rule) => /color-mix|box-shadow|backdrop-filter|background:/.test(rule.body));
    expect(reading.length).toBeGreaterThanOrEqual(4);
    for (const rule of reading) {
      for (const part of selectorList(rule.selector)) {
        expect(part, rule.body).toContain('[data-gnx-bg-host="thread"]');
      }
    }
  });

  describe("glass", () => {
    const blurOf = (timeline: ReturnType<typeof addBbTimeline>) =>
      [timeline.column, timeline.footerColumn, timeline.scroll, timeline.footerWrapper, timeline.table].map((element) =>
        effectiveStyle(element, "backdrop-filter"),
      );

    it("blurs nothing at glass 0, and the static CSS has no backdrop-filter at all", () => {
      const timeline = addBbTimeline();
      start().apply(snapshot({ settings: { glass: 0 } }));
      expect(blurOf(timeline)).toEqual(["none", "none", "none", "none", "none"]);
      expect(BACKDROP_CSS).not.toContain("backdrop-filter");
    });

    it("adds a blur proportional to glass on both columns only while glass is above 0", () => {
      const timeline = addBbTimeline();
      const controller = start();
      controller.apply(snapshot({ settings: { glass: 0.5 } }));
      expect(blurOf(timeline)).toEqual([blur(0.5), blur(0.5), "none", "none", "none"]);
      controller.apply(snapshot({ settings: { glass: 0 } }));
      expect(blurOf(timeline)).toEqual(["none", "none", "none", "none", "none"]);
    });

    it("never puts a filter on the media", () => {
      const { panel } = addBbTimeline();
      start().apply(snapshot({ settings: { glass: 1 } }));
      for (const element of [layerOf(panel)!, mediaOf(panel)!]) {
        expect(effectiveStyle(element, "filter")).toBe("none");
        expect(effectiveStyle(element, "backdrop-filter")).toBe("none");
      }
      expect(styleText().replace(/backdrop-filter/g, "")).not.toMatch(/\bfilter\s*:/);
    });
  });

  // A rule about the CSS itself: colors come only from the theme.
  it("derives every color from theme variables", () => {
    addBbTimeline();
    start().apply(snapshot({ settings: { glass: 0.7, opacity: 0.5 } }));
    const css = styleText();
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(|\boklch\(|\boklab\(|\blab\(|\bwhite\b/i);
    expect(css).toContain("var(--background)");
    expect(css).toContain("var(--border)");
  });
});

describe("play policy", () => {
  const paused = (host: Element) => (mediaOf(host) as HTMLVideoElement).paused;

  // play = enabled && visible && (!pauseOnBlur || focused) && !reducedMotion
  const table: Array<[boolean, boolean, boolean, boolean]> = [];
  for (const isVisible of [true, false])
    for (const hasFocus of [true, false])
      for (const pauseOnBlur of [true, false])
        for (const reduce of [false, true]) table.push([isVisible, hasFocus, pauseOnBlur, reduce]);

  it.each(table)(
    "visible=%s focused=%s pauseOnBlur=%s reducedMotion=%s",
    (isVisible, hasFocus, pauseOnBlur, reduce) => {
      visibility = isVisible ? "visible" : "hidden";
      focused = hasFocus;
      reducedMotion = reduce;
      const panel = addPanel(ROOT);
      start().apply(snapshot({ settings: { pauseOnBlur } }));
      const expected = isVisible && (!pauseOnBlur || hasFocus) && !reduce;
      expect(paused(panel)).toBe(!expected);
    },
  );

  it("never plays while hidden, even with pauseOnBlur off", () => {
    visibility = "hidden";
    const panel = addPanel(ROOT);
    start().apply(snapshot({ settings: { pauseOnBlur: false } }));
    expect(paused(panel)).toBe(true);
    expect(playSpy).not.toHaveBeenCalled();
  });

  it("plays on the first snapshot, pausing and resuming on visibilitychange", () => {
    const panel = addPanel(ROOT);
    start().apply(snapshot());
    expect(paused(panel)).toBe(false);

    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(paused(panel)).toBe(true);

    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(paused(panel)).toBe(false);
  });

  it("pauses on window blur and resumes on focus when pauseOnBlur is on", () => {
    const panel = addPanel(ROOT);
    start().apply(snapshot());
    focused = false;
    window.dispatchEvent(new Event("blur"));
    expect(paused(panel)).toBe(true);
    focused = true;
    window.dispatchEvent(new Event("focus"));
    expect(paused(panel)).toBe(false);
  });

  it("keeps playing through a blur when pauseOnBlur is off", () => {
    const panel = addPanel(ROOT);
    start().apply(snapshot({ settings: { pauseOnBlur: false } }));
    focused = false;
    window.dispatchEvent(new Event("blur"));
    expect(paused(panel)).toBe(false);
  });

  it("pauses and resumes when the reduced-motion preference changes", () => {
    const panel = addPanel(ROOT);
    start().apply(snapshot());
    expect(paused(panel)).toBe(false);
    setReducedMotion(true);
    expect(paused(panel)).toBe(true);
    setReducedMotion(false);
    expect(paused(panel)).toBe(false);
  });

  it("re-evaluates on every snapshot", () => {
    const panel = addPanel(ROOT);
    const controller = start();
    controller.apply(snapshot({ settings: { pauseOnBlur: true } }));
    focused = false; // no blur event delivered: the next snapshot must still pause it
    controller.apply(snapshot({ settings: { pauseOnBlur: true, opacity: 0.9 } }));
    expect(paused(panel)).toBe(true);
    controller.apply(snapshot({ settings: { pauseOnBlur: false } }));
    expect(paused(panel)).toBe(false);
  });

  it("starts a video that is added to the DOM while the window is hidden paused", async () => {
    visibility = "hidden";
    start().apply(snapshot());
    const panel = addPanel(ROOT);
    await flush();
    expect(paused(panel)).toBe(true);
    expect(playSpy).not.toHaveBeenCalled();
  });

  it("starts a video that arrives with the DOM already playing when conditions allow", async () => {
    start().apply(snapshot());
    const panel = addPanel(TIMELINE);
    await flush();
    expect(paused(panel)).toBe(false);
  });

  it("does not pause an image or throw for it", () => {
    addPanel(ROOT);
    start().apply(snapshot({ kind: "image" }));
    visibility = "hidden";
    expect(() => document.dispatchEvent(new Event("visibilitychange"))).not.toThrow();
    expect(pauseSpy).not.toHaveBeenCalled();
  });

  it("swallows a rejected play() (autoplay refused)", async () => {
    playSpy.mockImplementation(() => Promise.reject(new DOMException("blocked", "NotAllowedError")));
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    addPanel(ROOT);
    start().apply(snapshot());
    await flush();
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe("media errors", () => {
  it("removes the element and warns once; retries only when the snapshot changes", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const panel = addPanel(ROOT);
    const controller = start();
    controller.apply(snapshot());
    const first = mediaOf(panel) as HTMLVideoElement;
    first.dispatchEvent(new Event("error"));
    expect(mediaOf(panel)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(layerOf(panel)).not.toBeNull();

    // An identical snapshot (a focus refetch) does not retry a broken file.
    controller.apply(snapshot());
    expect(mediaOf(panel)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);

    // A changed snapshot does.
    controller.apply(snapshot({ settings: { opacity: 0.8 } }));
    const second = mediaOf(panel);
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    second?.dispatchEvent(new Event("error"));
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("retries at once when a different entry becomes active", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const panel = addPanel(ROOT);
    const controller = start();
    controller.apply(snapshot({ id: A }));
    mediaOf(panel)?.dispatchEvent(new Event("error"));
    controller.apply(snapshot({ id: B }));
    expect(mediaOf(panel)?.getAttribute("src")).toBe(entry("video", B).url);
  });
});

describe("dispose", () => {
  it("leaves no style, layer, marker, or media behind", async () => {
    const root = addPanel(ROOT);
    const timeline = addPanel(TIMELINE);
    const before = document.body.innerHTML;
    const controller = start();
    controller.apply(snapshot({ settings: { halfOnNewThread: true } }));
    expect(layers().length).toBeGreaterThan(0);
    controller.dispose();

    expect(document.querySelector("style[data-gnx-background]")).toBeNull();
    expect(document.querySelector(".gnx-bg-layer")).toBeNull();
    expect(document.querySelector("[data-gnx-bg-host]")).toBeNull();
    expect(document.querySelector("video, img")).toBeNull();
    // The DOM is exactly what it was before the controller existed.
    expect(document.body.innerHTML).toBe(before);
    expect(root.attributes).toHaveLength(1);
    expect(timeline.attributes).toHaveLength(1);
    expect(document.head.children).toHaveLength(0);
  });

  it("stops observing: panels added afterwards stay plain", async () => {
    const controller = start();
    controller.apply(snapshot());
    controller.dispose();
    const panel = addPanel(TIMELINE);
    await flush();
    expect(layerOf(panel)).toBeNull();
  });

  it("ignores apply after dispose and is idempotent", () => {
    const panel = addPanel(ROOT);
    const controller = start();
    controller.dispose();
    controller.dispose();
    controller.apply(snapshot());
    expect(layerOf(panel)).toBeNull();
    expect(document.querySelector("style[data-gnx-background]")).toBeNull();
  });

  it("removes every listener it added (add/remove pairs match)", () => {
    const live = new Map<EventTarget, Map<string, Set<unknown>>>();
    const originalAdd = EventTarget.prototype.addEventListener;
    const originalRemove = EventTarget.prototype.removeEventListener;
    vi.spyOn(EventTarget.prototype, "addEventListener").mockImplementation(function (this: EventTarget, type, listener, options) {
      const byType = live.get(this) ?? new Map<string, Set<unknown>>();
      const set = byType.get(type) ?? new Set();
      set.add(listener);
      byType.set(type, set);
      live.set(this, byType);
      return originalAdd.call(this, type, listener, options);
    });
    vi.spyOn(EventTarget.prototype, "removeEventListener").mockImplementation(function (this: EventTarget, type, listener, options) {
      live.get(this)?.get(type)?.delete(listener);
      return originalRemove.call(this, type, listener, options);
    });

    addPanel(ROOT);
    addPanel(TIMELINE);
    const controller = start();
    controller.apply(snapshot());
    controller.apply(snapshot({ id: B, settings: { opacity: 0.5 } }));
    controller.apply(snapshot({ kind: "image" }));
    controller.apply(snapshot());
    const added = [...live.values()].flatMap((byType) => [...byType.values()].flatMap((set) => [...set]));
    expect(added.length).toBeGreaterThan(0); // the spy saw the controller's listeners
    controller.dispose();

    const leaked = [...live.entries()].flatMap(([target, byType]) =>
      [...byType.entries()].filter(([, set]) => set.size > 0).map(([type]) => `${target.constructor.name}:${type}`),
    );
    expect(leaked).toEqual([]);
    expect(motionListeners.size).toBe(0);
  });

  it("registers listeners for visibilitychange, focus, blur, and reduced motion", () => {
    const documentSpy = vi.spyOn(document, "addEventListener");
    const windowSpy = vi.spyOn(window, "addEventListener");
    start();
    expect(documentSpy.mock.calls.map((call) => call[0])).toContain("visibilitychange");
    expect(windowSpy.mock.calls.map((call) => call[0])).toEqual(expect.arrayContaining(["focus", "blur"]));
    expect(motionListeners.size).toBe(1);
  });
});

describe("hot path", () => {
  it("does no document queries for DOM changes that cannot involve a panel", async () => {
    addPanel(ROOT);
    start().apply(snapshot());
    const queryAll = vi.spyOn(document, "querySelectorAll");
    const query = vi.spyOn(document, "querySelector");

    // Typing and streaming look like this: nodes added and removed in a subtree.
    const panel = document.getElementById(ROOT) as HTMLElement;
    for (let index = 0; index < 50; index += 1) {
      const row = document.createElement("div");
      row.innerHTML = "<p>hello <b>world</b></p>";
      panel.append(row);
      row.remove();
    }
    await flush();
    expect(queryAll).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it("does nothing at all while no background is wanted", async () => {
    start().apply(snapshot({ active: false }));
    const queryAll = vi.spyOn(document, "querySelectorAll");
    addPanel(ROOT);
    addPanel(TIMELINE);
    await flush();
    expect(queryAll).not.toHaveBeenCalled();
    expect(layers()).toHaveLength(0);
  });
});
