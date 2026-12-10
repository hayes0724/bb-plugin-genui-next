// Live check of every setting's consuming surface, for the live runner (one
// step per call, on one page): the leaf-parity table and its predicates.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     step: "rows" | "surface",
//     // surface:
//     path,        // a row's path (see ROWS)
//     value,       // the value the surface must show (the setting's effective value now)
//     pages,       // routes by key: { thread, newThread, running, unread, approval, terminal }:
//                  //   thread: a reply with prose, inline code, a code block and a card fence;
//                  //   newThread: "/"; running: a turn with a finished step, a step held
//                  //   running and a child thread still running (its banner); unread: a step
//                  //   that is the thread's first unread row; approval: a pending approval
//                  //   card; terminal: a thread with an environment and an open terminal
//     terminalTitle,  // the terminal's tab title on `pages.terminal` (fonts.terminal only)
//     cardDensity,    // genui.style.density only: the Card's own density when a theme or the person
//                     // overrides it (genui.componentStyle.core/card@1.density); absent, the Card
//                     // follows `value`
//     timeoutMs: 20000,
//   };
//
// rows returns the table: every registered setting path, each either a live
// row (its CLI write and inherit, the editor label, its sample, the page and
// what is read there) or an "elsewhere" row (a personal selection, not a look
// leaf, with the evidence that covers it). test/browser/leaf-parity.test.ts
// fails when a registered path has no row, or a row names a path the registry
// does not have.
//
// surface opens the row's page(s) fresh, reads its consumers and decides
// whether they show `value`. A predicate reads the consumer's effective
// result, never an input to it (features/contract/surface.ts). Two kinds:
// - exact: a value maps to one computed result (a layer's opacity, a video's
//   object-fit, the column's backdrop blur, a card's padding);
// - against BB's own look: the same reading taken again in the same page with
//   the plugin's stylesheets (every <style data-gnx-*>) disabled for that read
//   and then restored. A part that shows must differ from BB's look on its
//   property; a part that is off must match it.
//
// Returns { probe: "leaf-parity", step, pass, failures, rows | { path, value, readings, holds } }.
// Nothing is written to settings; surface only reads (it selects text, blurs the
// window or opens a terminal tab where the consumer needs it).
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.step !== "string") throw new Error("Prefix the script with const PARAMS = { step, ... };");
const STEP = PARAMS.step;
if (!["rows", "surface"].includes(STEP)) throw new Error(`PARAMS.step must be rows or surface, not ${STEP}`);
const TIMEOUT_MS = PARAMS.timeoutMs ?? 20000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const failures = [];
const out = {};
const expect = (check, ok, expected, actual) => {
  if (!ok) failures.push({ check, expected, actual });
  return ok;
};

// BB 0.51 hooks, as the features' surface tables (features/*/settings.fixture.ts) and
// features/chat/markers.ts match them.
const TIMELINE_LAYER = "#thread-detail-timeline-panel > .gnx-bg-layer";
const ROOT_LAYER = "#root-compose-main-panel > .gnx-bg-layer";
const TIMELINE_MEDIA = `${TIMELINE_LAYER} > video, ${TIMELINE_LAYER} > img`;
const COLUMN = "#thread-detail-timeline-panel .thread-scrollbar > div > .mx-auto";
const PARAGRAPH = "[data-message-column] [data-markdown-preview] p";
/** A paragraph of an agent's message: BB's selection actions open only over an agent's message body, and a person's message column holds its box aligned to the end (.ml-auto), which an agent's never does. */
const AGENT_PARAGRAPH = "[data-message-column]:not(:has(> .ml-auto)) [data-markdown-preview] p";
const INLINE_CODE = "[data-message-column] [data-markdown-preview] p > code";
const PROMPT_BOX = "[data-app-composer] form[data-promptbox]";
const BANNER_STACK = "[data-app-composer] > div.grid";
const APPROVAL_CARD = `${BANNER_STACK} > section[data-testid="approval-banner"]`;
const USER_BUBBLE = "[data-message-column] > .ml-auto > .items-end > .rounded-xl";
const COPY_ACTION = '[data-message-column] button[aria-label="Copy message"]';
const SELECTION_PILL = '[role="group"][aria-label="Selection actions"]';
/** BB's unread divider: its own window item, keyed `divider:<id>` (BB 0.51: divider:thread-unread-divider), as the plugin's markers find it. */
const UNREAD_DIVIDER = '[data-timeline-window-key^="divider:"]';
/**
 * A finished step's header and its detail label, and a summary's step list: marked while any work part shows.
 * A step is finished when its own header does not shine: BB 0.51 folds a turn's steps under a summary that
 * shines while any of them runs, so a finished step can sit inside a running row.
 */
