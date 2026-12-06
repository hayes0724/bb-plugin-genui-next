// The framework-free DOM controller for the background layers. No React and no
// SDK imports, so it runs in jsdom tests.
//
// Hot-path rules (the anti-goals): the media element is a plain <video> or
// <img> that the GPU decodes; there is no canvas, no CSS filter on the media,
// and no per-frame JavaScript. The MutationObserver callback only looks at the
// nodes a mutation added (fast `#id` lookups) and does nothing at all while no
// background is wanted, so typing and streaming cost it next to nothing.
import {
  backgroundStateSchema,
  type MediaInfo,
  type Settings,
  type BackgroundState,
} from "./model";

export interface Backdrop {
  /** Feeds a snapshot: reconciles the layers and applies the play policy. */
  apply(snapshot: BackgroundState): void;
  /** Removes every layer, marker, style, observer, and listener. */
  dispose(): void;
}

const ROOT_PANEL_ID = "root-compose-main-panel";
const TIMELINE_PANEL_ID = "thread-detail-timeline-panel";
// Attribute selectors, not `#id`: a split or side-chat view can render the
// timeline panel's id more than once, and `[id="…"]` is the form that matches
// every element however the id is duplicated.
const ROOT_PANEL_SELECTOR = `[id="${ROOT_PANEL_ID}"]`;
const TIMELINE_PANEL_SELECTOR = `[id="${TIMELINE_PANEL_ID}"]`;

const STYLE_ATTRIBUTE = "data-gnx-background";
/** Marks a panel that carries a layer; the CSS keys on it. */
const HOST_ATTRIBUTE = "data-gnx-bg-host";
const HALF_ATTRIBUTE = "data-gnx-half";
const LAYER_CLASS = "gnx-bg-layer";
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

type HostKind = "new-thread" | "thread";

/** Layer and host-panel rules. Colors come only from theme variables. */
const LAYER_CSS = `
[${HOST_ATTRIBUTE}] { position: relative; isolation: isolate; }
.${LAYER_CLASS} {
  position: absolute; inset: 0; z-index: -1; overflow: hidden;
  pointer-events: none; opacity: var(--gnx-bg-opacity, 1);
}
.${LAYER_CLASS} > video, .${LAYER_CLASS} > img {
  display: block; width: 100%; height: 100%;
  object-fit: var(--gnx-bg-fit, cover);
}
/* The thread's top bar lives inside the panel and is only 92% opaque, so the
   layer starts below it and the bar stays as solid as stock BB. The variable is
   BB's own; without it the layer simply fills the panel. */
[${HOST_ATTRIBUTE}="thread"] > .${LAYER_CLASS} { top: var(--bb-app-chrome-row-height, 0px); }
[${HOST_ATTRIBUTE}="new-thread"] > .${LAYER_CLASS}[${HALF_ATTRIBUTE}] {
  -webkit-mask-image: linear-gradient(to bottom, black 0%, black 35%, transparent 55%);
  mask-image: linear-gradient(to bottom, black 0%, black 35%, transparent 55%);
}
`;

/**
 * The reading surface, lifted from aura's READING_SURFACE and keyed on the
 * marker, so it styles only a timeline panel that carries a layer: a second
 * panel in a split view, scope `new-thread`, and a disabled background all
 * stay stock BB. BB 0.48 already paints the scroll area transparent; that rule
 * stays for older markup. The footer wrapper is the one opaque surface that
 * would hide the media beside the composer.
 *
 * The columns are painted here because they are transparent in BB, and the
 * layer sits behind everything. With `glass` 0 the fill is exactly the theme's
 * `--background`, so text contrast is that of stock BB.
 */
const THREAD = `[${HOST_ATTRIBUTE}="thread"]`;
const READING_COLUMNS = `${THREAD} .thread-scrollbar > div > .mx-auto,
${THREAD} [data-scroll-footer] > .bg-background > .mx-auto`;

const READING_SURFACE_CSS = `
${THREAD} .thread-scrollbar,
${THREAD} [data-scroll-footer] > .bg-background { background: transparent; }
/* BB fades scrolled content into the footer with a gradient that ends in
   --background. Over the media it would show as a band across the margins. */
${THREAD} [data-scroll-footer] [class*="bg-gradient"] { background-image: none; }
${READING_COLUMNS} {
  background: color-mix(in oklab, var(--background) calc(100% - var(--gnx-bg-glass, 0) * 45%), transparent);
  box-shadow: 0 0 0 1px var(--border);
}
${THREAD} [data-markdown-preview] :is(table, .tableWrapper, [class*="overflow-x-auto"], [class*="overflow-auto"]) {
  background: var(--background);
}
`;

export const BACKDROP_CSS = `${LAYER_CSS}${READING_SURFACE_CSS}`;

/**
 * The settings reach the CSS as variables on the host panel. They cannot live
 * on the layer: the reading column is not a descendant of it, so it would
 * never inherit them. The blur exists only while glass is on: even a zero blur
 * can promote a tall scrolling column to its own compositor surface.
 */
