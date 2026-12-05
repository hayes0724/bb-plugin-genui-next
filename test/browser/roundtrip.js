// Live check that turning the plugin on and off leaves nothing of it behind.
// It asserts what GenUI Next owns, not the whole page: BB loads chunks lazily
// and other plugins mount late, so a whole-document comparison is not stable.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     step: "baseline" | "control" | "enabled" | "disabled",
//     path: "/" or a thread route such as "/projects/<p>/threads/<t>",
//     mediaId: "<id of the active background entry>",   // enabled positive control
//     mediaKind: "video" | "image",                     // its kind, required for enabled
//     timeoutMs: 25000,                                  // per wait, optional
//   };
//
// The caller keeps one page open and toggles the plugin between runs:
//
//   bb plugin disable genui-next   → step "baseline" (loads `path` fresh)
//                                  → step "control"  (no toggle: host churn)
//   bb plugin enable genui-next    → step "enabled"
//   bb plugin disable genui-next   → step "disabled" (the live teardown)
//   (enabled/disabled may repeat on the same page)
//
// Only "baseline" navigates. Its capture is kept on the page and later steps
// compare against it. Every step returns
// { probe, step, pass, failures: [{ check, expected, actual }], owned, ... }.
//
// Owned effects: elements with a `gnx-` class or `data-gnx` attribute, the
// plugin's <style data-gnx-*> elements, inline `--gnx-*` custom properties,
// background media, window/document listeners whose handler lives in the
// plugin bundle (found through CDP), decoration of a newly added panel (the
// MutationObserver), and a background refetch on window focus. BB surfaces
// are compared by computed style on stable hooks. The listener check covers
// window and document; a media-query listener cannot be enumerated here and
// is covered by the backdrop's unit tests.
//
// Guards against passing for the wrong reason: the baseline requires the
// route's BB hooks; `enabled` requires the expected entry as the expected
// element (`mediaKind`), and for a video two samples that show it decoding,
// playing and producing frames; and the plugin bundle identified while enabled is kept on the page,
// so a `disabled` step fails if it can no longer attribute listeners to it.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null) throw new Error("Prefix the script with const PARAMS = { step, path, mediaId };");
const STEP = PARAMS.step;
if (!["baseline", "control", "enabled", "disabled"].includes(STEP)) throw new Error(`PARAMS.step must be baseline, control, enabled or disabled, not ${STEP}`);
const PATH = PARAMS.path ?? "/";
const MEDIA_KIND = PARAMS.mediaKind;
if (STEP === "enabled" && MEDIA_KIND !== "video" && MEDIA_KIND !== "image") {
  throw new Error(`PARAMS.mediaKind must be "video" or "image" for the enabled step, not ${MEDIA_KIND}`);
}
const TIMEOUT_MS = PARAMS.timeoutMs ?? 25000;
const SETTLE_MS = 1500;
const MARKER = "data-gnx-background"; // only the plugin bundle contains it
const PLUGIN_HTTP = "/api/v1/plugins/genui-next/";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");
const failures = [];
const expect = (check, ok, expected, actual) => {
  if (!ok) failures.push({ check, expected, actual });
  return ok;
};
const surface = PATH === "/" ? "[id=\"root-compose-main-panel\"]" : "[id=\"thread-detail-timeline-panel\"]";
// BB surfaces compared by computed style. The route's required hooks must all
// render before the baseline is taken, so a missing hook cannot drop out of
// both captures unnoticed.
const HOOKS = {
  html: "html",
  body: "body",
  newThreadPanel: "[id=\"root-compose-main-panel\"]:not([data-roundtrip-probe])",
  threadPanel: "[id=\"thread-detail-timeline-panel\"]",
  readingColumn: "[id=\"thread-detail-timeline-panel\"] .thread-scrollbar > div > .mx-auto",
  footerColumn: "[id=\"thread-detail-timeline-panel\"] [data-scroll-footer] > .bg-background > .mx-auto",
  composer: "[data-app-composer]",
};
const REQUIRED_HOOKS = PATH === "/"
  ? ["html", "body", "newThreadPanel", "composer"]
  : ["html", "body", "threadPanel", "readingColumn", "footerColumn", "composer"];

/** Polls `predicate` in the page until it is true or the deadline passes. */
async function waitInPage(check, predicate, arg) {
  const started = Date.now();
  for (;;) {
    if (await page.evaluate(predicate, arg)) return { ok: true, tookMs: Date.now() - started };
    if (Date.now() - started > TIMEOUT_MS) {
      expect(check, false, `within ${TIMEOUT_MS} ms`, "timed out");
      return { ok: false, tookMs: Date.now() - started };
    }
    await sleep(200);
  }
}