const DONE_STEP = '[data-gnx-chat-step]:not([data-gnx-chat-step="summary"]):not(:has(.animate-shine))';
/** A summary's header: BB folds a turn's steps under it, and the steps show once it is opened. */
const SUMMARY_STEP = 'button[data-gnx-chat-step="summary"]';
const STEP_LABEL = "[data-gnx-chat-label]";
/** A step's literal detail (a command): set in the code font by monoLabels. */
const CODE_LABEL = '[data-gnx-chat-label="code"]';
const STEP_TREE = "[data-gnx-chat-tree]";
/** BB's running shimmer on a running step's verb (its own class), and that row's icon. */
const RUNNING_VERB = ".animate-shine";
/** A running step's own verb, not a summary's that shines over it: the loader replaces that step's icon. */
const RUNNING_STEP_VERB = '[data-gnx-chat-step]:not([data-gnx-chat-step="summary"]) .animate-shine';
const CARD = '[data-gnx-fence-view="core.card"]';
const SLIDER = '[data-gnx-fence-view="interactive.slider"] input[type="range"]';
/** The slider's row (its range and exact field), the view's one div: spaced by the shared density's gap. */
const SLIDER_ROW = '[data-gnx-fence-view="interactive.slider"] > div';

const STYLE_CHOICES = {
  density: [["compact", "Compact"], ["comfortable", "Comfortable"], ["roomy", "Roomy"]],
  radius: [["inherit", "Follow BB radius"], ["small", "Small"], ["medium", "Medium"]],
  surface: [["flat", "Flat"], ["raised", "Raised"]],
  border: [["none", "None"], ["subtle", "Subtle"], ["strong", "Strong"]],
  accent: [["neutral", "Neutral"], ["primary", "Primary"]],
};
/** The Style section's titles for its settings: the editor's accessible names. */
const STYLE_TITLES = { density: "Density", radius: "Corner radius", surface: "Surface", border: "Borders", accent: "Accent" };
const STYLE_DEFAULTS = { density: "comfortable", radius: "inherit", surface: "flat", border: "subtle", accent: "primary" };
const choicesOf = (pairs) => pairs.map(([value, label]) => ({ value, label }));
/** Tailwind's spacing, in rem: p-2, p-3 and p-5. */
const PADDING_REM = { compact: 0.5, comfortable: 0.75, roomy: 1.25 };
/** Tailwind's spacing, in rem: gap-1, gap-2 and gap-4 (features/genui/fence/look.ts GAP). */
const GAP_REM = { compact: 0.25, comfortable: 0.5, roomy: 1 };
/** The component whose own style the componentStyle row overrides, and the setting. */
const STYLED_COMPONENT = "core/card@1";

/**
 * The table. A live row: `path`, the CLI `write` (its sample) and `inherit`, the editor `label`
 * (and `choices` or `component` where the control needs them), `defaultValue`, `sample`, `pages`
 * (the page keys its reads use), `needs` (state the runner prepares: `video`, an active video
 * background), `setup` / `teardown` (CLI writes around it, when the surface needs another setting
 * first) and, for a family, `valuePath` (the concrete path `appearance.get` reports). Its
 * predicate is SURFACES[path].
 */