function dynamicCss(settings: Settings): string {
  const variables = `[${HOST_ATTRIBUTE}] { --gnx-bg-opacity: ${settings.opacity}; --gnx-bg-fit: ${settings.fit}; --gnx-bg-glass: ${settings.glass}; }`;
  if (settings.glass <= 0) return variables;
  return `${variables}
${READING_COLUMNS} { backdrop-filter: blur(calc(var(--gnx-bg-glass) * 16px)); }`;
}

interface Mount {
  host: HTMLElement;
  kind: HostKind;
  layer: HTMLDivElement;
  media: HTMLVideoElement | HTMLImageElement | null;
  /** Removes the media element's error listener. */
  detachMedia: (() => void) | null;
  /** The url that failed to load; not retried until the snapshot changes. */
  failedUrl: string | null;
}

const ignore = () => {};

function isElement(node: Node): node is Element {
  return node.nodeType === 1;
}

/** True when this added element is, or holds, one of the two target panels. */
function bringsPanel(element: Element): boolean {
  return (
    element.id === ROOT_PANEL_ID ||
    element.id === TIMELINE_PANEL_ID ||
    element.querySelector(`#${ROOT_PANEL_ID}`) !== null ||
    element.querySelector(`#${TIMELINE_PANEL_ID}`) !== null
  );
}

function isPanelId(id: string | null): boolean {
  return id === ROOT_PANEL_ID || id === TIMELINE_PANEL_ID;
}

