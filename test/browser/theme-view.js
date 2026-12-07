// Live check of the plugin's settings area and its Theme view, for the live
// runner on a disposable BB instance (the runner passes `browser`, BASE and
// PARAMS). The runner calls it once per phase on the same page, in order, and
// takes a screenshot after each.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     phase: "wide" | "keyboard" | "edit-return" | "preview" | "narrow" | "rows-<width>" | "reset" | "restore",
//     path: "/settings/plugins/genui-next",   // the plugin's settings page
//     timeoutMs: 20000,                        // how long to wait for the area, optional
//   };
//
// Phases:
//   wide         Seeds one personal setting (background glass 30%, kept to
//                restore), opens the page at 1400×900 and checks the tab list
//                (Theme first and selected, one Tab stop, no picker), the
//                header for a palette without a preset, the Glass row and the
//                colour row's link to BB Appearance.
//   keyboard     Arrow, End and Home on the tab list move and activate, focus
//                stays on the tab; ends on Theme.
//   edit-return  Filter "Your edits", Edit Glass: Background opens with focus
//                in the Glass control; Back to Theme restores the filter and
//                focuses the row's Edit.
//   preview      Chat and Component samples, Dark then Light mode: the class
//                lands on the sample only; the page's classes do not change.
//   narrow       At each width, exactly one navigation control is exposed and
//                the tabs, when shown, are not clipped. 700 px is 1400 px at
//                200% zoom. Then the viewport narrows 20 px at a time from
//                420 px until the tabs no longer fit (the short labels fit
//                at 420): there the picker, labelled Settings section,
//                replaces them and reaches every view.
//   rows-<width> At that viewport width (700 is 1400 px at 200% zoom; 390 and
//                320 are phones), every setting row keeps its actions inside
//                the row and clear of its values, and the view does not
//                scroll sideways. A plain palette has no row with Details or a
//                long reset label, so the phase gives the Glass row both in
//                the DOM only, the widest a row's actions get: a copy of its
//                Edit button labelled Details, and its reset label lengthened
//                to a long theme value. Below 40rem of the view's width rows
//                must stack, with the actions under the values. The page is
//                left so for the screenshot; the next render puts it back.
//   reset        Back at 1400 px with "Your edits": Reset setting on Glass is a
//                checked write; the row leaves the filter and focus moves to
//                the next row shown, else the previous, else the filter; the
//                server holds the default.
//   restore      Puts the seeded setting back (PARAMS.originalGlass, from
//                wide's result) and checks it. The seed must last across the
//                phases for their screenshots, so it is put back here rather
//                than in each phase's finally; the runner runs restore after
//                the phases whatever happened, and skips it when wide never
//                read the value. Without a number it writes nothing and
//                reports `skipped`.
//
// Returns { probe, phase, path, pass, failures: [{ check, expected, actual }], ... }.
// Writes only background glass, through the plugin's RPC, and restores it.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.phase !== "string") throw new Error("Prefix the script with const PARAMS = { phase, path };");
const PHASE = PARAMS.phase;
const PATH = PARAMS.path ?? "/settings/plugins/genui-next";
const TIMEOUT_MS = PARAMS.timeoutMs ?? 20000;
const SEED_GLASS = 0.3;
// The settings views in registry order. The keyboard rows and the picker's reach follow it.
const VIEWS = ["Theme", "Background", "Chat", "Fonts", "Generative UI"];
/** Each view's id, by label: the picker's option values. */
const VIEW_IDS = { Theme: "theme", Background: "background", Chat: "chat", Fonts: "fonts", "Generative UI": "genui" };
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

/** Polls `fn` in the page until it returns a truthy value or the time runs out. */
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

/** Two animation frames: a resize's ResizeObserver callback and React's render have run. */
const frames = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

