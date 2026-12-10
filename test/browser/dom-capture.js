// Live capture of BB 0.51's DOM for the fixtures in test/browser/fixtures/bb-0.51.0/. For each region
// asked for, it loads the page afresh, makes the region's state as a person would (typing, clicking,
// selecting), and returns the region root's outerHTML with the <html> attributes, the URL and the
// viewport. It writes nothing to BB beyond what those actions do; a dialog is closed, never sent.
//
// The runner (dom-capture.mjs) chooses the pages, the colour scheme and the chat restyle state, and
// writes each capture raw to the run's out folder; genui-next's `npm run bb-dom-fixtures` normalises
// them into fixtures. Every BB selector and label here comes from the registry (bb-dom.js).
//
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     path: "/projects/<P>/threads/<T>",   // the page every region here is captured on
//     regions: ["composer.empty", ...],      // names from REGIONS below
//     mention: { query: "Live", title: "Live check leaf parity" },  // mention.at (its first letter), mention.query, composer.chips
//     terminalTitle: "<the terminal's tab title>",                   // terminal.open
//     timeoutMs: 15000,                      // per wait (optional)
//   };
//
// Returns { probe, pass, failures, captures: [{ region, root, state, found, html, htmlAttributes, htmlComputed, url, viewport }] }.
// A region whose state or root can't be reached is captured with found: false and a failure naming why.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");
const failures = [];
const captures = [];
const TIMEOUT = PARAMS.timeoutMs ?? 15_000;
const DRAFT = "Fixture draft for the DOM capture.";
const expect = (check, ok, expected, actual) => {
  if (!ok) failures.push({ check, expected, actual });
  return ok;
};

