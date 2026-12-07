// Live check of a theme package's first install, as a person sees it.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     step: "visible" | "disclosure",
//     // visible:
//     path: "/projects/<p>/threads/<t>",   // the thread to look at
//     since: <epoch ms>,                    // when the install was confirmed (the runner's clock, same host)
//     canvas: { light, dark },              // the palette's --canvas in each mode (non-empty)
//     background: true | false,             // whether the preset's background must show (engine running) or must not
//     gateMs: 15000,                        // the visible-preset gate, measured from `since`
//     timeoutMs: 30000,                     // how long to keep looking, measured from `since` (never less than the gate),
//                                           // so a late result is still timed; disclosure measures it from its navigation
//     // disclosure:
//     pluginId: "<theme plugin id>",
//     status: "<the section's headline>",
//     says: ["<text>"…], saysNot: ["<text>"…],
//     link: true | false,                   // whether "Get GenUI Next" shows
//   };
//
// visible navigates to `path` and polls the page. Colours count as applied
// when the root's computed --canvas equals the palette's value for the
// current mode. The background counts when the thread panel's engine layer
// holds an image or video that is painted: an image that has loaded and
// decoded (Chromium paints an async-decoded image only once it has), or a
// video with a frame, and then two animation frames. Each is timed from
// `since`. With `background: false` (engine absent), the layer must still hold
// no image or video a settle after the colours apply.
//
// disclosure opens the theme's settings page and polls its install section
// (data-gnx-theme-install) until the headline is `status` or the timeout
// passes, then checks the last read.
//
// A navigation that does not answer in time fails its step, named.
//
// Every step returns { probe, step, pass, failures: [{ check, expected, actual }], timings, … }.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null) throw new Error("Prefix the script with const PARAMS = { step, … };");
const STEP = PARAMS.step;
if (!["visible", "disclosure"].includes(STEP)) throw new Error(`PARAMS.step must be visible or disclosure, not ${STEP}`);
const positive = (name, value) => {
  if (value !== undefined && !(typeof value === "number" && Number.isFinite(value) && value > 0)) throw new Error(`PARAMS.${name} must be a positive number, not ${JSON.stringify(value)}`);
};
positive("timeoutMs", PARAMS.timeoutMs);
positive("gateMs", PARAMS.gateMs);
const TIMEOUT_MS = PARAMS.timeoutMs ?? 30000;
const SETTLE_MS = 2000;
const POLL_MS = 100;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");
const failures = [];
const expect = (check, ok, expected, actual) => {
  if (!ok) failures.push({ check, expected, actual });
  return ok;
};
const timings = {};
const observed = {};
// Navigates within `ms` (timed by the clock, not `sleep`): { loaded: true }, or { loaded: false, why }
// when the navigation fails or does not answer in time. A failure after the deadline is caught too.
const navigate = async (url, ms) => {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ loaded: false, why: "no answer by the timeout" }), Math.max(0, ms)); });
  const done = page.goto(url).then(
    () => ({ loaded: true }),
    (error) => ({ loaded: false, why: `navigation failed: ${error?.message ?? String(error)}` }),
  );
  try {
    return await Promise.race([done, late]);
  } finally {
    clearTimeout(timer);
  }
};

