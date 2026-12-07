// Live check of Settings → GenUI Next → Generative UI → Components and Style,
// for the live runner on a disposable BB instance (the runner passes
// `browser`, BASE and PARAMS). The runner calls it once per phase on the
// same page, in order, and takes a screenshot after each.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     phase: "open" | "filter" | "preview" | "batch" | "style" | "narrow" | "restore",
//     path: "/settings/plugins/genui-next",   // the plugin's settings page
//     timeoutMs: 20000,                        // optional
//   };
//
// Phases:
//   open     Opens the page and selects the Generative UI tab: the sections
//            are Availability, Components and Style in that order, each named
//            by its heading, and the totals line matches genui.manager.
//   filter   Searches for the Slider's alias, then picks Status Inactive: the totals
//            line never changes, the shown count does; Clear filters brings
//            every row back.
//   preview  Opens the Slider's Details with the keyboard (Enter): it is a
//            disclosure, the preview draws a range input, and arrow keys move
//            it. Nothing is written: no fence record in localStorage and no
//            write method called.
//   batch    Selects the Metric and asks to turn it off: an inline panel
//            names the count and takes focus; Escape closes it, writes
//            nothing and gives focus back. Asking again and confirming turns
//            it off on the server in one write.
//   style    Picks Compact for Density: the server holds it as the person's
//            own and a reset appears; the reset gives it back.
//   narrow   At 390 px wide, the filter selects stack in one column.
//   restore  Turns the Metric back on and inherits Density. The runner runs
//            it after the phases whatever happened.
//
// Returns { probe, phase, path, pass, failures: [{ check, expected, actual }], ... }.
// Writes only the Metric's choice and the Density style, and restores both.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.phase !== "string") throw new Error("Prefix the script with const PARAMS = { phase, path };");
const PHASE = PARAMS.phase;
const PATH = PARAMS.path ?? "/settings/plugins/genui-next";
const TIMEOUT_MS = PARAMS.timeoutMs ?? 20000;
const METRIC = "interactive/metric@1";
const SLIDER = "interactive/slider@1";
const WRITES = ["genui.selection", "genui.library.remove", "genui.style.set", "genui.custom.save", "genui.custom.remove", "genui.import.commit"];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");
const origin = new URL(BASE).origin;
const failures = [];
const out = {};
const expect = (check, ok, expected, actual) => {
  if (!ok) failures.push({ check, expected, actual });
  return ok;
};