const bool = (value) => (value ? "on" : "off");
const ROWS = [
  // background: the active entry's layer, on a thread and on New thread. Every row needs an
  // active video entry (`needs`): the runner adds one first and restores the library after.
  { needs: ["video"], path: "background.enabled", defaultValue: true, sample: false, write: ["background", "set", "enabled", "false"], pages: ["thread"] },
  { needs: ["video"], path: "background.scope", defaultValue: "all", sample: "new-thread", write: ["background", "set", "scope", "new-thread"], pages: ["thread", "newThread"] },
  { needs: ["video"], path: "background.halfOnNewThread", defaultValue: false, sample: true, write: ["background", "set", "halfOnNewThread", "true"], pages: ["newThread"] },
  { needs: ["video"], path: "background.opacity", defaultValue: 1, sample: 0.4, write: ["background", "set", "opacity", "0.4"], pages: ["thread"] },
  { needs: ["video"], path: "background.glass", defaultValue: 0, sample: 0.5, write: ["background", "set", "glass", "0.5"], pages: ["thread"] },
  { needs: ["video"], path: "background.fit", defaultValue: "cover", sample: "contain", write: ["background", "set", "fit", "contain"], pages: ["thread"] },
  { needs: ["video"], path: "background.pauseOnBlur", defaultValue: true, sample: false, write: ["background", "set", "pauseOnBlur", "false"], pages: ["thread"] },
  // chat: each part on its BB element; work rows on the stub agent's threads.
  { path: "chat.enabled", defaultValue: true, sample: false, write: ["chat", "set", "enabled", "off"], pages: ["thread"] },
  ...[
    ["promptBar", "thread"],
    ["mergedBanners", "running"],
    ["approvalCard", "approval"],
    ["userBubbles", "thread"],
    ["codeChips", "thread"],
    ["messageActions", "thread"],
    ["selectionPill", "thread"],
    ["workRows", "running"],
    ["treeLines", "running"],
    ["monoLabels", "running"],
    ["shimmer", "running"],
    ["unreadMarker", "unread"],
  ].map(([part, page]) => ({ path: `chat.${part}`, defaultValue: true, sample: false, write: ["chat", "set", part, "off"], pages: [page] })),
  { path: "chat.toolChips", defaultValue: "surface", sample: "plain", write: ["chat", "set", "toolChips", "plain"], pages: ["running"] },
  { path: "chat.loader", defaultValue: "drive", sample: "bb", write: ["chat", "set", "loader", "bb"], pages: ["running"] },
  // fonts: a message's text and code, and the terminal. The switch shows only over a role.
  {
    path: "fonts.enabled",
    defaultValue: true,
    sample: false,
    write: ["fonts", "set", "enabled", "off"],
    pages: ["thread"],
    setup: [["fonts", "set", "sans", "Georgia"]],
    teardown: [["theme", "inherit", "fonts.sans"]],
  },
  { path: "fonts.sans", defaultValue: null, sample: "Georgia", write: ["fonts", "set", "sans", "Georgia"], pages: ["thread"] },
  { path: "fonts.mono", defaultValue: null, sample: "Courier New", write: ["fonts", "set", "mono", "Courier New"], pages: ["thread"] },
  { path: "fonts.terminal", defaultValue: null, sample: "Iosevka Term", write: ["fonts", "set", "terminal", "Iosevka Term"], pages: ["terminal"] },
  // genui style: a card and a slider in a fence on the thread.
  ...Object.entries({ density: "compact", radius: "medium", surface: "raised", border: "strong", accent: "neutral" }).map(([leaf, sample]) => ({
    path: `genui.style.${leaf}`,
    label: STYLE_TITLES[leaf],
    choices: choicesOf(STYLE_CHOICES[leaf]),
    defaultValue: STYLE_DEFAULTS[leaf],
    sample,
    write: ["genui", "style", "set", leaf, sample],
    inherit: ["genui", "style", "inherit", leaf],
    pages: ["thread"],
  })),
  {
    path: "genui.componentStyle.<id>",
    component: STYLED_COMPONENT,
    leaf: "density",
    valuePath: `genui.componentStyle.${STYLED_COMPONENT}.density`,
    label: STYLE_TITLES.density,
    defaultValue: null,
    sample: "roomy",
    write: ["genui", "style", "set", "density", "roomy", "--component", STYLED_COMPONENT],
    inherit: ["genui", "style", "inherit", "density", "--component", STYLED_COMPONENT],
    pages: ["thread"],
  },
  // Personal selections, not look leaves: covered elsewhere.
  ...[
    ["genui.libraries", "which libraries are installed and active; `theme inherit genui.libraries` gives back the theme's suggestion (30.1)"],
    ["genui.components.<id>", "which components are enabled"],
    ["genui.bindings.<id>", "which implementation a component uses"],
  ].map(([path, what]) => ({
    path,
    elsewhere: `a personal selection, not a look leaf: ${what}`,
    evidence: ["restart-21.3-2026-12-07 (a restart keeps the CLI's catalog)", "24.3 run A (catalog-agreement: the manager, CLI, discovery and fence agree)", "features/genui/agreement.test.ts (100 installed, 80 active)"],
  })),
].map((row) => (row.elsewhere !== undefined ? row : { inherit: ["theme", "inherit", row.path], ...row }));

/** A row by path. A leaf row has no label: the editor's name for it is the leaf's label in `theme schema --json`. */
const rowOf = (path) => ROWS.find((row) => row.path === path) ?? null;