/** Waits for an element matching `css` whose text (or aria-label) starts with `text`. */
const waitText = (css, text) =>
  page.waitForFunction(
    (sel, prefix) => [...document.querySelectorAll(sel)].some((el) => (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().startsWith(prefix)),
    { timeout: TIMEOUT },
    css,
    text,
  );

/** Clicks the first element matching `css` whose text (or aria-label) starts with `text`; false when none does. */
const clickText = async (css, text) => {
  for (const handle of await page.$$(css)) {
    const label = await handle.evaluate((el) => (el.getAttribute("aria-label") ?? el.textContent ?? "").trim());
    if (label.startsWith(text)) {
      await handle.click();
      return true;
    }
  }
  return false;
};

/**
 * Types into the thread's message box, as a person does: a click, then keys. BB keeps a thread's
 * unsent draft across a reload, so whatever an earlier region left there is selected and deleted first.
 */
const typeDraft = async (text) => {
  await page.waitForSelector(BB.composerEditor.css, { timeout: TIMEOUT });
  await page.click(BB.composerEditor.css);
  await page.keyboard.down("Control");
  await page.keyboard.press("a");
  await page.keyboard.up("Control");
  await page.keyboard.press("Backspace");
  await page.keyboard.type(text, { delay: 15 });
};

/** BB's send menu: the message box's menu trigger whose items include Send later. */
const openSendMenu = async () => {
  await typeDraft(DRAFT);
  for (const trigger of await page.$$(BB.composerMenuButton.css)) {
    await trigger.click();
    const item = await page.waitForSelector(BB.sendLaterItem.css, { timeout: 1500 }).catch(() => null);
    if (item !== null && (await page.$$eval(BB.sendLaterItem.css, (items, text) => items.some((el) => (el.textContent ?? "").trim().startsWith(text)), BB.sendLaterItem.text))) return;
    await page.keyboard.press("Escape");
  }
  throw new Error(`no menu of ${BB.composerMenuButton.css} holds ${BB.sendLaterItem.text}`);
};

/**
 * The mention menu after "@" and a query, its "Threads" heading shown. BB searches only once there is
 * text after the "@" (a bare "@" opens nothing), after a short debounce.
 */
const openMention = async (query) => {
  await typeDraft(`@${query}`);
  await waitText(BB.mentionHeading.css, BB.mentionHeading.text);
};

/**
 * Each region: its root (`css`, or `around`: the smallest element holding a match of each), what its
 * state is (recorded in the index), and how it is made. `after` undoes what a person would undo.
 */
const REGIONS = {
  "sidebar.threads": { around: [BB.sidebarRow.css], state: "the project's threads in the sidebar" },
  "composer.empty": { css: BB.composer.css, state: "the thread's message box, empty" },
  "composer.text": { css: BB.composer.css, state: "the message box holding a draft", make: () => typeDraft(DRAFT) },
  "mention.at": { css: BB.composer.css, state: "the mention menu after @ and one letter", make: () => openMention(PARAMS.mention.query.slice(0, 1)) },
  "mention.query": { css: BB.composer.css, state: "the mention menu after @ and a thread title's first word", make: () => openMention(PARAMS.mention.query) },
  "composer.chips": {
    css: BB.composer.css,
    state: "a draft holding a thread mention chip",
    make: async () => {
      await openMention(PARAMS.mention.query);
      const row = await page.evaluateHandle(
        (composer, title) => [...document.querySelectorAll(`${composer} *`)].find((el) => el.children.length === 0 && (el.textContent ?? "").trim() === title) ?? null,
        BB.composer.css,
        PARAMS.mention.title,
      );
      const element = row.asElement();
      if (element === null) throw new Error(`no mention row reads ${PARAMS.mention.title}`);
      await element.click();
      await page.waitForSelector(BB.mentionChip.css, { timeout: TIMEOUT });
    },
  },
  "send.menu": { css: BB.menu.css, state: "the message box's send menu open", make: openSendMenu, after: () => page.keyboard.press("Escape") },
  "dialog.sendLater": {
    css: BB.dialog.css,
    state: "the Send later dialog open (closed again without sending)",
    make: async () => {
      await openSendMenu();
      if (!(await clickText(BB.sendLaterItem.css, BB.sendLaterItem.text))) throw new Error(`${BB.sendLaterItem.text} is not in the menu`);
      await page.waitForSelector(BB.dialog.css, { timeout: TIMEOUT });
    },
    after: () => page.keyboard.press("Escape"),
  },
  "timeline.running": { css: BB.timelinePanel.css, state: "a running turn, its steps folded", make: () => page.waitForSelector(BB.runningVerb.css, { timeout: TIMEOUT }) },
  "timeline.running.open": {
    css: BB.timelinePanel.css,
    state: "a running turn, its first folded step opened",
    make: async () => {
      await page.waitForSelector(BB.runningVerb.css, { timeout: TIMEOUT });
      // A step of the turn's own: the first folded one in its bundle (the environment row is folded too).
      await page.click(`${BB.rowListBundle.css} ${BB.foldedSteps.css}`);
      await sleep(500);
    },
  },
  "timeline.running.chat-on": { css: BB.timelinePanel.css, state: "a running turn with the chat restyle on", make: () => page.waitForSelector(BB.runningVerb.css, { timeout: TIMEOUT }) },
  "timeline.finished": { css: BB.timelinePanel.css, state: "a finished turn, its steps folded", make: () => page.waitForSelector(BB.timelineRow.css, { timeout: TIMEOUT }) },
  "timeline.unread": { css: BB.timelinePanel.css, state: "a thread with an unread step", make: () => page.waitForSelector(BB.unreadDivider.css, { timeout: TIMEOUT }) },
  "thread.column": { css: BB.timelinePanel.css, state: "a finished thread's reading column" },
  "message.prose": { css: BB.timelinePanel.css, state: "an agent reply of prose, inline code and a code block, and the user's message", make: () => page.waitForSelector(BB.markdownParagraph.css, { timeout: TIMEOUT }) },
  "selection.pill": {
    css: BB.selectionActions.css,
    state: "the Selection actions pill after a mouse selection over agent prose",
    make: async () => {
      // BB tracks a selection only inside an agent reply; the person's own message has no pill.
      await page.waitForSelector(BB.agentProse.css, { timeout: TIMEOUT });
      const box = await (await page.$(BB.agentProse.css)).boundingBox();
      await page.mouse.move(box.x + 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 8 });
      await page.mouse.up();
      await page.waitForSelector(BB.selectionActions.css, { timeout: TIMEOUT });
    },
  },
  "banner.approval": { css: BB.composer.css, state: "an approval card in the banner stack", make: () => page.waitForSelector(BB.approvalBanner.css, { timeout: TIMEOUT }) },
  "banner.child": { css: BB.composer.css, state: "a running child thread's banner", make: () => page.waitForSelector(BB.bannerCard.css, { timeout: TIMEOUT }) },
  "terminal.open": {
    around: [BB.rightPanelToggle.css, BB.terminalCanvas.css],
    state: "the right panel open on the thread's terminal tab",
    make: async () => {
      await page.waitForSelector(BB.rightPanelToggle.css, { timeout: TIMEOUT });
      await clickText(BB.rightPanelToggle.css, "Show");
      await waitText(BB.panelToolbar.css, "");
      if (!(await clickText(`${BB.panelToolbar.css} button`, PARAMS.terminalTitle))) throw new Error(`no toolbar tab reads ${PARAMS.terminalTitle}`);
      await page.waitForSelector(BB.terminalCanvas.css, { timeout: TIMEOUT });
      await sleep(1000);
    },
  },
  newThread: { css: BB.newThreadPanel.css, state: "the project's New thread page" },
  "settings.view": { css: "main", state: "genui-next's settings page inside BB's settings" },
  "settings.appearance": { css: "main", state: "BB's Appearance settings page", make: () => page.waitForSelector(BB.paletteButton.css, { timeout: TIMEOUT }) },
  "menu.palette": {
    css: BB.menu.css,
    state: "BB's Palette menu open",
    make: async () => {
      await page.waitForSelector(BB.paletteButton.css, { timeout: TIMEOUT });
      await page.click(BB.paletteButton.css);
      await page.waitForSelector(BB.menu.css, { timeout: TIMEOUT });
    },
    after: () => page.keyboard.press("Escape"),
  },
};