const rpc = (method, input) =>
  page.evaluate(
    async ([method, input]) => {
      const response = await fetch(`/api/v1/plugins/genui-next/rpc/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      const body = await response.json();
      if (!body.ok) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
      return body.result;
    },
    [method, input],
  );

async function until(what, fn, arg = null, ms = TIMEOUT_MS) {
  const started = Date.now();
  for (;;) {
    const value = await page.evaluate(fn, arg).catch(() => null);
    if (value) return value;
    if (Date.now() - started > ms) {
      expect(`${what} within ${ms} ms`, false, true, false);
      return null;
    }
    await sleep(150);
  }
}

/** Counts the page's calls to the plugin's write methods from now on. */
const countWrites = () =>
  page.evaluate((writes) => {
    window.__genuiProbeWrites = [];
    if (window.__genuiProbeWriteFetch === undefined) {
      const original = window.fetch.bind(window);
      window.__genuiProbeWriteFetch = original;
      window.fetch = (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = writes.find((m) => url.endsWith(`/rpc/${m}`));
        if (method !== undefined) window.__genuiProbeWrites.push(method);
        return original(input, init);
      };
    }
  }, WRITES);
const writesSeen = () => page.evaluate(() => window.__genuiProbeWrites ?? []);

const totalsText = () => page.evaluate(() => document.querySelector("[data-gnx-totals]")?.textContent.trim() ?? null);
const shownText = () =>
  page.evaluate(() => [...document.querySelectorAll('[data-gnx-components] [role="status"]')].map((el) => el.textContent.trim()).find((t) => t.startsWith("Showing")) ?? null);
const setField = (label, value) =>
  page.evaluate(
    ([label, value]) => {
      const field = [...document.querySelectorAll("[data-gnx-components] label")].find((l) => l.firstChild?.textContent?.trim() === label)?.querySelector("input, select");
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set;
      setter.call(field, value);
      field.dispatchEvent(new Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    },
    [label, value],
  );
const row = (id) => `[data-gnx-component="${id}"]`;
const manager = () => rpc("genui.manager", null);

try {
  if (PHASE === "open") {
    await page.goto(`${origin}${PATH}`, { waitUntil: "networkidle2" });
    await until("the Generative UI tab", () => [...document.querySelectorAll('[role="tab"]')].some((tab) => tab.textContent.trim() === "Generative UI"));
    await page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent.trim() === "Generative UI").click());
    await until("the totals line", () => document.querySelector("[data-gnx-totals]") !== null);
    const sections = await page.evaluate(() =>
      [...document.querySelectorAll('[role="tabpanel"] section[aria-labelledby]')].map((s) => document.getElementById(s.getAttribute("aria-labelledby"))?.textContent.trim() ?? null),
    );
    out.sections = sections;
    expect("sections in order", JSON.stringify(sections.slice(0, 3)) === JSON.stringify(["Availability", "Components", "Style"]), ["Availability", "Components", "Style"], sections);
    const answer = await manager();
    out.totals = answer.totals;
    const expected = `${answer.totals.installed} installed · ${answer.totals.active} active`;
    expect("the totals match the server", (await totalsText()) === expected, expected, await totalsText());
  } else if (PHASE === "filter") {
    const before = await totalsText();
    const answer = await manager();
    // The alias names one row; a word such as "slider" also matches other
    // rows' purposes.
    const slider = answer.components.find((c) => c.id === "interactive/slider@1");
    await setField("Search", slider.alias);
    await until("the search applied", () => document.querySelectorAll("[data-gnx-component]").length === 1);
    out.search = { totals: await totalsText(), shown: await shownText() };
    expect("totals unchanged by search", out.search.totals === before, before, out.search.totals);
    expect("the shown count", out.search.shown === `Showing 1 of ${answer.totals.installed}`, `Showing 1 of ${answer.totals.installed}`, out.search.shown);
    await setField("Search", "");
    await setField("Status", "inactive");
    const inactive = answer.components.filter((c) => c.status !== "callable" && c.status !== "unavailable").length;
    await until("the status filter applied", (n) => document.querySelectorAll("[data-gnx-component]").length === n, inactive);
    out.status = { totals: await totalsText(), shown: await shownText() };
    expect("totals unchanged by a filter", out.status.totals === before, before, out.status.totals);
    await page.evaluate(() => [...document.querySelectorAll("[data-gnx-components] button")].find((b) => b.textContent.trim() === "Clear filters")?.click());
    await until("every row back", (n) => document.querySelectorAll("[data-gnx-component]").length === n, answer.totals.installed);
    expect("totals unchanged after clearing", (await totalsText()) === before, before, await totalsText());
  } else if (PHASE === "preview") {
    await countWrites();
    await setField("Search", "interactive/slider");
    await until("the Slider row", (sel) => document.querySelector(sel) !== null, row(SLIDER));
    await page.focus(`${row(SLIDER)} button[aria-expanded]`);
    await page.keyboard.press("Enter");
    const expanded = await until("Details expanded", (sel) => document.querySelector(`${sel} button[aria-expanded]`)?.getAttribute("aria-expanded") === "true", row(SLIDER));
    expect("Details is a disclosure", expanded === true, true, expanded);
    await until("the preview's range input", (sel) => document.querySelector(`${sel} input[type="range"]`) !== null, row(SLIDER));
    const before = await page.$eval(`${row(SLIDER)} input[type="range"]`, (el) => el.value);
    await page.focus(`${row(SLIDER)} input[type="range"]`);
    await page.keyboard.press("ArrowRight");
    await sleep(500);
    const after = await page.$eval(`${row(SLIDER)} input[type="range"]`, (el) => el.value);
    out.slider = { before, after };
    expect("the preview's Slider moves", after !== before, `not ${before}`, after);
    await sleep(1500);
    const kept = await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("gnx.fence")));
    out.kept = kept;
    expect("no fence record kept", kept.length === 0, [], kept);
    const writes = await writesSeen();
    expect("no write method called", writes.length === 0, [], writes);
    await setField("Search", "");
  } else if (PHASE === "batch") {
    await setField("Search", "interactive/metric");
    await until("the Metric row", (sel) => document.querySelector(sel) !== null, row(METRIC));
    await page.click(`${row(METRIC)} button[role="checkbox"]`);
    const ask = () => page.evaluate(() => [...document.querySelectorAll("[data-gnx-components] button")].find((b) => b.textContent.trim() === "Turn off selected").click());
    await ask();
    const panel = await until("the confirmation panel", () => document.querySelector('[data-gnx-manager-panel]')?.getAttribute("aria-label") ?? null);
    out.panel = panel;
    expect("the panel names the count", panel === "Turn off 1 component", "Turn off 1 component", panel);
    const focused = await page.evaluate(() => document.activeElement?.closest("[data-gnx-manager-panel]") !== null);
    expect("focus moves into the panel", focused, true, focused);
    await page.keyboard.press("Escape");
    await until("the panel closed", () => document.querySelector("[data-gnx-manager-panel]") === null);
    const back = await until("focus back on the trigger", () => document.activeElement?.textContent.trim() === "Turn off selected");
    expect("focus back on the trigger", back === true, true, back);
    expect("nothing written on Escape", (await manager()).components.find((c) => c.id === METRIC).status === "callable", "callable", (await manager()).components.find((c) => c.id === METRIC).status);
    await ask();
    await until("the confirmation panel again", () => document.querySelector("[data-gnx-manager-panel]") !== null);
    await page.evaluate(() => [...document.querySelectorAll("[data-gnx-manager-panel] button")].find((b) => b.textContent.trim() === "Turn off 1 component").click());
    const off = async () => (await manager()).components.find((c) => c.id === METRIC).status;
    const started = Date.now();
    while ((await off()) !== "component-off" && Date.now() - started < TIMEOUT_MS) await sleep(200);
    expect("the server turned it off", (await off()) === "component-off", "component-off", await off());
    await until("the row says so", (sel) => document.querySelector(`${sel} [data-gnx-status]`)?.textContent.trim() === "Inactive · turned off", row(METRIC));
    await setField("Search", "");
  } else if (PHASE === "style") {
    await page.evaluate(() => [...document.querySelectorAll('[role="radiogroup"][aria-label="Density"] [role="radio"]')].find((r) => r.textContent.startsWith("Compact")).click());
    const own = async () => (await manager()).style.shared.density;
    const started = Date.now();
    while ((await own()).value !== "compact" && Date.now() - started < TIMEOUT_MS) await sleep(200);
    out.density = await own();
    expect("the server holds Compact as the person's own", out.density.value === "compact" && out.density.own === true, { value: "compact", own: true }, out.density);
    const reset = await until("a reset for Density", () => [...document.querySelectorAll("[data-gnx-style] button")].some((b) => (b.getAttribute("aria-label") ?? "").startsWith("Density: reset")));
    expect("a reset appears", reset === true, true, reset);
    await page.evaluate(() => [...document.querySelectorAll("[data-gnx-style] button")].find((b) => (b.getAttribute("aria-label") ?? "").startsWith("Density: reset")).click());
    const back = Date.now();
    while ((await own()).own && Date.now() - back < TIMEOUT_MS) await sleep(200);
    expect("the reset gives it back", (await own()).own === false, false, (await own()).own);
  } else if (PHASE === "narrow") {
    const viewport = page.viewport();
    out.viewport = viewport;
    await page.setViewport({ width: 390, height: 844 });
    await sleep(500);
    const columns = await page.evaluate(() => {
      const grid = [...document.querySelectorAll("[data-gnx-components] .grid")][0];
      return grid ? getComputedStyle(grid).gridTemplateColumns.split(" ").length : null;
    });
    out.columns = columns;
    expect("filters stack in one column", columns === 1, 1, columns);
  } else if (PHASE === "restore") {
    const answer = await manager();
    const metric = answer.components.find((c) => c.id === METRIC);
    if (metric !== undefined && metric.status === "component-off") {
      const intent = { kind: "components", ids: [METRIC], on: true };
      const shown = await rpc("genui.selection", { intent, preview: true });
      if (shown.ok) await rpc("genui.selection", { intent, preview: false, expect: shown.value.token });
    }
    if (answer.style.shared.density.own) await rpc("genui.style.set", { expected: { epoch: answer.stamp.epoch, revision: answer.stamp.revision }, leaf: "density", value: null });
    const after = await manager();
    out.restored = { metric: after.components.find((c) => c.id === METRIC)?.status, density: after.style.shared.density };
    expect("the Metric back on", out.restored.metric === "callable", "callable", out.restored.metric);
    expect("Density inherited", out.restored.density.own === false, false, out.restored.density);
  } else {
    expect("a known phase", false, "open|filter|preview|batch|style|narrow|restore", PHASE);
  }
} catch (error) {
  expect("the phase ran", false, "no error", String(error && error.message ? error.message : error));
}

JSON.stringify({ probe: "components", phase: PHASE, path: PATH, pass: failures.length === 0, failures, ...out }, null, 1);
