// Live check that disabling the plugin leaves the DOM exactly as stock BB, for
// `bb browser-automation`. The caller toggles the plugin between runs:
//
//   bb plugin disable genui-next
//   bb browser-automation run <s> --json --script "const STEP = 'baseline'; $(cat test/browser/roundtrip.js)"
//   bb plugin enable genui-next
//   bb browser-automation run <s> --json --script "const STEP = 'enabled'; $(cat test/browser/roundtrip.js)"
//   bb plugin disable genui-next   # the page stays open: this is the live teardown
//   bb browser-automation run <s> --json --script "const STEP = 'disabled'; $(cat test/browser/roundtrip.js)"
//
// `baseline` loads the New thread screen fresh with the plugin disabled, so it
// is stock BB by construction. `enabled` and `disabled` do NOT reload: they
// watch the open page as the plugin comes and goes. Compare the `disabled`
// capture to the `baseline` one.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");
const PANEL = "[id=\"root-compose-main-panel\"]";

if (STEP === "baseline") {
  await page.goto(BASE + "/");
  await page.waitForSelector(PANEL, { timeout: 20000 });
  await sleep(3000);
} else if (STEP === "enabled") {
  // The open page picks the plugin up live; wait for its layer.
  await page.waitForSelector(PANEL + " .gnx-bg-layer video", { timeout: 25000 });
  await sleep(1500);
} else {
  // Disabled while the page stays open: wait for the layer to go.
  for (let i = 0; i < 100; i += 1) {
    const gone = await page.evaluate(() => document.querySelector(".gnx-bg-layer") === null);
    if (gone) break;
    await sleep(250);
  }
  await sleep(1500);
}

const cdp = await page.createCDPSession();
const listenerCounts = async (expression) => {
  const { result } = await cdp.send("Runtime.evaluate", { expression });
  const { listeners } = await cdp.send("DOMDebugger.getEventListeners", { objectId: result.objectId });
  const counts = {};
  for (const { type } of listeners) counts[type] = (counts[type] ?? 0) + 1;
  return counts;
};
const watched = ["focus", "blur", "visibilitychange"];
const pick = (counts) => Object.fromEntries(watched.map((type) => [type, counts[type] ?? 0]));

const capture = await page.evaluate(async () => {
  const panel = document.querySelector("[id=\"root-compose-main-panel\"]");
  const html = panel.outerHTML;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(html));
  const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 16);
  const everything = [...document.querySelectorAll("*")];
  return {
    panelHtmlBytes: html.length,
    panelHtmlHash: hash,
    panelAttributes: [...panel.attributes].map((attribute) => attribute.name).sort(),
    panelChildCount: panel.children.length,
    headChildren: document.head.children.length,
    pluginLayers: document.querySelectorAll(".gnx-bg-layer").length,
    pluginStyles: document.querySelectorAll("style[data-gnx-background]").length,
    pluginAttributes: everything.filter((element) => [...element.attributes].some((attribute) => attribute.name.startsWith("data-gnx"))).length,
    pluginClasses: everything.filter((element) => typeof element.className === "string" && /gnx-bg/.test(element.className)).length,
    backgroundVideos: document.querySelectorAll(".gnx-bg-layer video").length,
  };
});

// Is the MutationObserver still watching? Add a panel and see whether it gets a layer.
const observerProbe = await page.evaluate(async () => {
  const stray = document.createElement("div");
  stray.id = "thread-detail-timeline-panel";
  document.body.append(stray);
  await new Promise((resolve) => setTimeout(resolve, 400));
  const decorated = stray.querySelector(".gnx-bg-layer") !== null;
  stray.remove();
  return { strayPanelDecorated: decorated };
});

JSON.stringify(
  {
    step: STEP,
    ...capture,
    ...observerProbe,
    windowListeners: pick(await listenerCounts("window")),
    documentListeners: pick(await listenerCounts("document")),
  },
  null,
  1,
);