/**
 * In the page: the root's outerHTML (or null), the <html> element's attributes and its inherited
 * computed styles. Each element of the copy carries the computed styles the probes read (`computed`,
 * the registry's COMPUTED) as data-computed JSON, and its ::before, where that has content, as
 * data-computed-before; a value is written only where the cascade doesn't imply it (bb-page.ts
 * computedOf reads them back). The page itself is not written to.
 */
function readRegion(root, computed) {
  let element = null;
  if (root.css !== undefined) element = document.querySelector(root.css);
  else {
    const groups = root.around.map((css) => [...document.querySelectorAll(css)]);
    if (groups.every((nodes) => nodes.length > 0)) {
      const nodes = groups.flat();
      element = nodes[0];
      while (element !== null && !nodes.every((node) => element.contains(node))) element = element.parentElement;
    }
  }
  const htmlAttributes = Object.fromEntries([...document.documentElement.attributes].map((a) => [a.name, a.value]));
  const all = Object.entries(computed);
  const read = (el, pseudo) => {
    const style = getComputedStyle(el, pseudo);
    const values = {};
    for (const [prop, rule] of all) if (pseudo !== undefined || rule.only === undefined) values[prop] = style.getPropertyValue(prop).trim();
    values["font-family"] = (values["font-family"].split(",")[0] ?? "").trim().replace(/^["']|["']$/g, "");
    return values;
  };
  /** What the cascade doesn't imply: inherited values unlike the parent's, the rest unlike their initial. */
  const implied = (own, parent) => {
    const kept = {};
    for (const [prop, rule] of all) {
      if (own[prop] === undefined) continue;
      if (rule.inherited) {
        if (parent === undefined || own[prop] !== parent[prop]) kept[prop] = own[prop];
      } else if (own[prop] !== (rule.initial === "currentcolor" ? own.color : rule.initial)) kept[prop] = own[prop];
    }
    return kept;
  };
  const htmlValues = read(document.documentElement);
  const htmlComputed = Object.fromEntries(all.filter(([, rule]) => rule.inherited).map(([prop]) => [prop, htmlValues[prop]]));
  if (element === null) return { html: null, htmlAttributes, htmlComputed };
  const live = [element, ...element.querySelectorAll("*")];
  const copy = element.cloneNode(true);
  const copies = [copy, ...copy.querySelectorAll("*")];
  const values = new Map([[document.documentElement, htmlValues], ...live.map((el) => [el, read(el)])]);
  live.forEach((el, at) => {
    const own = values.get(el);
    // The root is compared with <html>, which the fixture holds (bb-page.ts), not with BB's elements between.
    const parent = at === 0 ? htmlValues : values.get(el.parentElement);
    const kept = implied(own, parent);
    if (Object.keys(kept).length > 0) copies[at].setAttribute("data-computed", JSON.stringify(kept));
    const content = getComputedStyle(el, "::before").getPropertyValue("content").trim();
    if (content !== "none" && content !== "normal" && content !== "") {
      const before = read(el, "::before");
      copies[at].setAttribute("data-computed-before", JSON.stringify({ ...implied(before, own), content: before.content }));
    }
  });
  return { html: copy.outerHTML, htmlAttributes, htmlComputed };
}

for (const region of PARAMS.regions ?? []) {
  const spec = REGIONS[region];
  if (!expect(`${region} is a region the capture knows`, spec !== undefined, Object.keys(REGIONS), region)) continue;
  const root = spec.css !== undefined ? { css: spec.css } : { around: spec.around };
  let reached = true;
  try {
    await page.goto(new URL(PARAMS.path, BASE).href, { waitUntil: "networkidle2", timeout: TIMEOUT * 2 });
    if (spec.make !== undefined) await spec.make();
    else await page.waitForSelector(spec.css ?? spec.around[0], { timeout: TIMEOUT });
  } catch (error) {
    reached = expect(`${region}: its state`, false, spec.state, String(error && error.message ? error.message : error));
  }
  const read = await page.evaluate(readRegion, root, COMPUTED);
  const found = read.html !== null;
  if (reached) expect(`${region}: its root`, found, root, null);
  captures.push({ region, root, state: spec.state, found, html: read.html, htmlAttributes: read.htmlAttributes, htmlComputed: read.htmlComputed, url: page.url(), viewport: page.viewport() });
  if (spec.after !== undefined) await spec.after().catch(() => {});
}

JSON.stringify({ probe: "dom-capture", pass: failures.length === 0, failures, captures });