export function createBackdrop(): Backdrop {
  let disposed = false;
  let settings: Settings | null = null;
  let active: MediaInfo | null = null;
  let lastSignature = "";
  let lastCss = "";
  let warnedInvalid = false;
  const mounts = new Map<HTMLElement, Mount>();

  const style = document.createElement("style");
  style.setAttribute(STYLE_ATTRIBUTE, "");
  style.textContent = BACKDROP_CSS;
  lastCss = BACKDROP_CSS;
  document.head.append(style);

  /** A background is wanted only with a master switch on and an active entry. */
  const wanted = () => settings !== null && settings.enabled && active !== null;

  // ---- Media ---------------------------------------------------------------

  function releaseMedia(mount: Mount): void {
    const { media } = mount;
    mount.detachMedia?.();
    mount.detachMedia = null;
    mount.media = null;
    if (media === null) return;
    if (media instanceof HTMLVideoElement) {
      // Free the decoder: a detached element that still holds its source keeps
      // its pipeline alive until it is garbage collected.
      try {
        media.pause();
        media.removeAttribute("src");
        media.load();
      } catch {
        // Nothing to release.
      }
    }
    media.remove();
  }

  function createMedia(mount: Mount, entry: MediaInfo): void {
    let media: HTMLVideoElement | HTMLImageElement;
    if (entry.kind === "video") {
      const video = document.createElement("video");
      // No `autoplay`: the play policy decides, so a hidden window never decodes.
      video.muted = true;
      video.defaultMuted = true;
      video.loop = true;
      video.setAttribute("muted", "");
      video.setAttribute("loop", "");
      video.setAttribute("playsinline", "");
      video.setAttribute("preload", "auto");
      video.setAttribute("disablepictureinpicture", "");
      video.setAttribute("disableremoteplayback", "");
      media = video;
    } else {
      const image = document.createElement("img");
      image.setAttribute("decoding", "async");
      image.setAttribute("alt", "");
      media = image;
    }
    const onError = () => {
      console.warn(
        "[genui-next] The background media failed to load; it will be retried when the background changes.",
      );
      mount.failedUrl = entry.url;
      releaseMedia(mount);
    };
    media.addEventListener("error", onError);
    mount.detachMedia = () => media.removeEventListener("error", onError);
    mount.media = media;
    media.setAttribute("src", entry.url);
    mount.layer.append(media);
  }

  function syncMedia(mount: Mount, entry: MediaInfo): void {
    const wantsVideo = entry.kind === "video";
    if (mount.media !== null && (mount.media instanceof HTMLVideoElement) !== wantsVideo) {
      releaseMedia(mount);
    }
    if (mount.media === null) {
      if (mount.failedUrl === entry.url) return;
      createMedia(mount, entry);
      return;
    }
    // The same element is reused when the active entry changes: swap its source.
    if (mount.media.getAttribute("src") !== entry.url) {
      mount.failedUrl = null;
      mount.media.setAttribute("src", entry.url);
    }
  }

  // ---- Play policy -----------------------------------------------------------

  const motion =
    typeof window.matchMedia === "function"
      ? window.matchMedia(REDUCED_MOTION_QUERY)
      : null;

  function shouldPlay(): boolean {
    if (settings === null || !settings.enabled) return false;
    if (document.visibilityState !== "visible") return false;
    if (settings.pauseOnBlur && !document.hasFocus()) return false;
    return !(motion?.matches ?? false);
  }

  /** Plays or pauses every video. A paused video keeps showing its frame. */
  function applyPlayPolicy(): void {
    const play = shouldPlay();
    for (const { media } of mounts.values()) {
      if (!(media instanceof HTMLVideoElement)) continue;
      if (play) {
        if (media.paused) Promise.resolve(media.play()).catch(ignore);
      } else if (!media.paused) {
        media.pause();
      }
    }
  }

  // ---- Layers ----------------------------------------------------------------

  function unmount(mount: Mount): void {
    releaseMedia(mount);
    mount.layer.remove();
    mount.host.removeAttribute(HOST_ATTRIBUTE);
    mounts.delete(mount.host);
  }

  function mountLayer(host: HTMLElement, kind: HostKind): Mount {
    const layer = document.createElement("div");
    layer.className = LAYER_CLASS;
    layer.setAttribute("aria-hidden", "true");
    const mount: Mount = {
      host,
      kind,
      layer,
      media: null,
      detachMedia: null,
      failedUrl: null,
    };
    host.setAttribute(HOST_ATTRIBUTE, kind);
    host.prepend(layer);
    mounts.set(host, mount);
    return mount;
  }

  /**
   * A layer is the first child of every New thread panel and of the first
   * timeline panel in document order only, so at most one thread video decodes
   * at a time. Layers go from elements that no longer match or are gone.
   */
  function reconcile(): void {
    const targets = new Map<HTMLElement, HostKind>();
    if (settings !== null && active !== null && settings.enabled) {
      for (const panel of document.querySelectorAll<HTMLElement>(ROOT_PANEL_SELECTOR)) {
        targets.set(panel, "new-thread");
      }
      if (settings.scope === "all") {
        const first = document.querySelector<HTMLElement>(TIMELINE_PANEL_SELECTOR);
        if (first !== null) targets.set(first, "thread");
      }
    }

    for (const mount of [...mounts.values()]) {
      if (targets.get(mount.host) !== mount.kind || !mount.host.isConnected) {
        unmount(mount);
      }
    }
    if (settings === null || active === null) return;
    for (const [host, kind] of targets) {
      const mount = mounts.get(host) ?? mountLayer(host, kind);
      if (mount.layer.parentNode !== host) host.prepend(mount.layer);
      if (kind === "new-thread" && settings.halfOnNewThread) {
        mount.layer.setAttribute(HALF_ATTRIBUTE, "");
      } else {
        mount.layer.removeAttribute(HALF_ATTRIBUTE);
      }
      syncMedia(mount, active);
    }
  }

  // ---- Observation -------------------------------------------------------------

  function isRelevant(record: MutationRecord): boolean {
    if (record.type === "attributes") {
      const target = record.target as Element;
      return isPanelId(target.id) || isPanelId(record.oldValue);
    }
    for (const node of record.addedNodes) {
      if (isElement(node) && bringsPanel(node)) return true;
    }
    return false;
  }

  const observer = new MutationObserver((records) => {
    if (disposed || !wanted()) return;
    let relevant = false;
    // A removed panel takes its layer with it; a removed layer must come back.
    for (const mount of mounts.values()) {
      if (!mount.host.isConnected || mount.layer.parentNode !== mount.host) {
        relevant = true;
        break;
      }
    }
    if (!relevant) relevant = records.some(isRelevant);
    if (!relevant) return;
    reconcile();
    applyPlayPolicy();
  });
  observer.observe(document.body ?? document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["id"],
    attributeOldValue: true,
  });

  // ---- Listeners -----------------------------------------------------------------

  const onPolicyEvent = () => {
    if (!disposed) applyPlayPolicy();
  };
  document.addEventListener("visibilitychange", onPolicyEvent);
  window.addEventListener("focus", onPolicyEvent);
  window.addEventListener("blur", onPolicyEvent);
  motion?.addEventListener("change", onPolicyEvent);

  // ---- API -------------------------------------------------------------------------

  function apply(input: BackgroundState): void {
    if (disposed) return;
    const parsed = backgroundStateSchema.safeParse(input);
    if (!parsed.success) {
      if (!warnedInvalid) {
        warnedInvalid = true;
        console.warn("[genui-next] Ignored a background snapshot that did not match its schema.");
      }
      return;
    }
    const snapshot = parsed.data;
    settings = snapshot.settings;
    active =
      snapshot.library.find((entry) => entry.id === snapshot.activeId) ?? null;

    // A failed element is retried on the next snapshot that differs.
    const signature = JSON.stringify([snapshot.settings, active]);
    if (signature !== lastSignature) {
      lastSignature = signature;
      for (const mount of mounts.values()) mount.failedUrl = null;
    }

    const css = `${BACKDROP_CSS}\n${dynamicCss(settings)}`;
    if (css !== lastCss) {
      style.textContent = css;
      lastCss = css;
    }

    reconcile();
    applyPlayPolicy();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    observer.disconnect();
    document.removeEventListener("visibilitychange", onPolicyEvent);
    window.removeEventListener("focus", onPolicyEvent);
    window.removeEventListener("blur", onPolicyEvent);
    motion?.removeEventListener("change", onPolicyEvent);
    for (const mount of [...mounts.values()]) unmount(mount);
    style.remove();
  }

  return { apply, dispose };
}