if (STEP === "visible") {
  const { path, since, canvas, background } = PARAMS;
  const gateMs = PARAMS.gateMs ?? 15000;
  if (typeof path !== "string" || typeof since !== "number" || typeof canvas !== "object" || canvas === null || typeof background !== "boolean") {
    throw new Error("visible needs PARAMS.path, since, canvas and background");
  }
  // An unset custom property computes to "", so an empty value would count as applied with nothing applied.
  for (const mode of ["light", "dark"]) {
    if (typeof canvas[mode] !== "string" || canvas[mode].trim() === "") throw new Error(`PARAMS.canvas.${mode} must be a non-empty string`);
  }
  const deadline = since + Math.max(gateMs, TIMEOUT_MS);
  timings.colours = null;
  timings.background = null;
  const navigation = await navigate(BASE + path, deadline - Date.now());
  timings.navigated = Date.now() - since;
  const read = () =>
    page.evaluate(async () => {
      const root = document.documentElement;
      const mode = root.classList.contains("dark") ? "dark" : "light";
      const layer = document.querySelector('[id="thread-detail-timeline-panel"] .gnx-bg-layer');
      const media = layer?.querySelector("img, video") ?? null;
      const loaded = media !== null && (media.tagName === "VIDEO" ? media.readyState >= 2 : media.complete && media.naturalWidth > 0);
      // As a person sees it: loaded is not enough. Once per element and source, decode an image, then
      // wait two animation frames; the element counts once that has happened for its current source. The first read waits up to
      // 250 ms for it, so a prompt paint is timed at once; a slower one shows at a later read.
      let painted = false;
      if (loaded) {
        const marks = (window.__genuiProbePainted ??= new WeakMap());
        const source = media.currentSrc || media.getAttribute("src");
        let mark = marks.get(media);
        if (mark === undefined || mark.source !== source) {
          mark = { source, painted: false };
          const frames = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const decoded = media.tagName === "VIDEO" ? Promise.resolve() : media.decode();
          const done = decoded.then(frames).then(() => { mark.painted = true; }, () => {});
          marks.set(media, mark);
          await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 250))]);
        }
        painted = mark.painted;
      }
      return { mode, canvas: getComputedStyle(root).getPropertyValue("--canvas").trim(), layer: layer !== null, media: media === null ? null : media.tagName.toLowerCase(), loaded, painted, shows: painted };
    });
  let last = null;
  if (expect("visible: the thread page loads", navigation.loaded, BASE + path, navigation.why ?? null)) {
    while (Date.now() <= deadline) {
      last = await read();
      const at = Date.now() - since;
      if (timings.colours === null && last.canvas === canvas[last.mode]) timings.colours = at;
      if (timings.background === null && last.shows) timings.background = at;
      if (timings.colours !== null && (!background || timings.background !== null)) break;
      await sleep(POLL_MS);
    }
    observed.last = last;
    if (expect("visible: the palette's colours apply", timings.colours !== null, canvas[last?.mode ?? "light"], last?.canvas ?? null)) {
      expect("visible: the palette's colours apply within the gate", timings.colours <= gateMs, `<= ${gateMs} ms`, timings.colours);
    }
    if (background) {
      if (expect("visible: the background shows", timings.background !== null, "a painted image or video frame in the thread's engine layer", last === null ? null : { media: last.media, loaded: last.loaded, painted: last.painted })) {
        expect("visible: the background shows within the gate", timings.background <= gateMs, `<= ${gateMs} ms`, timings.background);
      }
    } else if (timings.colours !== null) {
      await sleep(SETTLE_MS);
      const settled = await read();
      observed.settled = settled;
      expect("visible: no background (colours only)", settled.media === null, "no media in the engine layer", settled.media);
    }
  }
} else {
  const { pluginId, status, says = [], saysNot = [], link } = PARAMS;
  if (typeof pluginId !== "string" || typeof status !== "string" || typeof link !== "boolean") throw new Error("disclosure needs PARAMS.pluginId, status and link");
  const url = `${BASE}/settings/plugins/${encodeURIComponent(pluginId)}`;
  const started = Date.now();
  timings.section = null;
  timings.headline = null;
  let section = null;
  const navigation = await navigate(url, TIMEOUT_MS);
  const loaded = expect("disclosure: the settings page loads", navigation.loaded, url, navigation.why ?? null);
  if (loaded) {
    // The section can pass through "pending" (or "Last known: …" after a refresh error) first: wait for the headline.
    for (;;) {
      section = await page.evaluate(() => {
        const root = document.querySelector("[data-gnx-theme-install]");
        if (root === null) return null;
        const anchor = [...root.querySelectorAll("a")].find((a) => a.textContent.trim() === "Get GenUI Next");
        return { state: root.getAttribute("data-gnx-theme-install"), status: root.querySelector('[role="status"]')?.textContent ?? null, text: root.textContent, link: anchor?.getAttribute("href") ?? null };
      });
      if (section !== null && timings.section === null) timings.section = Date.now() - started;
      if (section !== null && section.status === status) {
        timings.headline = Date.now() - started;
        break;
      }
      if (Date.now() - started > TIMEOUT_MS) break;
      await sleep(POLL_MS);
    }
  }
  observed.section = section;
  if (loaded && expect("disclosure: the theme's install section renders", section !== null, "[data-gnx-theme-install]", null)) {
    expect("disclosure: headline", section.status === status, status, section.status);
    for (const text of says) expect(`disclosure: says ${JSON.stringify(text)}`, section.text.includes(text), text, section.text);
    for (const text of saysNot) expect(`disclosure: does not say ${JSON.stringify(text)}`, !section.text.includes(text), `no ${text}`, section.text);
    expect(link ? "disclosure: Get GenUI Next link" : "disclosure: no Get GenUI Next link", (section.link !== null) === link, link ? "a link" : "no link", section.link);
  }
}

JSON.stringify({ probe: "theme-install", step: STEP, pass: failures.length === 0, failures, timings, observed }, null, 1);
