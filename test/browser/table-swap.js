// Live check of a Table binding swap in a mounted fence, for the live runner
// on a disposable BB instance (the runner passes `browser`, BASE and PARAMS).
// The runner changes the binding between steps with
// `bb genui-next genui component bind core/table@1 <implementation> --json`.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     step: "before" | "after" | "back" | "look" | "keyboard",
//     path: "/projects/<p>/threads/<t>",  // a thread whose reply holds the fence below (keyboard: the wide one)
//     expect: "core.table" | "core.table-stacked",  // the view the Table must show
//     bundleHash: "<16 hex>",  // the installed bundle's hash, from bb plugin install
//     timeoutMs: 25000,  // how long to wait for the fence or the swap, optional
//     settleMs: 1500,    // after/back: how long to keep watching requests once the view shows, optional
//     scheme: "light" | "dark",  // look, keyboard: the colour scheme the page is asked for
//     width: 1400,               // look, keyboard: the viewport width
//   };
//
// The reply holds one fence:
//
//   root = CoreCardV1("Checks", [table, note])
//   table = CoreTableV1(["Check", "Result", "Time"], [...3 rows], "Checks", CoreTextV1("2 of 3 passed."))
//   note = CoreTextV1("Bound by the live check.")
//
// The keyboard step reads another thread, whose reply holds a Table too wide for
// a narrow pane:
//
//   root = CoreCardV1("Release status", [table])
//   table = CoreTableV1(["Service", "Region", "Owner", "Status", "Last deploy", "Notes"], [...rows], "Deployments")
//
// Steps, on one page:
// - before: the page loads and the Table shows through `expect`, inside the
//   message. The probe reads the table from Chrome's accessibility tree (its
//   name, column headers and each row's cells), marks the fence's frame,
//   types a draft into the thread's composer and leaves it focused, and starts
//   recording every resource the page loads.
// - after, back (the runner has just changed the binding): the Table shows
//   through `expect` in the same frame node, with the same accessible table;
//   the note and card are still there; the draft is still in the composer,
//   which still has focus. Since the previous step the page made exactly one
//   `genui.activeSet` read; besides it only theme-sync's catch-up re-reads
//   (background.get, chat.get, fonts.get, at most once each, see CATCH_UP),
//   and no request to the plugin's own assets (other than the empty ci-info
//   orphan chunk) or another origin. BB's own requests are counted, not failed.
// - look: for design review. The page is asked for `scheme` at `width`, loads
//   `path` again and shows the Table through `expect`; the runner takes the
//   screenshot.
// - keyboard: for the grid (`expect` core.table) in a narrow pane. The page is
//   asked for `scheme` at `width` and loads the wide thread. The probe focuses the
//   card's title (the element before the grid) and presses Tab: focus must land on the
//   grid's scroller with a keyboard focus ring, and the grid must overflow it.
//   It then presses ArrowRight until the table's last column shows inside the
//   scroller (or the scroller stops moving), and records the scroller's
//   scrollLeft and the last column's bounds before and after. The page must not
//   scroll sideways, every ancestor of the scroller (the thread among them)
//   keeps its own scrollLeft, and the card stays within the pane. Focus is left
//   on the scroller for the runner's screenshot.
//
// DOM: inside the rendered fence only div, section, header, h3, p, span, ul,
// li, table, caption, thead, tbody, tr, th and td, with class, role, aria-*
// and data-*, th's scope="col" and tabindex="0" on the grid's scroller. One id
// is allowed: on the answers' status line (p, role status,
// data-gnx-answer-status), only in the form React's useId gives on the client.
//
// Every step fails on a page error. Settings are never written.
//
// Returns { probe, step, path, pass, failures: [{ check, expected, actual }], table, requests,
// keyboard: { before, after, presses } on the keyboard step, ... }.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.path !== "string") throw new Error("Prefix the script with const PARAMS = { step, path, expect, bundleHash };");
const STEPS = ["before", "after", "back", "look", "keyboard"];
if (!STEPS.includes(PARAMS.step)) throw new Error(`PARAMS.step is one of ${STEPS.join(", ")}`);
const VIEWS = ["core.table", "core.table-stacked"];
if (!VIEWS.includes(PARAMS.expect)) throw new Error(`PARAMS.expect is one of ${VIEWS.join(", ")}`);
if (typeof PARAMS.bundleHash !== "string" || !/^[a-f0-9]{16}$/.test(PARAMS.bundleHash)) throw new Error("PARAMS.bundleHash is the installed bundle's 16-hex hash");
const VIEWPORT = PARAMS.step === "look" || PARAMS.step === "keyboard";
if (VIEWPORT && (!["light", "dark"].includes(PARAMS.scheme) || !Number.isInteger(PARAMS.width) || PARAMS.width < 320 || PARAMS.width > 3840)) {
  throw new Error(`${PARAMS.step} needs PARAMS.scheme (light or dark) and PARAMS.width (320 to 3840)`);
}
if (PARAMS.step === "keyboard" && PARAMS.expect !== "core.table") throw new Error("keyboard reads the grid: PARAMS.expect is core.table");
const STEP = PARAMS.step;
const PATH = PARAMS.path;
const EXPECT = PARAMS.expect;
const TIMEOUT_MS = PARAMS.timeoutMs ?? 25000;
const SETTLE_MS = PARAMS.settleMs ?? 1500;
const DRAFT = "Half-written reply";
const COMPOSER = "[data-follow-up-composer] [contenteditable]";
const PLUGIN_HTTP = "/api/v1/plugins/genui-next/";
const ACTIVE_SET = `${PLUGIN_HTTP}rpc/genui.activeSet`;
// theme-sync's catch-up: when its poll run ends past the last signal (here, the swap's write, which
// signals only the appearance channel), it signals that seq on every feature channel, and each panel
// that has not seen it re-reads once. Allowed, at most once each, and recorded.
const CATCH_UP = ["background.get", "chat.get", "fonts.get"].map((method) => `${PLUGIN_HTTP}rpc/${method}`);
const OWN_ASSETS = `/plugin-app-assets/${PARAMS.bundleHash}/`;
const ORPHAN = /\/chunks\/ci-info-[A-Z0-9]{8}\.js$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// keyboard: how many ArrowRight presses at most, and how many in a row may leave the scroller where it was.
const MAX_PRESSES = 60;
const STILL_PRESSES = 3;
const page = await browser.getPage("main");
const failures = [];
const expect = (check, ok, expected, actual) => {
  if (!ok) failures.push({ check, expected, actual });
  return ok;
};
const origin = new URL(BASE).origin;
const errors = [];
const onError = (error) => errors.push(String(error?.message ?? error));

