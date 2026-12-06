// Live check of a theme package's first install, as a person sees it.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     step: "visible" | "disclosure",
//     // visible:
//     path: "/projects/<p>/threads/<t>",   // the thread to look at
//     since: <epoch ms>,                    // when the install was confirmed (the runner's clock, same host)
//     canvas: { light, dark },              // the palette's --canvas in each mode
//     background: true | false,             // whether the preset's background must show (engine running) or must not
//     gateMs: 15000,                        // the visible-preset gate, measured from `since`
//     timeoutMs: 30000,                     // how long to keep looking after the gate, so a late result is still timed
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
// holds an image or video. Each is timed from `since`. With `background:
// false` (engine absent), the layer must still be empty a settle after the
// colours apply.
//
// disclosure opens the theme's settings page and reads its install section
// (data-gnx-theme-install).
//
// Every step returns { probe, step, pass, failures: [{ check, expected, actual }], timings, … }.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null) throw new Error("Prefix the script with const PARAMS = { step, … };");
const STEP = PARAMS.step;
if (!["visible", "disclosure"].includes(STEP)) throw new Error(`PARAMS.step must be visible or disclosure, not ${STEP}`);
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

if (STEP === "visible") {
  const { path, since, canvas, background } = PARAMS;
  const gateMs = PARAMS.gateMs ?? 15000;
  if (typeof path !== "string" || typeof since !== "number" || typeof canvas !== "object" || typeof background !== "boolean") {
    throw new Error("visible needs PARAMS.path, since, canvas and background");
  }
  await page.goto(BASE + path);
  timings.navigated = Date.now() - since;
  const read = () =>
    page.evaluate(() => {
      const root = document.documentElement;
      const mode = root.classList.contains("dark") ? "dark" : "light";
      const layer = document.querySelector('[id="thread-detail-timeline-panel"] .gnx-bg-layer');
      const media = layer?.querySelector("img, video") ?? null;
      return { mode, canvas: getComputedStyle(root).getPropertyValue("--canvas").trim(), layer: layer !== null, media: media === null ? null : media.tagName.toLowerCase() };
    });
  timings.colours = null;
  timings.background = null;
  let last = null;
  const deadline = since + Math.max(gateMs, TIMEOUT_MS);
  while (Date.now() <= deadline) {
    last = await read();
    const at = Date.now() - since;
    if (timings.colours === null && last.canvas === canvas[last.mode]) timings.colours = at;
    if (timings.background === null && last.media !== null) timings.background = at;
    if (timings.colours !== null && (!background || timings.background !== null)) break;
    await sleep(POLL_MS);
  }
  observed.last = last;
  if (expect("visible: the palette's colours apply", timings.colours !== null, canvas[last?.mode ?? "light"], last?.canvas ?? null)) {
    expect("visible: the palette's colours apply within the gate", timings.colours <= gateMs, `<= ${gateMs} ms`, timings.colours);
  }
  if (background) {
    if (expect("visible: the background shows", timings.background !== null, "an image or video in the thread's engine layer", last?.media ?? null)) {
      expect("visible: the background shows within the gate", timings.background <= gateMs, `<= ${gateMs} ms`, timings.background);
    }
  } else if (timings.colours !== null) {
    await sleep(SETTLE_MS);
    const settled = await read();
    observed.settled = settled;
    expect("visible: no background (colours only)", settled.media === null, "no media in the engine layer", settled.media);
  }
} else {
  const { pluginId, status, says = [], saysNot = [], link } = PARAMS;
  if (typeof pluginId !== "string" || typeof status !== "string" || typeof link !== "boolean") throw new Error("disclosure needs PARAMS.pluginId, status and link");
  await page.goto(`${BASE}/settings/plugins/${encodeURIComponent(pluginId)}`);
  const started = Date.now();
  let section = null;
  for (;;) {
    section = await page.evaluate(() => {
      const root = document.querySelector("[data-gnx-theme-install]");
      if (root === null) return null;
      const anchor = [...root.querySelectorAll("a")].find((a) => a.textContent.trim() === "Get GenUI Next");
      return { state: root.getAttribute("data-gnx-theme-install"), status: root.querySelector('[role="status"]')?.textContent ?? null, text: root.textContent, link: anchor?.getAttribute("href") ?? null };
    });
    if (section !== null || Date.now() - started > TIMEOUT_MS) break;
    await sleep(POLL_MS);
  }
  timings.section = section === null ? null : Date.now() - started;
  observed.section = section;
  if (expect("disclosure: the theme's install section renders", section !== null, "[data-gnx-theme-install]", null)) {
    expect("disclosure: headline", section.status === status, status, section.status);
    for (const text of says) expect(`disclosure: says ${JSON.stringify(text)}`, section.text.includes(text), text, section.text);
    for (const text of saysNot) expect(`disclosure: does not say ${JSON.stringify(text)}`, !section.text.includes(text), `no ${text}`, section.text);
    expect(link ? "disclosure: Get GenUI Next link" : "disclosure: no Get GenUI Next link", (section.link !== null) === link, link ? "a link" : "no link", section.link);
  }
}

JSON.stringify({ probe: "theme-install", step: STEP, pass: failures.length === 0, failures, timings, observed }, null, 1);
