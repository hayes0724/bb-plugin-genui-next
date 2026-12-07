// Live check of Settings → GenUI Next → Generative UI → Components and Style,
// for the live runner on a disposable BB instance (the runner passes
// `browser`, BASE and PARAMS). The runner calls it once per phase on the
// same page, in order, and takes a screenshot after each.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     phase: "open" | "filter" | "preview" | "confirm" | "batch" | "swap" | "swap-back"
//          | "style" | "override" | "inherit" | "edit" | "edit-breaking" | "add-files"
//          | "add-plugin" | "add-refused" | "add-checked" | "add-done" | "narrow"
//          | "add-narrow" | "restore",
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
//   confirm  Saves a custom definition that draws with the Core card (so it
//            depends on it) and turns the Custom library on, selects the
//            card and asks to turn it off: the
//            panel, left open for the screenshot, names both and says the
//            other one needs the card. Nothing is written.
//   batch    Escape closes that panel, writes nothing and gives focus back.
//            Then selects the Metric and asks to turn it off: an inline
//            panel names the count and takes focus; confirming turns it off
//            on the server in one write.
//   swap     Opens the Table's Details and picks its stacked implementation:
//            the picker, the server's binding and the preview all follow,
//            with Details still open.
//   swap-back  Picks the canonical implementation again: the same three
//            follow back.
//   style    Picks Compact for Density: the server holds it as the person's
//            own, a reset appears, and the shared sample under the controls
//            draws it (the card's padding shrinks).
//   override Gives the card its own Density, Roomy: the sample's card and the
//            card's own preview draw it, while the sample's slider keeps
//            the shared Compact.
//   inherit  Removes the card's override: the sample's card draws the shared
//            Compact again.
//   edit     Edit… on the custom definition confirm saved: the editor opens
//            it as saved (its name and template), a changed purpose checks
//            and previews, and Save writes it once, as revision 1.1.0.
//   edit-breaking  Edit… again with the heading prop's type changed: the
//            check lists incompatible-change inline, Save stays off and
//            nothing is written. The editor is left open for the screenshot.
//   add-files  Add library…: the "Add from" choice, Files checked, and the
//            file chooser, as before.
//   add-plugin  Picks "An installed plugin": the Plugin select lists both
//            fixture providers as "Name (ID)", GenUI Next not among them,
//            and nothing is checked yet.
//   add-refused  Picks the provider that offers none and checks: the issue
//            list names provider-none under the plugin's name, Add stays
//            off, nothing is written.
//   add-checked  Picks the provider that offers a library and checks: the
//            review shows its pack, new at revision 1, and what it adds.
//   add-done  Add library: one write, the panel closes, and the library's
//            row is listed.
//   narrow   At 390 px wide, the filter selects stack in one column, and the
//            Style sample fits the width.
//   add-narrow  Still at 390 px, Add library… on the plugin choice: the
//            select keeps the width, and Check sits below it.
//   restore  Turns the Metric back on, unbinds the Table, inherits Density
//            and the card's override, removes the custom definition and the
//            library added from the provider. The runner runs it after the
//            phases whatever happened.
//
// Returns { probe, phase, path, pass, failures: [{ check, expected, actual }], ... }.
// Writes the Metric's choice, the Table's binding, the Density style, the
// card's Density, one custom definition (and its edit), the Custom
// library's choice and one library from the fixture provider, and restores
// them all. The runner path-installs the fixture providers
// (test/fixtures/packs-provider, packs-provider-none) before the phases.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.phase !== "string") throw new Error("Prefix the script with const PARAMS = { phase, path };");
const PHASE = PARAMS.phase;
const PATH = PARAMS.path ?? "/settings/plugins/genui-next";
const TIMEOUT_MS = PARAMS.timeoutMs ?? 20000;
const METRIC = "interactive/metric@1";
const SLIDER = "interactive/slider@1";
const CARD = "core/card@1";
const TABLE = "core/table@1";
const PROBE_CARD = "custom/probe-card@1";
const PROBE_DEFINITION = {
  name: "probe-card",
  alias: "ProbeCardV1",
  purpose: "A live-check card that draws with the Core card.",
  props: [{ name: "heading", type: { type: "string", maxLength: 100 }, optional: false }],
  template: { use: "CoreCardV1", props: { title: { input: "heading" } } },
  examples: [{ title: "Basic", props: { heading: "Probe" } }],
};
/** The fixture providers the runner installs, and the pack the first offers. */
const PROVIDER = { id: "packs-provider", label: "Fixture Packs [Test] (packs-provider)" };
const PROVIDER_NONE = { id: "packs-provider-none", label: "Fixture No Packs [Test] (packs-provider-none)" };
const PROVIDED_PACK = "acme.reports";
const PANEL = "[data-gnx-manager-panel]";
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