/** What the page shows of the Table fence. Runs in the page: self-contained. */
const report = () => {
  const TAGS = new Set(["DIV", "SECTION", "HEADER", "H3", "P", "SPAN", "UL", "LI", "TABLE", "CAPTION", "THEAD", "TBODY", "TR", "TH", "TD"]);
  const REACT_ID = /^(?::r[0-9a-v]+:|«r[0-9a-v]+»|_r_[0-9a-v]+_)$/;
  const statusId = (element) =>
    element.tagName === "P" && element.getAttribute("role") === "status" && element.hasAttribute("data-gnx-answer-status") && REACT_ID.test(element.getAttribute("id") ?? "");
  const allowedAttribute = (element, name) =>
    (name === "id" && statusId(element)) ||
    name === "class" ||
    name === "role" ||
    name.startsWith("aria-") ||
    name.startsWith("data-") ||
    (name === "scope" && element.tagName === "TH" && element.getAttribute("scope") === "col") ||
    (name === "tabindex" && element.getAttribute("tabindex") === "0" && element.parentElement?.getAttribute("data-gnx-fence-view") === "core.table");
  const view = document.querySelector('[data-gnx-fence-view="core.table"], [data-gnx-fence-view="core.table-stacked"]');
  if (view === null) return null;
  const fence = view.closest('[data-gnx-fence][data-gnx-fence-state="rendered"]');
  const frame = view.closest("[data-gnx-fence-frame]");
  if (fence === null || frame === null) return null;
  const outside = [];
  for (const element of [fence, ...fence.querySelectorAll("*")]) {
    if (!TAGS.has(element.tagName)) outside.push(element.tagName.toLowerCase());
    for (const name of element.getAttributeNames()) if (!allowedAttribute(element, name)) outside.push(`${element.tagName.toLowerCase()}[${name}]`);
  }
  const composer = document.querySelector("[data-follow-up-composer] [contenteditable]");
  const state = window.__gnxTableSwap ?? null;
  return {
    view: view.getAttribute("data-gnx-fence-view"),
    inMessage: fence.closest("[data-message-column]") !== null,
    marked: state !== null && frame.__gnxTableSwapFrame === state.token,
    card: fence.querySelector('[data-gnx-fence-view="core.card"] h3')?.textContent ?? null,
    note: [...fence.querySelectorAll('[data-gnx-fence-view="core.text"]')].map((p) => p.textContent),
    draft: composer?.textContent ?? null,
    composerFocused: composer !== null && (document.activeElement === composer || composer.contains(document.activeElement)),
    scheme: document.documentElement.classList.contains("dark") ? "dark" : "light",
    outside,
  };
};