// ---- Reach the phase ----------------------------------------------------------
const phase = {};
if (STEP === "baseline") {
  await page.goto(BASE + PATH);
  phase.surface = await waitInPage("surface renders", (selector) => document.querySelector(selector) !== null, surface);
  phase.hooks = await waitInPage(
    `baseline: the route's BB hooks render (${REQUIRED_HOOKS.join(", ")})`,
    (selectors) => selectors.every((selector) => document.querySelector(selector) !== null),
    REQUIRED_HOOKS.map((name) => HOOKS[name]),
  );
  await sleep(SETTLE_MS * 2);
} else if (STEP === "enabled") {
  // The expected entry, as the expected element: a WebM fixture must mount as
  // a <video>, so an <img> carrying the same id is not the positive control.
  phase.mount = await waitInPage(
    "enabled: background layer with the expected media mounts",
    ([selector, mediaId, tag]) => {
      const media = document.querySelector(`${selector} .gnx-bg-layer ${tag}`);
      return media !== null && (mediaId === undefined || (media.getAttribute("src") ?? "").includes(mediaId));
    },
    [surface, PARAMS.mediaId, MEDIA_KIND === "video" ? "video" : "img"],
  );
  await sleep(SETTLE_MS);
  // A mounted but stalled video (readyState 0, paused) is not a working
  // background: the clip must decode and keep producing frames. A short clip
  // loops, so its time may wrap between samples; the decoded-frame count only
  // grows while it plays.
  const sample = () =>
    page.evaluate((selector) => {
      const video = document.querySelector(`${selector} .gnx-bg-layer video`);
      return video === null
        ? null
        : { readyState: video.readyState, paused: video.paused, time: video.currentTime, frames: video.getVideoPlaybackQuality().totalVideoFrames };
    }, surface);
  if (MEDIA_KIND === "video") {
    // Both samples must exist: a missing video is a failure, never a skip.
    const first = await sample();
    await sleep(800);
    const second = await sample();
    phase.playback = { first, second };
    expect("enabled: background video decodes (readyState >= 2)", (second?.readyState ?? 0) >= 2, ">= 2", second?.readyState ?? null);
    expect(
      "enabled: background video plays (time moves and frames are decoded)",
      first !== null && second !== null && !second.paused && second.time !== first.time && second.frames > first.frames,
      "playing, time moving, frame count growing",
      phase.playback,
    );
  }
} else if (STEP === "disabled") {
  phase.unmount = await waitInPage("disabled: every owned element goes", () =>
    document.querySelector(".gnx-bg-layer, [data-gnx-bg-host], style[data-gnx-background]") === null,
  );
  // Stay absent across a short window, so a late remount is caught.
  await sleep(SETTLE_MS);
} else {
  await sleep(SETTLE_MS);
}