/** What the area shows now: navigation, selected view, focus and the Theme view's state. */
const snapshot = () =>
  page.evaluate(() => {
    const tablist = document.querySelector('[role="tablist"][aria-label="Settings section"]');
    const picker = [...document.querySelectorAll("label")].find((label) => label.textContent.trim().startsWith("Settings section"))?.querySelector("select") ?? null;
    const tabs = tablist === null ? [] : [...tablist.querySelectorAll('[role="tab"]')];
    const active = document.activeElement;
    const show = [...document.querySelectorAll("label")].find((label) => label.textContent.trim().startsWith("Show"))?.querySelector("select") ?? null;
    const row = (path) => {
      const element = document.querySelector(`[data-gnx-row="${path}"]`);
      return element === null ? null : [...element.querySelectorAll("td")].map((cell) => (cell.querySelector("[data-gnx-value]") ?? cell).textContent.trim());
    };
    return {
      tabs: tabs.map((tab) => ({ label: tab.textContent.trim(), selected: tab.getAttribute("aria-selected"), tabIndex: tab.tabIndex })),
      tablistClipped: tablist === null ? null : tablist.scrollWidth > tablist.clientWidth + 1,
      picker: picker === null ? null : { value: picker.value, options: [...picker.options].map((option) => option.textContent) },
      view: document.querySelector("[data-gnx-view]")?.getAttribute("data-gnx-view") ?? null,
      focus: {
        tab: active?.getAttribute("role") === "tab" ? active.textContent.trim() : null,
        picker: picker !== null && active === picker,
        show: show !== null && active === show,
        leaf: active?.closest("[data-gnx-leaf]")?.getAttribute("data-gnx-leaf") ?? null,
        label: active?.getAttribute("aria-label") ?? null,
        row: active?.getAttribute("data-gnx-row") ?? null,
      },
      filter: show?.value ?? null,
      heading: document.querySelector("[data-gnx-view] h3")?.textContent.trim() ?? null,
      status: document.querySelector('[data-gnx-view] [role="status"]')?.textContent.trim() ?? null,
      glass: row("background.glass"),
      colours: (() => {
        const element = document.querySelector('[data-gnx-row="colours"]');
        return element === null ? null : { link: element.querySelector("a")?.getAttribute("href") ?? null, buttons: element.querySelectorAll("button").length };
      })(),
      rootClass: document.documentElement.className,
      preview: (() => {
        const element = document.querySelector("[data-gnx-preview]");
        return element === null ? null : { sample: element.getAttribute("data-gnx-preview"), className: element.className };
      })(),
    };
  });

const clickByLabel = (label) =>
  page.evaluate((label) => {
    const element = [...document.querySelectorAll("button, a, [role=tab], [role=radio]")].find((candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent.trim()) === label);
    if (element === undefined) return false;
    element.click();
    return true;
  }, label);

const setSelect = (labelText, value) =>
  page.evaluate(
    ([labelText, value]) => {
      const select = [...document.querySelectorAll("label")].find((label) => label.textContent.trim().startsWith(labelText))?.querySelector("select");
      if (select === undefined) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
      setter.call(select, value);
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    },
    [labelText, value],
  );

/** Opens the plugin's settings page and waits for the area; follows a Settings tab if BB shows one first. */
async function openArea() {
  await page.goto(`${origin}${PATH}`, { waitUntil: "networkidle2" });
  const area = () => document.querySelector("[data-gnx-view]") !== null;
  if (await until("the settings area", area, null, 6000)) return "direct";
  failures.pop();
  const followed = await page.evaluate(() => {
    const candidate = [...document.querySelectorAll("[role=tab], button, a")].find((element) => element.textContent.trim() === "Settings");
    if (candidate === undefined) return false;
    candidate.click();
    return true;
  });
  await until("the settings area", area);
  return followed ? "via the Settings tab" : "not found";
}