/** The page the surface step reads on, and its routes by key; set by that step. */
let page = null;
const pages = PARAMS.pages ?? {};
{

  /** Polls `fn` in the page until it returns a truthy value; null after the timeout (and a failure named `what`). */
  async function until(what, fn, arg = null) {
    const started = Date.now();
    for (;;) {
      const found = await page.evaluate(fn, arg).catch(() => null);
      if (found) return found;
      if (Date.now() - started > TIMEOUT_MS) {
        expect(`${what} within ${TIMEOUT_MS} ms`, false, true, false);
        return null;
      }
      await sleep(150);
    }
  }
  /** Opens a page key fresh and waits for `selector`; false when it never shows. */
  async function open(key, selector) {
    await page.goto(new URL(pages[key], BASE).href, { waitUntil: "networkidle2" });
    return (await until(`${selector} on ${key}`, (sel) => document.querySelector(sel) !== null, selector)) !== null;
  }

  /**
   * In the page: each read as { value, bb }: `value` the effective reading now, `bb` the same with
   * every <style data-gnx-*> disabled (BB's own look), when `withBB`. A read: { selector, prop }
   * (a computed property; `::before:<prop>` for the pseudo-element), { selector, present: true } or
   * { selector, dom } (a DOM property).
   */
  function measure({ reads, withBB }) {
    const sheets = [...document.querySelectorAll("style")].filter((style) => [...style.attributes].some((attribute) => attribute.name.startsWith("data-gnx")));
    const one = (read) => {
      const element = document.querySelector(read.selector);
      if (read.present) return element !== null;
      if (element === null) return null;
      if (read.dom !== undefined) return element[read.dom];
      const [pseudo, prop] = read.prop.startsWith("::before:") ? ["::before", read.prop.slice("::before:".length)] : [null, read.prop];
      return getComputedStyle(element, pseudo).getPropertyValue(prop).trim();
    };
    const now = reads.map(one);
    let bb = null;
    if (withBB) {
      for (const sheet of sheets) sheet.disabled = true;
      try {
        bb = reads.map(one);
      } finally {
        for (const sheet of sheets) sheet.disabled = false;
      }
    }
    return reads.map((read, i) => ({ ...read, value: now[i], bb: bb === null ? undefined : bb[i] }));
  }
  /** In the page: a colour expression (`var(--border)`) as the browser computes it, through a probe element. */
  function colourOf(expression) {
    const probe = document.createElement("div");
    probe.style.color = expression;
    document.body.append(probe);
    const colour = getComputedStyle(probe).color;
    probe.remove();
    return colour;
  }
  const readOn = (reads, withBB = false) => page.evaluate(measure, { reads, withBB });
  const readings = [];
  const holds = (check, ok, expected, actual) => {
    readings.push({ check, ok, expected, actual });
    return expect(check, ok, expected, actual);
  };
  /**
   * The running page with `selector` shown: its steps may sit folded under a summary, which is
   * opened (once) as a person opens it. False when the selector never shows.
   */
  async function openRunning(selector) {
    if (!(await open("running", "[data-gnx-chat-step]"))) return false;
    const shown = await until(`${selector} on running`, (arg) => {
      if (document.querySelector(arg.selector) !== null) return true;
      for (const summary of document.querySelectorAll(arg.summary)) {
        if (summary.dataset.gnxProbeOpened === undefined) {
          summary.dataset.gnxProbeOpened = "";
          summary.click();
        }
      }
      return false;
    }, { selector, summary: SUMMARY_STEP });
    return shown !== null;
  }
  /** A part's consumer: it must differ from BB's own look exactly when the part shows. */
  async function againstBB(key, selector, prop, shows, what) {
    if (!(await (key === "running" ? openRunning(selector) : open(key, selector)))) return;
    const [read] = await readOn([{ selector, prop }], true);
    holds(`${what}: ${prop} ${shows ? "differs from" : "matches"} BB's own`, (read.value !== read.bb) === shows, { shows, bb: read.bb }, read.value);
  }
  const px = (text) => Number.parseFloat(String(text));

  const SURFACES = {
    "background.enabled": async (v) => {
      if (!(await open("thread", "#thread-detail-timeline-panel"))) return;
      await sleep(1000);
      const [layer] = await readOn([{ selector: TIMELINE_LAYER, present: true }]);
      holds("the thread's background layer", layer.value === v, v, layer.value);
    },
    "background.scope": async (v) => {
      if (await open("thread", "#thread-detail-timeline-panel")) {
        await sleep(1000);
        const [layer] = await readOn([{ selector: TIMELINE_LAYER, present: true }]);
        holds("a thread's layer shows only for scope all", layer.value === (v === "all"), v === "all", layer.value);
      }
      if (await open("newThread", "#root-compose-main-panel")) {
        const [layer] = await readOn([{ selector: ROOT_LAYER, present: true }]);
        holds("New thread's layer shows for either scope", layer.value === true, true, layer.value);
      }
    },
    "background.halfOnNewThread": async (v) => {
      if (!(await open("newThread", ROOT_LAYER))) return;
      const [mask] = await readOn([{ selector: ROOT_LAYER, prop: "mask-image" }]);
      holds("New thread's layer fades halfway", (mask.value !== "none" && mask.value !== "") === v, v ? "a gradient mask" : "none", mask.value);
    },
    "background.opacity": async (v) => {
      if (!(await open("thread", TIMELINE_LAYER))) return;
      const [opacity] = await readOn([{ selector: TIMELINE_LAYER, prop: "opacity" }]);
      holds("the layer's opacity", Math.abs(Number(opacity.value) - v) < 0.001, String(v), opacity.value);
    },
    "background.glass": async (v) => {
      if (!(await open("thread", COLUMN))) return;
      const [blur] = await readOn([{ selector: COLUMN, prop: "backdrop-filter" }], true);
      // Glass 0 adds no blur at all (BB's own column); above it the blur is glass × 16px.
      const radius = /^blur\(([\d.]+)px\)$/.exec(blur.value)?.[1];
      if (v > 0) holds("the reading column's backdrop blur", radius !== undefined && Math.abs(Number(radius) - v * 16) < 0.01, `blur(${v * 16}px)`, blur.value);
      else holds("the reading column has BB's own backdrop", blur.value === blur.bb, blur.bb, blur.value);
    },
    "background.fit": async (v) => {
      if (!(await open("thread", TIMELINE_MEDIA))) return;
      const [fit] = await readOn([{ selector: TIMELINE_MEDIA, prop: "object-fit" }]);
      holds("the media's object-fit", fit.value === v, v, fit.value);
    },
    "background.pauseOnBlur": async (v) => {
      if (!(await open("thread", `${TIMELINE_LAYER} > video`))) return;
      // The engine asks document.hasFocus() on a window blur: the page is made to answer false for
      // this read, then put back, so the window counts as unfocused while it stays visible.
      const paused = await page.evaluate(async (selector) => {
        const video = document.querySelector(selector);
        const original = Document.prototype.hasFocus;
        document.hasFocus = () => false;
        window.dispatchEvent(new Event("blur"));
        await new Promise((resolve) => setTimeout(resolve, 600));
        const result = video.paused;
        delete document.hasFocus;
        if (document.hasFocus !== original) document.hasFocus = original;
        window.dispatchEvent(new Event("focus"));
        return result;
      }, `${TIMELINE_LAYER} > video`);
      holds("the video pauses while the window is unfocused", paused === v, v, paused);
    },
    "chat.enabled": async (v) => {
      if (!(await open("thread", PROMPT_BOX))) return;
      const [root] = await readOn([{ selector: ":root[data-gnx-chat]", present: true }]);
      holds("the chat parts' root attribute", root.value === v, v, root.value);
      await againstBB("thread", PROMPT_BOX, "box-shadow", v, "the prompt box");
    },
    "chat.promptBar": (v) => againstBB("thread", PROMPT_BOX, "box-shadow", v, "the prompt box"),
    // The running thread's composer holds a banner: its child thread, still running.
    "chat.mergedBanners": (v) => againstBB("running", `${BANNER_STACK}:has(> section[aria-label])`, "box-shadow", v, "the banner stack"),
    "chat.approvalCard": (v) => againstBB("approval", APPROVAL_CARD, "background-color", v, "the approval card"),
    "chat.userBubbles": (v) => againstBB("thread", USER_BUBBLE, "background-color", v, "the user's message"),
    "chat.codeChips": (v) => againstBB("thread", INLINE_CODE, "box-shadow", v, "inline code"),
    "chat.messageActions": (v) => againstBB("thread", COPY_ACTION, "border-radius", v, "a message action"),
    "chat.selectionPill": async (v) => {
      if (!(await open("thread", AGENT_PARAGRAPH))) return;
      // Select some of the agent's prose with the mouse, as a person does; BB opens its pill over the selection.
      const box = await page.evaluate((selector) => {
        const rect = document.querySelector(selector).getBoundingClientRect();
        return { x: rect.left + 2, y: rect.top + rect.height / 2, width: rect.width };
      }, AGENT_PARAGRAPH);
      await page.mouse.move(box.x, box.y);
      await page.mouse.down();
      await page.mouse.move(box.x + Math.min(box.width - 4, 240), box.y, { steps: 8 });
      await page.mouse.up();
      if ((await until("BB's selection pill", (selector) => document.querySelector(selector) !== null, SELECTION_PILL)) === null) return;
      const [read] = await readOn([{ selector: SELECTION_PILL, prop: "box-shadow" }], true);
      holds(`the selection pill: box-shadow ${v ? "differs from" : "matches"} BB's own`, (read.value !== read.bb) === v, { shows: v, bb: read.bb }, read.value);
    },
    "chat.workRows": (v) => againstBB("running", DONE_STEP, "padding-left", v, "a finished step's header"),
    "chat.treeLines": (v) => againstBB("running", STEP_TREE, "box-shadow", v, "a summary's steps"),
    "chat.monoLabels": (v) => againstBB("running", CODE_LABEL, "font-family", v, "a step's command"),
    "chat.toolChips": async (v) => {
      if (!(await openRunning(STEP_LABEL))) return;
      const read = await readOn([{ selector: STEP_LABEL, prop: "box-shadow" }, { selector: STEP_LABEL, prop: "background-color" }], true);
      const differs = read.some((entry) => entry.value !== entry.bb);
      holds(`a step's label is ${v === "plain" ? "BB's own" : `a ${v} chip`}`, differs === (v !== "plain"), { look: v, bb: read.map((entry) => entry.bb) }, read.map((entry) => entry.value));
    },
    "chat.loader": async (v) => {
      if (!(await openRunning(RUNNING_STEP_VERB))) return;
      const icon = await page.evaluate((verb) => {
        // The running step's icon holder: the span with its icon and title, which holds the verb.
        let holder = document.querySelector(verb);
        while (holder !== null && holder.querySelector(":scope > [data-icon]") === null) holder = holder.parentElement;
        const glyph = holder?.querySelector(":scope > [data-icon]");
        if (!glyph) return null;
        const before = getComputedStyle(holder, "::before");
        return { iconDisplay: getComputedStyle(glyph).display, paint: before.getPropertyValue("background-image"), animation: before.getPropertyValue("animation-name") };
      }, RUNNING_STEP_VERB);
      if (!expect("the running step's icon", icon !== null, "found", null)) return;
      if (v === "bb") {
        holds("BB's icon shows, nothing painted before it", icon.iconDisplay !== "none" && (icon.paint === "none" || icon.paint === ""), { iconDisplay: "not none", paint: "none" }, icon);
      } else {
        const family = v === "orbit" ? "orb" : "px";
        const round = v === "dots";
        holds(
          `the ${v} loader paints in BB's icon's place`,
          icon.iconDisplay === "none" && icon.paint.includes(round ? "radial-gradient" : "linear-gradient") && (round || !icon.paint.includes("radial-gradient")) && icon.animation.includes(`gnx-chat-${family}`),
          { iconDisplay: "none", paint: round ? "radial" : "linear", animation: `gnx-chat-${family}-*` },
          icon,
        );
      }
    },
    "chat.shimmer": async (v) => {
      if (!(await openRunning(RUNNING_VERB))) return;
      const [name] = await readOn([{ selector: RUNNING_VERB, prop: "animation-name" }]);
      holds(`the running verb ${v ? "carries" : "does not carry"} the shimmer band`, name.value.includes("gnx-chat-shimmer") === v, v ? "gnx-chat-shimmer" : "BB's own", name.value);
    },
    "chat.unreadMarker": (v) => againstBB("unread", UNREAD_DIVIDER, "overflow", v, "the unread divider"),
    "fonts.enabled": (v) => againstBB("thread", PARAGRAPH, "font-family", v, "a message's text"),
    "fonts.sans": (v) => fontOf("thread", PARAGRAPH, v, "a message's text", "sans"),
    "fonts.mono": (v) => fontOf("thread", INLINE_CODE, v, "inline code", "mono"),
    "fonts.terminal": async (v) => {
      // xterm draws on a canvas: every font set on a 2D context is recorded from the next document
      // on, as test/browser/fonts.js records it (the same guard and list, so the two never stack).
      await page.evaluateOnNewDocument(() => {
        if (window.__gnxProbeCanvasFonts !== undefined) return;
        const seen = [];
        window.__gnxProbeCanvasFonts = seen;
        const font = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, "font");
        Object.defineProperty(CanvasRenderingContext2D.prototype, "font", {
          configurable: true,
          get() {
            return font.get.call(this);
          },
          set(value) {
            if (seen.at(-1) !== value) seen.push(value);
            if (seen.length > 500) seen.shift();
            font.set.call(this, value);
          },
        });
      });
      const title = PARAMS.terminalTitle;
      if (typeof title !== "string") throw new Error("fonts.terminal needs PARAMS.terminalTitle");
      // The thread, its right panel, then the terminal's tab in the panel's toolbar (fonts.js openTerminalTab).
      if (!(await open("terminal", "#thread-detail-timeline-panel"))) return;
      const panel = await until("the thread's right panel control", () => {
        const buttons = [...document.querySelectorAll("button")].filter((button) => /^(Show|Hide) right panel/.test(button.getAttribute("aria-label") ?? ""));
        buttons.find((button) => (button.getAttribute("aria-label") ?? "").startsWith("Show right panel"))?.click();
        return buttons.length > 0;
      });
      if (panel === null) return;
      const tab = await until(`the terminal's tab ${title}`, (name) => {
        const label = [...document.querySelectorAll("[role=toolbar] span")].find((span) => span.children.length === 0 && span.textContent.trim() === name);
        label?.closest("button")?.click();
        return label !== undefined && document.querySelector(".xterm canvas") !== null;
      }, title);
      if (tab === null) return;
      await sleep(1500);
      const drawn = await page.evaluate(() => {
        // xterm's fonts are `<style> <weight> <size>px <family list>`, and BB's terminal stacks end in monospace.
        const fonts = (window.__gnxProbeCanvasFonts ?? []).filter((font) => /\d+(\.\d+)?px .*monospace\s*$/.test(font));
        const styles = [...document.querySelectorAll("style")].filter((style) => [...style.attributes].some((attribute) => attribute.name.startsWith("data-gnx")));
        for (const style of styles) style.disabled = true;
        const bb = getComputedStyle(document.documentElement).getPropertyValue("--font-terminal").trim();
        for (const style of styles) style.disabled = false;
        return { last: fonts.at(-1) ?? null, bb };
      });
      const stack = drawn.last === null ? null : drawn.last.slice(drawn.last.indexOf("px ") + 3).trim();
      const first = (list) => ((list ?? "").split(",")[0] ?? "").trim().replace(/^["']|["']$/g, "");
      if (v === null) holds("xterm draws with BB's terminal stack", stack !== null && first(stack) === first(drawn.bb), first(drawn.bb), drawn.last);
      else {
        const resolution = await roleResolution("terminal");
        holds(`xterm draws with ${v} first`, stack !== null && drawsFamily(first(stack), v, resolution), { family: v, resolution: resolutionSeen(resolution) }, drawn.last);
      }
    },
    "genui.style.density": async (v) => {
      if (!(await open("thread", CARD))) return;
      if ((await until(`${SLIDER_ROW} on thread`, (sel) => document.querySelector(sel) !== null, SLIDER_ROW)) === null) return;
      const [pad, gap, root] = await readOn([{ selector: CARD, prop: "padding-top" }, { selector: SLIDER_ROW, prop: "column-gap" }, { selector: ":root", prop: "font-size" }]);
      // The slider has no override, so its row shows the shared density; the Card shows its own when one is set.
      if (PARAMS.cardDensity !== undefined && !Object.hasOwn(PADDING_REM, PARAMS.cardDensity)) throw new Error(`PARAMS.cardDensity must be one of ${Object.keys(PADDING_REM).join(", ")}`);
      const card = PARAMS.cardDensity ?? v;
      const wantPad = PADDING_REM[card] * px(root.value);
      const wantGap = GAP_REM[v] * px(root.value);
      holds(`the card's padding (${card === v ? "the shared density" : `its own ${card}`})`, Math.abs(px(pad.value) - wantPad) < 0.5, `${wantPad}px`, pad.value);
      holds("the slider row's gap (the shared density)", Math.abs(px(gap.value) - wantGap) < 0.5, `${wantGap}px`, gap.value);
    },
    "genui.style.radius": async (v) => {
      if (!(await open("thread", CARD))) return;
      const [radius] = await readOn([{ selector: CARD, prop: "border-top-left-radius" }]);
      const bbRadius = await page.evaluate(() => {
        const probe = document.createElement("div");
        probe.style.borderRadius = "var(--radius)";
        document.body.append(probe);
        const value = getComputedStyle(probe).borderTopLeftRadius;
        probe.remove();
        return value;
      });
      const want = { inherit: bbRadius, small: "3px", medium: "10px" }[v];
      holds("the card's corner", radius.value === want, want, radius.value);
    },
    "genui.style.surface": async (v) => {
      if (!(await open("thread", CARD))) return;
      const [shadow] = await readOn([{ selector: CARD, prop: "box-shadow" }]);
      holds(`the card is ${v}`, (shadow.value !== "none") === (v === "raised"), v === "raised" ? "a shadow" : "none", shadow.value);
    },
    "genui.style.border": async (v) => {
      if (!(await open("thread", CARD))) return;
      const [border] = await readOn([{ selector: CARD, prop: "border-top-color" }]);
      const theme = await page.evaluate(colourOf, "var(--border)");
      const transparent = border.value === "rgba(0, 0, 0, 0)";
      const ok = v === "none" ? transparent : v === "subtle" ? border.value === theme : !transparent && border.value !== theme;
      holds(`the card's border is ${v}`, ok, { none: "transparent", subtle: theme, strong: `not ${theme}, not transparent` }[v], border.value);
    },
    "genui.style.accent": async (v) => {
      if (!(await open("thread", SLIDER))) return;
      const [accent] = await readOn([{ selector: SLIDER, prop: "accent-color" }]);
      const want = await page.evaluate(colourOf, v === "primary" ? "var(--primary)" : "var(--foreground)");
      holds(`the slider's accent is ${v}`, accent.value === want, want, accent.value);
    },
    "genui.componentStyle.<id>": async (v) => {
      if (!(await open("thread", CARD))) return;
      const [pad, root] = await readOn([{ selector: CARD, prop: "padding-top" }, { selector: ":root", prop: "font-size" }]);
      // Without an override the card follows the shared density (its default here).
      const want = PADDING_REM[v ?? STYLE_DEFAULTS.density] * px(root.value);
      holds(`the ${STYLED_COMPONENT} card's own density`, Math.abs(px(pad.value) - want) < 0.5, `${want}px`, pad.value);
    },
  };

  /**
   * A role's resolution as genui-next serves it (fonts.get, read from the page as fonts.js reads it):
   * { kind: "library", family, alias, faces }, { kind: "system", family } or { kind: "bb" }; null
   * when it cannot be read.
   */
  async function roleResolution(role) {
    return page.evaluate(async (name) => {
      try {
        const response = await fetch("/api/v1/plugins/genui-next/rpc/fonts.get", { method: "POST", headers: { "content-type": "application/json" }, body: "null" });
        const body = await response.json();
        return body.ok ? (body.result?.roles?.[name] ?? null) : null;
      } catch {
        return null;
      }
    }, role);
  }
  /**
   * Whether `first`, the first family drawn, is family `v` for a role. A family with faces in the
   * library is drawn under the alias its face set is declared as (features/fonts/compose.ts), so
   * it holds only as that alias, when the role resolves to v (without ASCII case, as CSS matches
   * a family). Any other family is drawn by its own name.
   */
  const lowerAscii = (text) => text.replace(/[A-Z]/g, (char) => char.toLowerCase());
  const drawsFamily = (first, v, resolution) =>
    resolution?.kind === "library" ? lowerAscii(resolution.family) === lowerAscii(v) && first === resolution.alias : first === v;
  const resolutionSeen = (resolution) => (resolution?.kind === "library" ? { kind: "library", family: resolution.family, alias: resolution.alias } : resolution);

  /** A role's family on its consumer: BB's own stack for null, else that family first (under its alias for a library family). */
  async function fontOf(key, selector, v, what, role) {
    if (!(await open(key, selector))) return;
    const [read] = await readOn([{ selector, prop: "font-family" }], true);
    const first = read.value.split(",")[0].trim().replace(/^["']|["']$/g, "");
    if (v === null) holds(`${what} uses BB's own font`, read.value === read.bb, read.bb, read.value);
    else {
      const resolution = await roleResolution(role);
      holds(`${what} uses ${v}`, drawsFamily(first, v, resolution), { family: v, resolution: resolutionSeen(resolution) }, read.value);
    }
  }

  if (STEP === "rows") {
    out.rows = ROWS;
    out.predicates = Object.keys(SURFACES);
  } else {
    page = await browser.getPage("main");
    const { path, value } = PARAMS;
    const row = rowOf(path);
    if (row === null || row.elsewhere !== undefined) throw new Error(`no live row for ${path}`);
    if (typeof PARAMS.pages !== "object" || PARAMS.pages === null) throw new Error("surface needs PARAMS.pages");
    for (const key of row.pages) if (typeof pages[key] !== "string") throw new Error(`surface for ${path} needs PARAMS.pages.${key}`);
    const predicate = SURFACES[path];
    if (predicate === undefined) throw new Error(`no predicate for ${path}`);
    await predicate(value);
    out.path = path;
    out.value = value;
    out.readings = readings;
    out.holds = readings.length > 0 && readings.every((reading) => reading.ok) && failures.length === 0;
  }
}

JSON.stringify({ probe: "leaf-parity", step: STEP, pass: failures.length === 0, failures, ...out });