// ---- Owned DOM and styles -------------------------------------------------------
const owned = await page.evaluate(() => {
  const all = [...document.querySelectorAll("*")];
  const describe = (element) =>
    element.tagName.toLowerCase() + (element.id ? `#${element.id}` : "") +
    [...element.attributes].filter((a) => a.name.startsWith("data-gnx")).map((a) => `[${a.name}]`).join("");
  const classed = all.filter((element) => [...element.classList].some((token) => token.startsWith("gnx-")));
  const attributed = all.filter((element) => [...element.attributes].some((a) => a.name.startsWith("data-gnx")));
  const styles = [...document.querySelectorAll("style, link[rel=stylesheet]")].filter((element) =>
    [...element.attributes].some((a) => a.name.startsWith("data-gnx")),
  );
  const inlineVariables = all.filter((element) => {
    const style = element.getAttribute("style");
    return style !== null && /--gnx-/.test(style);
  });
  const rootVariables = ["--gnx-bg-opacity", "--gnx-bg-fit", "--gnx-bg-glass"].filter(
    (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() !== "" ||
      getComputedStyle(document.body).getPropertyValue(name).trim() !== "",
  );
  const media = [...document.querySelectorAll("video, img")].filter(
    (element) => element.closest(".gnx-bg-layer") !== null || (element.getAttribute("src") ?? "").includes("/plugins/genui-next/http/background/media"),
  );
  return {
    classed: classed.map(describe),
    attributed: attributed.map(describe),
    styles: styles.map(describe),
    inlineVariables: inlineVariables.map(describe),
    rootVariables,
    media: media.map((element) => ({
      tag: element.tagName.toLowerCase(),
      src: (element.getAttribute("src") ?? "").replace(/^.*\?/, "?"),
      readyState: element.readyState ?? null,
      paused: element.paused ?? null,
    })),
  };
});

// ---- Listeners attributed to the plugin bundle -----------------------------------
const cdp = await page.createCDPSession();
const scripts = new Map();
cdp.on("Debugger.scriptParsed", (event) => scripts.set(event.scriptId, event.url));
await cdp.send("Debugger.enable");
await sleep(300); // scriptParsed replays every script already loaded
const pluginUrls = new Set();
for (const [scriptId, url] of scripts) {
  if (!/plugin-app-assets\/.+\.js(\?|$)/.test(url) || pluginUrls.has(url)) continue;
  const { scriptSource } = await cdp.send("Debugger.getScriptSource", { scriptId });
  if (scriptSource.includes(MARKER)) pluginUrls.add(url);
}
// The bundle identity found while enabled is kept on the page. A later step
// must still see those scripts, or "no plugin listeners" could only mean the
// attribution was lost.
const knownBundles = await page.evaluate(() => window.__gnxRoundtripBundles ?? []);
const parsedUrls = new Set(scripts.values());
const lostBundles = knownBundles.filter((url) => !parsedUrls.has(url));
for (const url of knownBundles) pluginUrls.add(url);
if (STEP === "enabled") {
  await page.evaluate((urls) => { window.__gnxRoundtripBundles = urls; }, [...pluginUrls]);
}
const listenersOf = async (expression) => {
  const { result } = await cdp.send("Runtime.evaluate", { expression });
  const { listeners } = await cdp.send("DOMDebugger.getEventListeners", { objectId: result.objectId });
  await cdp.send("Runtime.releaseObject", { objectId: result.objectId });
  return listeners;
};
const listenerReport = {};
for (const target of ["window", "document"]) {
  const listeners = await listenersOf(target);
  const mine = listeners.filter((listener) => pluginUrls.has(scripts.get(listener.scriptId)));
  listenerReport[target] = {
    total: listeners.length,
    plugin: mine.map((listener) => `${listener.type}@${(scripts.get(listener.scriptId) ?? "").split("/").slice(-2).join("/")}:${listener.lineNumber}`),
  };
}
await cdp.send("Debugger.disable");
await cdp.detach();
const pluginListenerCount = listenerReport.window.plugin.length + listenerReport.document.plugin.length;

// ---- MutationObserver: does a new panel get decorated? ----------------------------
// Every New thread panel gets a layer (only the first timeline panel does), so
// an added New thread panel is the probe on any route.
const observer = await page.evaluate(async () => {
  const stray = document.createElement("div");
  stray.id = "root-compose-main-panel";
  stray.setAttribute("data-roundtrip-probe", "");
  document.body.append(stray);
  const started = performance.now();
  while (performance.now() - started < 1500 && stray.querySelector(".gnx-bg-layer") === null) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const decorated = stray.querySelector(".gnx-bg-layer") !== null;
  stray.remove();
  return { strayPanelDecorated: decorated };
});

// ---- Focus refetch: does a window focus reach the plugin's server? -----------------
// The overlay refetches on focus at most every 2 s; wait that out first.
const requests = [];
const onRequest = (request) => {
  if (request.url().includes(PLUGIN_HTTP)) requests.push(request.url().split(PLUGIN_HTTP)[1]);
};
await sleep(2200);
page.on("request", onRequest);
await page.emulateFocusedPage(false);
await sleep(200);
await page.emulateFocusedPage(true);
await page.evaluate(() => window.dispatchEvent(new Event("focus")));
await sleep(1200);
page.off("request", onRequest);
const focusRefetches = requests.filter((url) => url.startsWith("rpc/background.get"));

// ---- BB surfaces by computed style on stable hooks ---------------------------------
const surfaces = await page.evaluate((hooks) => {
  const properties = ["background-color", "background-image", "backdrop-filter", "position", "isolation", "z-index", "opacity", "color"];
  const out = {};
  for (const [name, selector] of Object.entries(hooks)) {
    const element = document.querySelector(selector);
    if (element === null) continue;
    const style = getComputedStyle(element);
    out[name] = Object.fromEntries(properties.map((property) => [property, style.getPropertyValue(property)]));
  }
  return out;
}, HOOKS);

// ---- Diagnostics: kept, never asserted ------------------------------------------
const diagnostics = await page.evaluate(async (selector) => {
  const panel = document.querySelector(selector);
  const html = panel?.outerHTML ?? "";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(html));
  return {
    surfaceHtmlHash: [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 16),
    headChildren: [...document.head.children].map(
      (element) => element.tagName.toLowerCase() + ((element.getAttribute("href") || element.getAttribute("src") || "").replace(/\?.*/, "").split("/").slice(-2).join("/")),
    ),
  };
}, surface);