try {
  if (PHASE === "wide") {
    await page.setViewport({ width: 1400, height: 900 });
    await page.goto(`${origin}/`, { waitUntil: "networkidle2" });
    const before = await rpc("background.get", null);
    out.originalGlass = before.settings.glass;
    await rpc("background.updateSettings", { glass: SEED_GLASS });
    out.reached = await openArea();
    await until("the Glass row", () => document.querySelector('[data-gnx-row="background.glass"]') !== null);
    const s = await snapshot();
    out.snapshot = s;
    expect("tabs in registry order", JSON.stringify(s.tabs.map((tab) => tab.label)) === JSON.stringify(VIEWS), VIEWS, s.tabs.map((tab) => tab.label));
    expect("Theme selected on entry", s.tabs[0]?.selected === "true" && s.view === "theme", "theme", s.view);
    expect("one Tab stop", s.tabs.filter((tab) => tab.tabIndex === 0).length === 1 && s.tabs[0]?.tabIndex === 0, [0, -1, -1], s.tabs.map((tab) => tab.tabIndex));
    expect("no picker beside the tabs", s.picker === null, null, s.picker);
    expect("tabs not clipped", s.tablistClipped === false, false, s.tablistClipped);
    expect("header for a palette without a preset", s.status === "Colours from BB · No preset", "Colours from BB · No preset", s.status);
    expect("Glass row: no theme value, 30% in use, your setting", s.glass?.slice(0, 4).join("|") === "Glass|—|30%|Your setting", "Glass|—|30%|Your setting", s.glass);
    expect("colour row links to BB Appearance, no editor", s.colours?.link?.endsWith("/settings/appearance") === true && s.colours.buttons === 0, "/settings/appearance, 0 buttons", s.colours);
  } else if (PHASE === "keyboard") {
    await page.evaluate(() => document.querySelector('[role="tab"][aria-selected="true"]')?.focus());
    const steps = [
      ["ArrowRight", VIEWS[1]],
      ["End", VIEWS.at(-1)],
      ["ArrowRight", VIEWS[0]],
      ["ArrowLeft", VIEWS.at(-1)],
      ["Home", VIEWS[0]],
    ];
    out.steps = [];
    for (const [key, label] of steps) {
      await page.keyboard.press(key);
      await until(`${label} selected after ${key}`, (label) => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent.trim() === label, label);
      const s = await snapshot();
      out.steps.push({ key, focus: s.focus.tab, selected: s.tabs.find((tab) => tab.selected === "true")?.label ?? null });
      expect(`${key} focuses and selects ${label}`, s.focus.tab === label && s.tabs.find((tab) => tab.selected === "true")?.label === label, label, out.steps.at(-1));
    }
    await until("the Theme view again", () => document.querySelector('[data-gnx-row="background.glass"]') !== null);
  } else if (PHASE === "edit-return") {
    expect("filter set to Your edits", await setSelect("Show", "edits"), true, false);
    await until("the Edit Glass action", () => document.querySelector('[aria-label="Edit Glass in Background"]') !== null);
    expect("Edit Glass clicked", await clickByLabel("Edit Glass in Background"), true, false);
    const opened = await until("focus in the Glass control", () => document.activeElement?.closest('[data-gnx-leaf="background.glass"]') !== null);
    const atOwner = await snapshot();
    out.atOwner = { view: atOwner.view, focus: atOwner.focus };
    expect("Background opened at the Glass control", opened !== null && atOwner.view === "background" && atOwner.focus.leaf === "background.glass", "background / background.glass", out.atOwner);
    expect("Back to Theme clicked", await clickByLabel("Back to Theme"), true, false);
    await until("focus back on the row's Edit", () => document.activeElement?.getAttribute("aria-label") === "Edit Glass in Background");
    const back = await snapshot();
    out.back = { view: back.view, filter: back.filter, focus: back.focus };
    expect("Back to Theme restores the filter and the row", back.view === "theme" && back.filter === "edits" && back.focus.label === "Edit Glass in Background", "theme / edits / Edit Glass in Background", out.back);
  } else if (PHASE === "preview") {
    const rootBefore = (await snapshot()).rootClass;
    out.samples = [];
    for (const label of ["Chat", "Component", "New thread"]) {
      await page.evaluate((label) => {
        const radio = [...document.querySelectorAll('input[type="radio"]')].find((input) => input.closest("label")?.textContent.trim() === label);
        radio?.click();
      }, label);
      const sample = { Chat: "chat", Component: "component", "New thread": "new-thread" }[label];
      await until(`the ${label} sample`, (sample) => document.querySelector("[data-gnx-preview]")?.getAttribute("data-gnx-preview") === sample, sample);
      out.samples.push((await snapshot()).preview?.sample ?? null);
    }
    expect("samples switch", JSON.stringify(out.samples) === JSON.stringify(["chat", "component", "new-thread"]), ["chat", "component", "new-thread"], out.samples);
    await page.evaluate(() => {
      const radio = [...document.querySelectorAll('input[type="radio"]')].find((input) => input.closest("label")?.textContent.trim() === "Chat");
      radio?.click();
    });
    for (const mode of ["dark", "light"]) {
      await setSelect("Mode", mode);
      await until(`${mode} on the sample`, (mode) => document.querySelector("[data-gnx-preview]")?.classList.contains(mode) === true, mode);
      const s = await snapshot();
      expect(`${mode} mode on the sample only`, s.preview?.className.split(/\s+/).includes(mode) === true && s.rootClass === rootBefore, `${mode} on the sample, page "${rootBefore}"`, { sample: s.preview?.className, page: s.rootClass });
    }
    // Left in light mode on the Chat sample for the screenshot; the page's mode is untouched.
    out.rootClass = rootBefore;
  } else if (PHASE === "narrow") {
    out.widths = [];
    for (const width of [1400, 1000, 700, 520, 420]) {
      await page.setViewport({ width, height: 900 });
      await frames();
      const s = await snapshot();
      const exposed = (s.tabs.length > 0 ? 1 : 0) + (s.picker === null ? 0 : 1);
      out.widths.push({ width, nav: s.picker === null ? "tabs" : "picker", clipped: s.tablistClipped, view: s.view });
      expect(`${width} px: exactly one navigation control`, exposed === 1, 1, exposed);
      if (s.tabs.length > 0) expect(`${width} px: tabs not clipped`, s.tablistClipped === false, false, s.tablistClipped);
    }
    let s = await snapshot();
    for (let width = 400; s.picker === null && width >= 200; width -= 20) {
      await page.setViewport({ width, height: 900 });
      await frames();
      s = await snapshot();
      const exposed = (s.tabs.length > 0 ? 1 : 0) + (s.picker === null ? 0 : 1);
      out.widths.push({ width, nav: s.picker === null ? "tabs" : "picker", clipped: s.tablistClipped, view: s.view });
      expect(`${width} px: exactly one navigation control`, exposed === 1, 1, exposed);
      if (s.tabs.length > 0) expect(`${width} px: tabs not clipped`, s.tablistClipped === false, false, s.tablistClipped);
    }
    out.pickerFrom = s.picker === null ? null : out.widths.at(-1).width;
    expect("the picker, labelled Settings section, once the tabs do not fit", s.picker !== null && JSON.stringify(s.picker.options) === JSON.stringify(VIEWS), VIEWS, s.picker);
    out.reachable = [];
    for (const [value, label] of [...VIEWS.slice(1), VIEWS[0]].map((label) => [VIEW_IDS[label], label])) {
      await setSelect("Settings section", value);
      const shown = await until(`${label} from the picker`, (value) => document.querySelector(`[data-gnx-view="${value}"] [data-gnx-view-body]`)?.childElementCount > 0, value);
      out.reachable.push({ value, shown: shown === true });
    }
  } else if (/^rows-\d+$/.test(PHASE)) {
    const width = Number(PHASE.slice("rows-".length));
    await page.setViewport({ width, height: 900 });
    await frames();
    await setSelect("Settings section", "theme").catch(() => false);
    await until("the Glass row", () => document.querySelector('[data-gnx-row="background.glass"]') !== null);
    await frames();
    const layout = await page.evaluate(() => {
      const LONG = "Use https://example.com/themes/rain/a-long-clip-name-for-the-evening-theme.webm";
      const glass = document.querySelector('[data-gnx-row="background.glass"]');
      const actions = glass?.querySelector('[role="cell"]:last-child > div');
      if (actions && !actions.querySelector("[data-probe-details]")) {
        const edit = actions.querySelector("[data-gnx-edit]");
        if (edit) {
          const details = edit.cloneNode(true);
          details.setAttribute("data-probe-details", "");
          details.removeAttribute("data-gnx-edit");
          details.textContent = "Details";
          actions.insertBefore(details, actions.firstChild);
        }
      }
      const label = glass?.querySelector('[aria-label^="Glass:"] .truncate');
      if (label) label.textContent = LONG;
      const view = document.querySelector("[data-gnx-theme-view]");
      const rect = (element) => {
        const r = element.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      };
      const overlaps = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
      const rows = [...document.querySelectorAll("[data-gnx-theme-view] [data-gnx-row]")].filter((row) => row.getBoundingClientRect().height > 0);
      const problems = [];
      for (const row of rows) {
        const cells = [...row.querySelectorAll(':scope > [role="cell"]')];
        const values = cells.slice(0, 4).map(rect);
        const box = rect(row);
        const buttons = [...cells.at(-1).querySelectorAll("button, a")].map((button) => ({ text: button.textContent.trim().slice(0, 40), ...rect(button) }));
        for (const button of buttons) {
          if (button.left < box.left - 1 || button.right > box.right + 1) problems.push({ row: row.getAttribute("data-gnx-row"), button: button.text, issue: "outside the row" });
          if (values.some((value) => overlaps(button, value))) problems.push({ row: row.getAttribute("data-gnx-row"), button: button.text, issue: "over a value" });
        }
        const stacked = getComputedStyle(row).display === "flex";
        if (stacked && buttons.length > 0 && Math.min(...buttons.map((b) => b.top)) < Math.max(...values.map((v) => v.bottom)) - 1) {
          problems.push({ row: row.getAttribute("data-gnx-row"), issue: "actions not below the values" });
        }
      }
      const glassCells = glass ? [...glass.querySelectorAll(':scope > [role="cell"]')] : [];
      return {
        viewWidth: view ? Math.round(view.getBoundingClientRect().width) : null,
        sideways: view ? view.scrollWidth > view.clientWidth + 1 : null,
        pageSideways: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        stacked: glass ? getComputedStyle(glass).display === "flex" : null,
        labelsShown: glassCells.slice(1, 4).map((cell) => {
          const label = cell.querySelector("[data-gnx-label]");
          return label !== null && getComputedStyle(label).display !== "none" ? label.textContent : null;
        }),
        glassButtons: [...(glass?.querySelectorAll('[role="cell"]:last-child button') ?? [])].map((button) => button.textContent.trim().slice(0, 30)),
        rows: rows.length,
        problems,
      };
    });
    out.width = width;
    out.layout = layout;
    expect(`${width} px: the Glass row has Details, a long reset and Edit`, layout.glassButtons.length === 3, 3, layout.glassButtons);
    expect(`${width} px: no action outside its row or over a value`, layout.problems.length === 0, [], layout.problems);
    expect(`${width} px: the view does not scroll sideways`, layout.sideways === false && layout.pageSideways === false, false, { view: layout.sideways, page: layout.pageSideways });
    if (layout.viewWidth !== null && layout.viewWidth < 640) {
      expect(`${width} px: rows stack below 40rem of view width`, layout.stacked === true, true, layout.stacked);
      expect(`${width} px: values labelled when stacked`, JSON.stringify(layout.labelsShown) === JSON.stringify(["Theme value", "In use", "Source"]), ["Theme value", "In use", "Source"], layout.labelsShown);
    } else {
      expect(`${width} px: rows stay a table at 40rem or more`, layout.stacked === false, false, layout.stacked);
    }
  } else if (PHASE === "reset") {
    // The rows phases' copy of Edit is not React's; take it out before React renders that row again.
    await page.evaluate(() => document.querySelectorAll("[data-probe-details]").forEach((element) => element.remove()));
    await page.setViewport({ width: 1400, height: 900 });
    await until("the Glass row", () => document.querySelector('[data-gnx-row="background.glass"]') !== null);
    await frames();
    await setSelect("Show", "edits");
    await until("the Glass reset", () => document.querySelector('[aria-label="Glass: reset to the default, 0%"]') !== null);
    // Where focus belongs once Glass leaves "Your edits": the next row shown, else the previous, else the filter.
    const order = await page.evaluate(() => [...document.querySelectorAll("[data-gnx-theme-view] [data-gnx-row]")].map((row) => row.getAttribute("data-gnx-row")).filter((path) => path !== "colours"));
    const at = order.indexOf("background.glass");
    const nearest = order[at + 1] ?? order[at - 1] ?? null;
    out.expectedFocus = nearest ?? "the Show filter";
    expect("Reset setting on Glass clicked", await clickByLabel("Glass: reset to the default, 0%"), true, false);
    await until("the Glass row leaving Your edits", () => document.querySelector('[data-gnx-row="background.glass"]') === null);
    await until("focus placed", (nearest) => (nearest === null ? document.activeElement?.tagName === "SELECT" : document.activeElement?.getAttribute("data-gnx-row") === nearest), nearest, 5000);
    const s = await snapshot();
    out.focus = s.focus;
    expect(
      "focus moves to the next row shown, else the previous, else the filter",
      nearest === null ? s.focus.show === true : s.focus.row === nearest,
      out.expectedFocus,
      s.focus,
    );
    const after = await rpc("background.get", null);
    out.serverGlass = after.settings.glass;
    expect("the server holds the default", after.settings.glass === 0, 0, after.settings.glass);
  } else if (PHASE === "restore") {
    await page.setViewport({ width: 1400, height: 900 });
    const original = PARAMS.originalGlass;
    if (typeof original !== "number") {
      // wide never read it (it failed first), so there is nothing known to put back; writing a guess would be a change.
      out.skipped = "the original glass was never read";
    } else {
      await rpc("background.updateSettings", { glass: original });
      const after = await rpc("background.get", null);
      out.restoredGlass = after.settings.glass;
      expect("glass restored", after.settings.glass === original, original, after.settings.glass);
    }
  } else {
    expect("a known phase", false, "wide|keyboard|edit-return|preview|narrow|rows-<width>|reset|restore", PHASE);
  }
} catch (error) {
  expect("the phase ran", false, "no error", String(error && error.message ? error.message : error));
}

JSON.stringify({ probe: "theme-view", phase: PHASE, path: PATH, pass: failures.length === 0, failures, ...out }, null, 1);