/**
 * keyboard: where focus is, and the grid's scroller, its last column, the card,
 * the page and the scroller's ancestors, sideways. Runs in the page: self-contained.
 */
const measure = () => {
  const scroller = document.querySelector('[data-gnx-fence-view="core.table"] > [tabindex="0"]');
  if (scroller === null) return null;
  const bounds = (element) => {
    if (element === null) return null;
    const { left, right, top, bottom } = element.getBoundingClientRect();
    return { left, right, top, bottom };
  };
  const box = bounds(scroller);
  const lastHeader = bounds(scroller.querySelector("thead tr > :last-child"));
  const lastCell = bounds(scroller.querySelector("tbody tr:last-child > :last-child"));
  const inside = (b) => b !== null && b.left >= box.left - 1 && b.right <= box.right + 1;
  const active = document.activeElement;
  let focusVisible = false;
  try {
    focusVisible = active === scroller && scroller.matches(":focus-visible");
  } catch {}
  const ancestors = [];
  for (let element = scroller.parentElement; element !== null; element = element.parentElement) ancestors.push(element);
  const scrolls = (element) => {
    const style = getComputedStyle(element);
    return /auto|scroll|overlay/.test(`${style.overflowX} ${style.overflowY}`);
  };
  const thread = ancestors.find(scrolls) ?? null;
  const card = scroller.closest('[data-gnx-fence-view="core.card"]');
  return {
    focused: active === scroller ? "scroller" : (active?.tagName.toLowerCase() ?? null),
    focusVisible,
    scroller: { scrollLeft: scroller.scrollLeft, scrollWidth: scroller.scrollWidth, clientWidth: scroller.clientWidth, bounds: box },
    lastHeader,
    lastCell,
    lastVisible: inside(lastHeader) && inside(lastCell),
    card: bounds(card),
    page: { scrollX: window.scrollX, scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, innerWidth: window.innerWidth },
    thread: thread === null ? null : { scrollLeft: thread.scrollLeft, scrollWidth: thread.scrollWidth, clientWidth: thread.clientWidth, bounds: bounds(thread) },
    ancestorsScrollLeft: ancestors.map((element) => element.scrollLeft),
  };
};

/** Polls until the fence shows `view`, or the deadline; the last report either way. */
async function until(view, timeoutMs = TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const seen = await page.evaluate(report);
    if (seen !== null && seen.view === view) return seen;
    if (Date.now() > deadline) return seen;
    await sleep(100);
  }
}

/**
 * The table as Chrome's accessibility tree has it: its role and name, the
 * column headers, and each data row's cells, by their computed names.
 */
async function accessibleTable() {
  const handle = await page.$('[data-gnx-fence] table, [data-gnx-fence] [role="table"]');
  if (handle === null) return null;
  const root = await page.accessibility.snapshot({ root: handle, interestingOnly: false });
  if (root === null) return null;
  const rows = [];
  const walk = (node, into) => {
    if (node.role === "row") {
      const cells = [];
      for (const child of node.children ?? []) walk(child, cells);
      rows.push(cells);
      return;
    }
    if (into !== null && (node.role === "columnheader" || node.role === "cell" || node.role === "gridcell")) {
      into.push({ role: node.role, name: node.name ?? "" });
      return;
    }
    for (const child of node.children ?? []) walk(child, into);
  };
  walk(root, null);
  const [header = [], ...body] = rows;
  return {
    role: root.role,
    name: root.name ?? "",
    columns: header.filter((c) => c.role === "columnheader").map((c) => c.name),
    rows: body.map((cells) => cells.map((c) => c.name)),
  };
}

/** Requests the page loaded since the last mark, by kind: plugin RPC, the plugin's assets, BB's, or another origin. */
const recorded = () => {
  const state = window.__gnxTableSwap;
  return state === undefined ? null : state.urls.slice(state.mark);
};
const kindOf = (url) => {
  if (url.startsWith("data:")) return "data";
  if (url.startsWith("blob:")) return "blob";
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return "other";
  }
  if (parsed.origin !== origin) return parsed.hostname === "127.0.0.1" && parsed.pathname === "/status" ? "daemon-status" : "other";
  if (parsed.pathname === ACTIVE_SET) return "active-set";
  if (CATCH_UP.includes(parsed.pathname)) return "catch-up";
  if (parsed.pathname.startsWith(PLUGIN_HTTP)) return "plugin";
  if (parsed.pathname.includes(OWN_ASSETS)) return ORPHAN.test(parsed.pathname) ? "orphan" : "own";
  return "server";
};