/** Counts the page's calls to the plugin's write methods from now on; a preview (`preview: true`) is not a write. */
const countWrites = () =>
  page.evaluate((writes) => {
    window.__genuiProbeWrites = [];
    if (window.__genuiProbeWriteFetch === undefined) {
      const original = window.fetch.bind(window);
      window.__genuiProbeWriteFetch = original;
      window.fetch = (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = writes.find((m) => url.endsWith(`/rpc/${m}`));
        let body = null;
        try {
          body = JSON.parse(typeof init?.body === "string" ? init.body : "null");
        } catch {
          body = null;
        }
        if (method !== undefined && body?.preview !== true) window.__genuiProbeWrites.push(method);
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
const status = async (id) => (await manager()).components.find((c) => c.id === id)?.status ?? null;
/** Polls `read` until `ok` holds for its value or the time runs out; the last value. */
async function settle(read, ok) {
  const started = Date.now();
  let value = await read();
  while (!ok(value) && Date.now() - started < TIMEOUT_MS) {
    await sleep(200);
    value = await read();
  }
  return value;
}
const clickText = (scope, text) =>
  page.evaluate(([scope, text]) => [...document.querySelectorAll(`${scope} button`)].find((b) => b.textContent.trim() === text)?.click() !== undefined, [scope, text]);
/** Sets the select labelled `label` (its label's span or first text) inside `scope`. */
const choose = (scope, label, value) =>
  page.evaluate(
    ([scope, label, value]) => {
      const select = [...document.querySelectorAll(`${scope} label`)]
        .filter((l) => (l.querySelector("span")?.textContent ?? l.firstChild?.textContent ?? "").trim() === label)
        .map((l) => l.querySelector("select"))
        .find((el) => el !== null);
      if (select === undefined) return false;
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, value);
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    },
    [scope, label, value],
  );
/** A drawn view's computed padding-top, its data-gnx-look and right edge, under `scope`. */
const drawnView = (scope, key) =>
  page.evaluate(
    ([scope, key]) => {
      const view = document.querySelector(`${scope} [data-gnx-fence-view="${key}"]`);
      if (view === null) return null;
      return { padding: getComputedStyle(view).paddingTop, look: view.getAttribute("data-gnx-look"), right: Math.round(view.getBoundingClientRect().right) };
    },
    [scope, key],
  );
const lookHas = (scope, key, part) =>
  until(`${scope} ${key} draws ${part}`, ([scope, key, part]) => (document.querySelector(`${scope} [data-gnx-fence-view="${key}"]`)?.getAttribute("data-gnx-look") ?? "").split(" ").includes(part), [scope, key, part]);
const scrollTo = (selector) => page.evaluate((selector) => document.querySelector(selector)?.scrollIntoView({ block: "start" }), selector);
const SAMPLE = "[data-gnx-style-sample]";
const OWN = "[data-gnx-style-component]";
const cardDensity = async () => (await manager()).style.perComponent[CARD]?.density ?? null;
/** Previews and commits a selection intent, as a person confirming it would. */
async function apply(intent) {
  const shown = await rpc("genui.selection", { intent, preview: true });
  if (shown.ok) await rpc("genui.selection", { intent, preview: false, expect: shown.value.token });
  return shown;
}
/**
 * Saves the custom definition through the plugin's commands, unless it is
 * saved already, and turns the Custom library on so it is active (a save
 * does not turn the library on). Whether Custom was on is kept in the
 * page's sessionStorage for restore.
 */
async function saveProbeCard() {
  const answer = await manager();
  const on = answer.libraries.find((l) => l.origin === "custom")?.on === true;
  await page.evaluate((on) => sessionStorage.getItem("gnxProbeCustomWasOn") ?? sessionStorage.setItem("gnxProbeCustomWasOn", String(on)), on);
  if (answer.components.some((c) => c.id === PROBE_CARD)) return;
  const expected = answer.libraries.find((l) => l.origin === "custom")?.revision ?? null;
  const shown = await rpc("genui.custom.preview", { definition: PROBE_DEFINITION, expected });
  if (!shown.ok) throw new Error(`custom.preview: ${JSON.stringify(shown.issues ?? shown)}`);
  const done = await rpc("genui.custom.save", { definition: PROBE_DEFINITION, expected, preview: shown.preview });
  if (!done.ok) throw new Error(`custom.save: ${JSON.stringify(done.issues ?? done)}`);
  const after = await manager();
  if (after.libraries.find((l) => l.origin === "custom")?.on !== true) await apply({ kind: "enable", packs: ["custom"] });
  const active = await settle(() => status(PROBE_CARD), (s) => s === "callable");
  if (active !== "callable") throw new Error(`the custom definition is ${active}, not callable`);
}

/** The open panel's textarea, set as a person typing would. */
const setEditor = (text) =>
  page.evaluate(
    ([panel, text]) => {
      const area = document.querySelector(`${panel} textarea`);
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(area, text);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    },
    [PANEL, text],
  );
const buttonState = (scope, text) =>
  page.evaluate(([scope, text]) => {
    const button = [...document.querySelectorAll(`${scope} button`)].find((b) => b.textContent.trim() === text);
    return button === undefined ? null : { disabled: button.disabled };
  }, [scope, text]);
const panelText = () => page.evaluate((panel) => document.querySelector(panel)?.textContent ?? null, PANEL);
const canonicalVersion = async (id) => (await rpc("genui.manager.details", { id }))?.implementations.find((i) => i.canonical)?.version ?? null;
/** Opens the custom definition's editor from its row: Details, then Edit…; the definition it opened with. */
async function openEditor() {
  await setField("Search", PROBE_CARD);
  await until("the custom definition's row", (sel) => document.querySelector(sel) !== null, row(PROBE_CARD));
  const hasEdit = () => page.evaluate((sel) => [...document.querySelectorAll(`${sel} button`)].some((b) => b.textContent.trim() === "Edit…"), row(PROBE_CARD));
  if (!(await hasEdit())) await clickText(row(PROBE_CARD), "Details");
  await until("Edit… in its Details", (sel) => [...document.querySelectorAll(`${sel} button`)].some((b) => b.textContent.trim() === "Edit…"), row(PROBE_CARD));
  await clickText(row(PROBE_CARD), "Edit…");
  const text = await until("the editor with the saved definition", (panel) => document.querySelector(`${panel} textarea`)?.value || null, PANEL);
  return text === null ? null : JSON.parse(text);
}
/** Opens Add library… (closing any other panel) and, with `plugin`, picks "An installed plugin" and waits for its list. */
async function openAdd(plugin) {
  await setField("Search", "");
  await clickText("[data-gnx-components]", "Add library…");
  await until("the Add from choice", (panel) => document.querySelector(`${panel} [role="radiogroup"][aria-label="Add from"]`) !== null, PANEL);
  if (!plugin) return;
  await page.evaluate((panel) => [...document.querySelectorAll(`${panel} [role="radio"]`)].find((r) => r.textContent.trim() === "An installed plugin").click(), PANEL);
  await until("the Plugin select", (panel) => (document.querySelector(`${panel} select`)?.options.length ?? 0) > 0, PANEL);
}
const pluginOptions = () => page.evaluate((panel) => [...(document.querySelector(`${panel} select`)?.options ?? [])].map((o) => ({ value: o.value, text: o.textContent })), PANEL);
async function checkPlugin(id) {
  await choose(PANEL, "Plugin", id);
  await clickText(PANEL, "Check");
}

try {
  if (PHASE === "open") {
    await page.goto(`${origin}${PATH}`, { waitUntil: "networkidle2" });
    await until("the Generative UI tab", () => [...document.querySelectorAll('[role="tab"]')].some((tab) => tab.textContent.trim() === "Generative UI"));
    await page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent.trim() === "Generative UI").click());
    await until("the totals line", () => document.querySelector("[data-gnx-totals]") !== null);
    // Each section loads on its own; wait for the three headings before reading their order.
    await until("three sections", () => document.querySelectorAll('[role="tabpanel"] section[aria-labelledby]').length >= 3);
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
  } else if (PHASE === "confirm") {
    await saveProbeCard();
    await setField("Search", "core/card@1");
    await until("the Core card row", (sel) => document.querySelector(sel) !== null, row(CARD));
    await countWrites();
    await page.click(`${row(CARD)} button[role="checkbox"]`);
    await clickText("[data-gnx-components]", "Turn off selected");
    const panel = await until("the dependency confirmation", () => document.querySelector("[data-gnx-manager-panel]")?.getAttribute("aria-label") ?? null);
    const shown = await page.evaluate(() => {
      const panel = document.querySelector("[data-gnx-manager-panel]");
      return { text: panel?.textContent ?? "", items: [...(panel?.querySelectorAll("li") ?? [])].map((li) => li.textContent.trim()) };
    });
    out.confirm = { panel, ...shown };
    expect("the panel names both", panel === "Turn off 2 components", "Turn off 2 components", panel);
    expect("it lists the card and its dependant", JSON.stringify(shown.items) === JSON.stringify(["CoreCardV1", "ProbeCardV1"]), ["CoreCardV1", "ProbeCardV1"], shown.items);
    const said = "1 other component needs what this turns off, so it turns off too. Turning the original component back on won’t turn its dependant back on.";
    expect("it says the other one needs it, and what changing back does", shown.text.includes(said), said, shown.text);
    expect("nothing written yet", (await writesSeen()).length === 0, [], await writesSeen());
    expect("the card still on", (await status(CARD)) === "callable", "callable", await status(CARD));
    await scrollTo("[data-gnx-manager-panel]");
  } else if (PHASE === "batch") {
    if (await page.evaluate(() => document.querySelector("[data-gnx-manager-panel]") !== null)) {
      await page.focus("[data-gnx-manager-panel] button");
      await page.keyboard.press("Escape");
      await until("the confirmation closed", () => document.querySelector("[data-gnx-manager-panel]") === null);
      const back = await until("focus back on the trigger", () => document.activeElement?.textContent.trim() === "Turn off selected");
      expect("focus back on the trigger after Escape", back === true, true, back);
      expect("the card still on after Escape", (await status(CARD)) === "callable", "callable", await status(CARD));
      await page.click(`${row(CARD)} button[role="checkbox"]`);
    }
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
  } else if (PHASE === "swap" || PHASE === "swap-back") {
    const target = PHASE === "swap" ? "core.table-stacked" : "core.table";
    if (PHASE === "swap") {
      await setField("Search", "core/table@1");
      await until("the Table row", (sel) => document.querySelector(sel) !== null, row(TABLE));
      await page.click(`${row(TABLE)} button[aria-expanded]`);
    }
    const picker = `${row(TABLE)} select[aria-label="CoreTableV1 implementation"]`;
    await until("the implementation picker", (sel) => document.querySelector(sel) !== null, picker);
    await page.evaluate(
      ([sel, value]) => {
        const select = document.querySelector(sel);
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, value);
        select.dispatchEvent(new Event("change", { bubbles: true }));
      },
      [picker, target],
    );
    const details = await settle(
      () => rpc("genui.manager.details", { id: TABLE }),
      (d) => (PHASE === "swap" ? d?.binding === target : d?.binding === null),
    );
    out.binding = details?.binding ?? null;
    expect("the server's binding follows", PHASE === "swap" ? out.binding === target : out.binding === null, PHASE === "swap" ? target : null, out.binding);
    const picked = await until("the picker shows it", ([sel, value]) => document.querySelector(sel)?.value === value, [picker, target]);
    expect("the picker shows it", picked === true, target, await page.evaluate((sel) => document.querySelector(sel)?.value, picker));
    const drawn = await until("the preview draws it", ([sel, key]) => document.querySelector(`${sel} [data-gnx-manager-preview] [data-gnx-fence-view="${key}"]`) !== null, [row(TABLE), target]);
    expect("the preview draws it", drawn === true, target, await page.evaluate((sel) => [...document.querySelectorAll(`${sel} [data-gnx-manager-preview] [data-gnx-fence-view]`)].map((v) => v.getAttribute("data-gnx-fence-view")), row(TABLE)));
    const open = await page.evaluate((sel) => document.querySelector(`${sel} button[aria-expanded]`)?.getAttribute("aria-expanded"), row(TABLE));
    expect("Details stays open", open === "true", "true", open);
    await scrollTo(row(TABLE));
  } else if (PHASE === "style") {
    await setField("Search", "");
    await until("the sample's card", (sel) => document.querySelector(`${sel} [data-gnx-fence-view="core.card"]`) !== null, SAMPLE);
    const before = await drawnView(SAMPLE, "core.card");
    await page.evaluate(() => [...document.querySelectorAll('[role="radiogroup"][aria-label="Density"] [role="radio"]')].find((r) => r.textContent.startsWith("Compact")).click());
    out.density = await settle(async () => (await manager()).style.shared.density, (d) => d.value === "compact");
    expect("the server holds Compact as the person's own", out.density.value === "compact" && out.density.own === true, { value: "compact", own: true }, out.density);
    const reset = await until("a reset for Density", () => [...document.querySelectorAll("[data-gnx-style] button")].some((b) => (b.getAttribute("aria-label") ?? "").startsWith("Density: reset")));
    expect("a reset appears", reset === true, true, reset);
    await lookHas(SAMPLE, "core.card", "density=compact");
    const after = await drawnView(SAMPLE, "core.card");
    out.sample = { before, after };
    expect("the sample's card draws Compact, with less padding", after !== null && after.padding !== before?.padding, `padding other than ${before?.padding}`, after);
    await scrollTo('[data-gnx-style] [role="radiogroup"][aria-label="Density"]');
  } else if (PHASE === "override") {
    const chosen = await choose("[data-gnx-style]", "Component", CARD);
    expect("the card can be chosen", chosen === true, true, chosen);
    await until("the card's own settings", () => [...document.querySelectorAll("[data-gnx-style] label")].some((l) => l.querySelector("span")?.textContent.trim() === "Density" && l.querySelector("select") !== null));
    await choose("[data-gnx-style]", "Density", "roomy");
    const mine = await settle(cardDensity, (cell) => cell?.value === "roomy");
    expect("the server holds the card's own Roomy", mine?.value === "roomy" && mine?.own === true, { value: "roomy", own: true }, mine);
    await lookHas(SAMPLE, "core.card", "density=roomy");
    await lookHas(OWN, "core.card", "density=roomy");
    out.sample = { card: await drawnView(SAMPLE, "core.card"), slider: await drawnView(SAMPLE, "interactive.slider"), own: await drawnView(OWN, "core.card") };
    expect("the override wins in the sample", (out.sample.card?.look ?? "").includes("density=roomy"), "density=roomy", out.sample.card);
    expect("the slider keeps the shared Compact", (out.sample.slider?.look ?? "").includes("density=compact"), "density=compact", out.sample.slider);
    expect("the card's own preview draws it too", out.sample.own?.padding === out.sample.card?.padding, out.sample.card?.padding, out.sample.own);
    await scrollTo(SAMPLE);
  } else if (PHASE === "inherit") {
    await choose("[data-gnx-style]", "Density", "");
    const mine = await settle(cardDensity, (cell) => cell === null || cell.own === false);
    expect("the server drops the card's own value", mine === null || mine.own === false, "not own", mine);
    await lookHas(SAMPLE, "core.card", "density=compact");
    out.sample = { card: await drawnView(SAMPLE, "core.card"), slider: await drawnView(SAMPLE, "interactive.slider") };
    expect("the sample's card inherits Compact", (out.sample.card?.look ?? "").includes("density=compact"), "density=compact", out.sample.card);
    await scrollTo(SAMPLE);
  } else if (PHASE === "edit" || PHASE === "edit-breaking") {
    const breaking = PHASE === "edit-breaking";
    const opened = await openEditor();
    out.opened = opened === null ? null : { name: opened.name, major: opened.major ?? 1, use: opened.template?.use ?? null };
    expect("the editor opens the saved definition", opened?.name === "probe-card" && opened?.template?.use === CARD, { name: "probe-card", use: CARD }, out.opened);
    if (opened !== null) {
      // The runner's vm context has no structuredClone; the definition is plain JSON.
      const next = JSON.parse(JSON.stringify(opened));
      if (breaking) next.props[0].type = { type: "number" };
      else next.purpose = "A live-check card that draws with the Core card, edited.";
      await setEditor(JSON.stringify(next, null, 2));
      const before = await canonicalVersion(PROBE_CARD);
      out.before = before;
      await countWrites();
      await clickText(PANEL, "Check and preview");
      if (breaking) {
        const alert = await until("the inline refusal", (panel) => document.querySelector(`${panel} [role="alert"]`)?.textContent ?? null, PANEL);
        out.alert = alert;
        expect("the check names incompatible-change at the prop", (alert ?? "").includes("incompatible-change at custom.components[0].props[0]"), "incompatible-change at custom.components[0].props[0]", alert);
        expect("Save stays off", (await buttonState(PANEL, "Save"))?.disabled === true, true, await buttonState(PANEL, "Save"));
        expect("nothing written", (await writesSeen()).length === 0, [], await writesSeen());
        expect("the revision unchanged", (await canonicalVersion(PROBE_CARD)) === before, before, await canonicalVersion(PROBE_CARD));
        await scrollTo(PANEL);
      } else {
        await until("the check's preview, and Save on", (panel) => document.querySelector(`${panel} [data-gnx-manager-preview]`) !== null && [...document.querySelectorAll(`${panel} button`)].find((b) => b.textContent.trim() === "Save")?.disabled === false, PANEL);
        await clickText(PANEL, "Save");
        const version = await settle(() => canonicalVersion(PROBE_CARD), (v) => v === "1.1.0");
        out.version = version;
        expect("saved as its next revision", version === "1.1.0", "1.1.0", version);
        expect("one write", JSON.stringify(await writesSeen()) === JSON.stringify(["genui.custom.save"]), ["genui.custom.save"], await writesSeen());
        const purpose = JSON.parse((await rpc("genui.manager.details", { id: PROBE_CARD }))?.definition ?? "{}").purpose;
        expect("the edit is what was saved", purpose === next.purpose, next.purpose, purpose);
      }
    }
  } else if (PHASE === "add-files") {
    await openAdd(false);
    const state = await page.evaluate((panel) => ({
      checked: [...document.querySelectorAll(`${panel} [role="radio"]`)].map((r) => [r.textContent.trim(), r.getAttribute("aria-checked")]),
      file: document.querySelector(`${panel} input[type="file"]`) !== null,
    }), PANEL);
    out.add = state;
    expect("Files first and checked", JSON.stringify(state.checked) === JSON.stringify([["Files", "true"], ["An installed plugin", "false"]]), [["Files", "true"], ["An installed plugin", "false"]], state.checked);
    expect("the file chooser", state.file, true, state.file);
    await scrollTo(PANEL);
  } else if (PHASE === "add-plugin") {
    await countWrites();
    await openAdd(true);
    const options = await pluginOptions();
    out.options = options;
    const texts = options.map((o) => o.text);
    expect("both fixture providers, as Name (ID)", texts.includes(PROVIDER.label) && texts.includes(PROVIDER_NONE.label), [PROVIDER.label, PROVIDER_NONE.label], texts);
    expect("not GenUI Next itself", !options.some((o) => o.value === "genui-next"), "absent", options);
    expect("nothing checked yet", (await buttonState(PANEL, "Add library"))?.disabled === true, true, await buttonState(PANEL, "Add library"));
    expect("nothing written", (await writesSeen()).length === 0, [], await writesSeen());
    await scrollTo(PANEL);
  } else if (PHASE === "add-refused") {
    if ((await pluginOptions()).length === 0) await openAdd(true);
    await countWrites();
    await checkPlugin(PROVIDER_NONE.id);
    const alert = await until("the refusal", (panel) => document.querySelector(`${panel} [role="alert"]`)?.textContent ?? null, PANEL);
    out.alert = alert;
    expect("provider-none, listed", (alert ?? "").includes("provider-none"), "provider-none", alert);
    const from = `From ${PROVIDER_NONE.label}. Nothing was added.`;
    expect("under the plugin's name", (await panelText())?.includes(from), from, await panelText());
    expect("Add stays off", (await buttonState(PANEL, "Add library"))?.disabled === true, true, await buttonState(PANEL, "Add library"));
    expect("nothing written", (await writesSeen()).length === 0, [], await writesSeen());
    await scrollTo(PANEL);
  } else if (PHASE === "add-checked") {
    if ((await pluginOptions()).length === 0) await openAdd(true);
    await countWrites();
    await checkPlugin(PROVIDER.id);
    const review = await until("the review", ([panel, pack]) => (document.querySelector(panel)?.textContent.includes(`${pack}: new, revision 1`) ? document.querySelector(panel).textContent : null), [PANEL, PROVIDED_PACK]);
    out.review = review;
    expect("the pack, new at revision 1, and what it adds", review !== null && /Added \(\d+\)/.test(review), `${PROVIDED_PACK}: new, revision 1 · Added (n)`, review);
    expect("Add on", (await buttonState(PANEL, "Add library"))?.disabled === false, false, await buttonState(PANEL, "Add library"));
    expect("nothing written", (await writesSeen()).length === 0, [], await writesSeen());
    await scrollTo(PANEL);
  } else if (PHASE === "add-done") {
    await countWrites();
    await clickText(PANEL, "Add library");
    const installed = await settle(async () => (await manager()).libraries.some((l) => l.id === PROVIDED_PACK), (yes) => yes);
    out.installed = installed;
    expect("the library is installed", installed, true, installed);
    expect("one write", JSON.stringify(await writesSeen()) === JSON.stringify(["genui.import.commit"]), ["genui.import.commit"], await writesSeen());
    const closed = await until("the panel closed", (panel) => document.querySelector(panel) === null, PANEL);
    expect("the panel closes", closed === true, true, closed);
    const listed = await until("its row", (pack) => [...document.querySelectorAll("[data-gnx-components] code")].some((c) => c.textContent.trim() === pack), PROVIDED_PACK);
    expect("its row is listed", listed === true, true, listed);
    await page.evaluate((pack) => [...document.querySelectorAll("[data-gnx-components] code")].find((c) => c.textContent.trim() === pack)?.scrollIntoView({ block: "center" }), PROVIDED_PACK);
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
    await scrollTo('[data-gnx-style] [role="radiogroup"][aria-label="Density"]');
    await sleep(300);
    const card = await drawnView(SAMPLE, "core.card");
    const width = await page.evaluate(() => window.innerWidth);
    out.sample = { card, width };
    expect("the sample fits the width", card !== null && card.right <= width, `right edge at most ${width}`, card);
  } else if (PHASE === "add-narrow") {
    await openAdd(true);
    const layout = await page.evaluate((panel) => {
      const select = document.querySelector(`${panel} select`);
      const check = [...document.querySelectorAll(`${panel} button`)].find((b) => b.textContent.trim() === "Check");
      const rect = (el) => (el ? (({ top, bottom, left, right }) => ({ top: Math.round(top), bottom: Math.round(bottom), left: Math.round(left), right: Math.round(right) }))(el.getBoundingClientRect()) : null);
      return { select: rect(select), check: rect(check), width: window.innerWidth };
    }, PANEL);
    out.layout = layout;
    expect("the select fits the width", layout.select !== null && layout.select.right <= layout.width, `right edge at most ${layout.width}`, layout.select);
    expect("Check sits below the select", layout.check !== null && layout.select !== null && layout.check.top >= layout.select.bottom, "below", layout);
    await scrollTo(PANEL);
  } else if (PHASE === "restore") {
    let answer = await manager();
    const basis = () => ({ epoch: answer.stamp.epoch, revision: answer.stamp.revision });
    if (answer.components.find((c) => c.id === METRIC)?.status === "component-off") await apply({ kind: "components", ids: [METRIC], on: true });
    if ((await rpc("genui.manager.details", { id: TABLE }))?.binding != null) await apply({ kind: "bind", id: TABLE, implementation: "canonical" });
    answer = await manager();
    if (answer.style.perComponent[CARD]?.density?.own) await rpc("genui.style.set", { expected: basis(), leaf: "density", value: null, component: CARD });
    answer = await manager();
    if (answer.style.shared.density.own) await rpc("genui.style.set", { expected: basis(), leaf: "density", value: null });
    answer = await manager();
    if (answer.components.some((c) => c.id === PROBE_CARD)) {
      const expected = answer.libraries.find((l) => l.origin === "custom")?.revision ?? null;
      const shown = await rpc("genui.custom.previewRemove", { contractId: PROBE_CARD, expected });
      if (shown.ok) await rpc("genui.custom.remove", { contractId: PROBE_CARD, expected, preview: shown.preview });
    }
    if ((await manager()).libraries.some((l) => l.id === PROVIDED_PACK)) {
      const shown = await rpc("genui.library.remove", { packId: PROVIDED_PACK, preview: true });
      if (shown.ok) await rpc("genui.library.remove", { packId: PROVIDED_PACK, preview: false, expect: shown.value.token });
    }
    const wasOn = await page.evaluate(() => sessionStorage.getItem("gnxProbeCustomWasOn"));
    if (wasOn === "false" && (await manager()).libraries.find((l) => l.origin === "custom")?.on === true) await apply({ kind: "disable", packs: ["custom"] });
    const after = await manager();
    const binding = (await rpc("genui.manager.details", { id: TABLE }))?.binding ?? null;
    out.restored = {
      metric: after.components.find((c) => c.id === METRIC)?.status,
      density: after.style.shared.density,
      card: after.style.perComponent[CARD]?.density ?? null,
      binding,
      custom: after.components.some((c) => c.id === PROBE_CARD),
      provided: (await manager()).libraries.some((l) => l.id === PROVIDED_PACK),
      customLibrary: { wasOn, on: (await manager()).libraries.find((l) => l.origin === "custom")?.on ?? null },
    };
    expect("the Metric back on", out.restored.metric === "callable", "callable", out.restored.metric);
    expect("Density inherited", out.restored.density.own === false, false, out.restored.density);
    expect("the card's Density inherited", out.restored.card === null || out.restored.card.own === false, "not own", out.restored.card);
    expect("the Table unbound", binding === null, null, binding);
    expect("the custom definition removed", out.restored.custom === false, false, out.restored.custom);
    expect("the provider's library removed", out.restored.provided === false, false, out.restored.provided);
    expect("the Custom library as it was", wasOn === null || out.restored.customLibrary.on !== true || wasOn === "true", wasOn, out.restored.customLibrary);
  } else {
    expect("a known phase", false, "open|filter|preview|confirm|batch|swap|swap-back|style|override|inherit|edit|edit-breaking|add-files|add-plugin|add-refused|add-checked|add-done|narrow|add-narrow|restore", PHASE);
  }
} catch (error) {
  expect("the phase ran", false, "no error", String(error && error.message ? error.message : error));
}

JSON.stringify({ probe: "components", phase: PHASE, path: PATH, pass: failures.length === 0, failures, ...out }, null, 1);