const capture = {
  owned,
  pluginListeners: listenerReport,
  pluginBundles: [...pluginUrls].map((url) => url.replace(/\?.*/, "").split("/").slice(-2).join("/")),
  observer,
  focusRefetches: focusRefetches.length,
  surfaces,
};

// ---- Assertions -------------------------------------------------------------------
const ownedCount = (o) => o.classed.length + o.attributed.length + o.styles.length + o.inlineVariables.length + o.rootVariables.length + o.media.length;
if (STEP === "enabled") {
  // Positive controls: each check below must be able to see the plugin.
  expect("enabled: owned style element", owned.styles.length > 0, "> 0", owned.styles);
  expect("enabled: host attribute on the surface", owned.attributed.some((d) => d.includes("[data-gnx-bg-host]")), "a [data-gnx-bg-host]", owned.attributed);
  expect("enabled: background media", owned.media.length > 0, "> 0", owned.media);
  expect("enabled: plugin bundle found", pluginUrls.size > 0, "> 0 bundles with the marker", pluginUrls.size);
  expect("enabled: plugin listeners attributed", pluginListenerCount > 0, "> 0", listenerReport);
  expect("enabled: observer decorates a new panel", observer.strayPanelDecorated, true, observer.strayPanelDecorated);
  expect("enabled: focus refetches the background", focusRefetches.length > 0, "> 0 background.get", requests);
} else {
  // Baseline, control and disabled: nothing owned is present.
  expect("no owned elements, styles, variables or media", ownedCount(owned) === 0, 0, owned);
  expect("plugin bundle from the enabled phase still attributable", lostBundles.length === 0, "every known bundle parsed", lostBundles);
  if (STEP === "disabled") {
    expect("disabled: a bundle identity from an enabled phase exists", knownBundles.length > 0, "> 0 (run an enabled step first)", knownBundles.length);
  }
  expect("no plugin listeners", pluginListenerCount === 0, 0, listenerReport);
  expect("observer does not decorate a new panel", !observer.strayPanelDecorated, false, observer.strayPanelDecorated);
  expect("focus does not reach the plugin", focusRefetches.length === 0, 0, requests);
}

if (STEP === "baseline") {
  await page.evaluate((value) => { window.__gnxRoundtripBaseline = value; }, { surfaces, diagnostics });
} else {
  const baseline = await page.evaluate(() => window.__gnxRoundtripBaseline ?? null);
  if (!expect("a baseline capture exists on this page", baseline !== null, "run step baseline first", null)) {
    // Nothing to compare against.
  } else if (STEP !== "enabled") {
    for (const [name, values] of Object.entries(baseline.surfaces)) {
      const now = surfaces[name];
      expect(`surface ${name} present as at baseline`, now !== undefined, "present", "missing");
      if (now === undefined) continue;
      for (const [property, value] of Object.entries(values)) {
        if (now[property] !== value) {
          expect(`surface ${name} ${property} equals baseline`, false, value, now[property]);
        }
      }
    }
    for (const name of Object.keys(surfaces)) {
      expect(`surface ${name} was present at baseline`, name in baseline.surfaces, "absent", "present");
    }
    const before = [...baseline.diagnostics.headChildren];
    const extra = diagnostics.headChildren.filter((entry) => {
      const index = before.indexOf(entry);
      if (index < 0) return true;
      before.splice(index, 1);
      return false;
    });
    diagnostics.headOnlyNow = extra;
    diagnostics.headOnlyAtBaseline = before;
    diagnostics.surfaceHashEqualsBaseline = diagnostics.surfaceHtmlHash === baseline.diagnostics.surfaceHtmlHash;
  }
}
diagnostics.headChildren = diagnostics.headChildren.length;

JSON.stringify(
  { probe: "roundtrip", step: STEP, path: PATH, pass: failures.length === 0, failures, phase, ...capture, diagnostics },
  null,
  1,
);