let table = null;
let seen = null;
let requests = null;
let keyboard = null;
page.on("pageerror", onError);
try {
  if (STEP === "before" || STEP === "look" || STEP === "keyboard") {
    if (VIEWPORT) {
      await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: PARAMS.scheme }]);
      await page.setViewport({ width: PARAMS.width, height: 900 });
    }
    await page.goto(`${origin}${PATH}`, { waitUntil: "networkidle2" });
    seen = await until(EXPECT);
    expect(`the Table shows through ${EXPECT}, inside the message`, seen !== null && seen.view === EXPECT && seen.inMessage, { view: EXPECT, inMessage: true }, seen);
    expect("the rendered fence uses only the allowed elements and attributes", seen !== null && seen.outside.length === 0, [], seen?.outside ?? null);
    if (STEP === "look") {
      expect(`the page is ${PARAMS.scheme}`, seen !== null && seen.scheme === PARAMS.scheme, PARAMS.scheme, seen?.scheme ?? null);
      await page.evaluate(() => document.querySelector("[data-gnx-fence-frame]")?.scrollIntoView({ block: "center" }));
      await sleep(300);
    } else if (STEP === "keyboard") {
      expect(`the page is ${PARAMS.scheme}`, seen !== null && seen.scheme === PARAMS.scheme, PARAMS.scheme, seen?.scheme ?? null);
      table = await accessibleTable();
      expect("the wide table reads as Deployments, 6 columns", table !== null && table.role === "table" && table.name === "Deployments" && table.columns.length === 6, "table named Deployments, 6 columns", table);
      // Focus starts on the card's title, the element just before the grid: it is made focusable
      // (tabindex -1, out of the tab order) only for that, then left as it was. A click on it is not
      // used: BB may move focus on a click in a message, and that is BB's, not the Table's.
      const title = await page.evaluate(() => {
        const h3 = document.querySelector('[data-gnx-fence] [data-gnx-fence-view="core.card"] h3');
        if (h3 === null) return null;
        h3.scrollIntoView({ block: "center", behavior: "instant" });
        h3.setAttribute("tabindex", "-1");
        h3.focus({ preventScroll: true });
        return { focused: document.activeElement === h3 };
      });
      expect("the card has a title to start from", title !== null && title.focused, { focused: true }, title);
      if (title !== null && title.focused) {
        await page.keyboard.press("Tab");
        await page.evaluate(() => document.querySelector('[data-gnx-fence] [data-gnx-fence-view="core.card"] h3')?.removeAttribute("tabindex"));
        await sleep(300);
        const first = await page.evaluate(measure);
        let last = first;
        let presses = 0;
        let still = 0;
        while (last !== null && last.focused === "scroller" && !last.lastVisible && presses < MAX_PRESSES && still < STILL_PRESSES) {
          await page.keyboard.press("ArrowRight");
          presses += 1;
          await sleep(150);
          const next = await page.evaluate(measure);
          still = next !== null && next.scroller.scrollLeft === last.scroller.scrollLeft ? still + 1 : 0;
          last = next;
        }
        // Let a smooth scroll finish before the final reading and the screenshot.
        await sleep(300);
        const after = await page.evaluate(measure);
        keyboard = { before: first, after, presses };
        const ok = (reading) => reading !== null;
        expect("Tab reaches the grid's scroller, with a keyboard focus ring", ok(first) && first.focused === "scroller" && first.focusVisible, { focused: "scroller", focusVisible: true }, first && { focused: first.focused, focusVisible: first.focusVisible });
        expect("the grid overflows its scroller", ok(first) && first.scroller.scrollWidth > first.scroller.clientWidth + 1, "scrollWidth > clientWidth", first?.scroller ?? null);
        expect("ArrowRight scrolls the grid", ok(first) && ok(after) && after.scroller.scrollLeft > first.scroller.scrollLeft, "scrollLeft grows", { before: first?.scroller.scrollLeft ?? null, after: after?.scroller.scrollLeft ?? null });
        expect("the last column shows inside the scroller", ok(after) && after.lastVisible, true, after && { scroller: after.scroller.bounds, lastHeader: after.lastHeader, lastCell: after.lastCell });
        expect("focus stays on the scroller", ok(after) && after.focused === "scroller", "scroller", after?.focused ?? null);
        const flat = (reading) => reading.page.scrollX === 0 && reading.page.scrollWidth <= reading.page.clientWidth + 1;
        expect("the page does not scroll sideways", ok(first) && ok(after) && flat(first) && flat(after), { scrollX: 0, overflow: false }, { before: first?.page ?? null, after: after?.page ?? null });
        const held = (reading) => reading.thread === null || reading.thread.scrollWidth <= reading.thread.clientWidth + 1;
        expect(
          "the thread keeps its own sideways scroll position",
          ok(first) && ok(after) && JSON.stringify(first.ancestorsScrollLeft) === JSON.stringify(after.ancestorsScrollLeft) && held(first) && held(after),
          "ancestors' scrollLeft unchanged, no thread overflow",
          { before: first && { thread: first.thread, ancestors: first.ancestorsScrollLeft }, after: after && { thread: after.thread, ancestors: after.ancestorsScrollLeft } },
        );
        const within = (reading) => {
          if (reading.card === null) return false;
          const pane = reading.thread?.bounds ?? { left: 0, right: reading.page.innerWidth };
          return reading.card.left >= pane.left - 1 && reading.card.right <= pane.right + 1;
        };
        expect("the card stays within the pane", ok(first) && ok(after) && within(first) && within(after), "card inside the thread", { card: after?.card ?? null, thread: after?.thread?.bounds ?? null, innerWidth: after?.page.innerWidth ?? null });
      }
    } else if (seen !== null && seen.view === EXPECT) {
      table = await accessibleTable();
      // Mark the frame, record every resource from here on, and leave a draft in the composer.
      await page.evaluate((table) => {
        const token = `${Date.now()}-${Math.random()}`;
        const frame = document.querySelector("[data-gnx-fence-frame]");
        frame.__gnxTableSwapFrame = token;
        const state = { token, urls: [], mark: 0, table };
        window.__gnxTableSwap = state;
        if (typeof PerformanceObserver === "function") {
          new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) state.urls.push(entry.name);
          }).observe({ type: "resource" });
        }
      }, table);
      await page.focus(COMPOSER);
      await page.keyboard.type(DRAFT);
      seen = await page.evaluate(report);
      expect("the draft is in the focused composer", seen !== null && (seen.draft ?? "").includes(DRAFT) && seen.composerFocused, { draft: DRAFT, composerFocused: true }, seen);
      expect("the table reads as one named table with headers and cells", table !== null && table.role === "table" && table.name === "Checks" && table.columns.length === 3 && table.rows.length === 3, "table named Checks, 3 columns, 3 rows", table);
    }
  } else {
    seen = await until(EXPECT);
    const before = await page.evaluate(() => window.__gnxTableSwap?.table ?? null);
    expect("the before step ran on this page", before !== null, "a recorded table", before);
    expect(`the Table shows through ${EXPECT}`, seen !== null && seen.view === EXPECT, EXPECT, seen?.view ?? null);
    expect("in the same frame node", seen !== null && seen.marked, true, seen?.marked ?? null);
    expect("the rest of the card is still there", seen !== null && seen.card === "Checks" && seen.note.includes("Bound by the live check."), { card: "Checks", note: "Bound by the live check." }, seen);
    expect("the rendered fence uses only the allowed elements and attributes", seen !== null && seen.outside.length === 0, [], seen?.outside ?? null);
    expect("the draft is still in the focused composer", seen !== null && (seen.draft ?? "").includes(DRAFT) && seen.composerFocused, { draft: DRAFT, composerFocused: true }, seen);
    table = await accessibleTable();
    expect("the accessible table is the same", before !== null && JSON.stringify(table) === JSON.stringify(before), before, table);
    // Watch a little longer, so a late request still counts, then read what the swap loaded.
    await sleep(SETTLE_MS);
    const urls = (await page.evaluate(recorded)) ?? [];
    requests = { total: urls.length, byKind: {} };
    for (const url of urls) {
      const kind = kindOf(url);
      (requests.byKind[kind] ??= []).push(url);
    }
    const count = (kind) => requests.byKind[kind]?.length ?? 0;
    expect("one genui.activeSet read", count("active-set") === 1, 1, count("active-set"));
    const repeated = (requests.byKind["catch-up"] ?? []).filter((url, i, all) => all.indexOf(url) !== i);
    expect("at most one catch-up read per panel", repeated.length === 0, [], repeated);
    for (const kind of ["plugin", "own", "other", "data", "blob"]) expect(`no ${kind} request`, count(kind) === 0, 0, requests.byKind[kind] ?? []);
    await page.evaluate(() => {
      const state = window.__gnxTableSwap;
      if (state !== undefined) state.mark = state.urls.length;
    });
  }
} finally {
  page.off("pageerror", onError);
}
expect("no page error", errors.length === 0, [], errors);

JSON.stringify({ probe: "table-swap", step: STEP, path: PATH, pass: failures.length === 0, failures, view: seen?.view ?? null, table, requests, keyboard, scheme: seen?.scheme ?? null });
