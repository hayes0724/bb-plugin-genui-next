// Live check of the fonts feature, for the live runner on a disposable BB
// instance (the runner passes `browser`, BASE and PARAMS). The runner calls it
// once per phase on the same page, in order, and takes a screenshot after each.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     phase: "setup" | "set" | "glyphs" | "terminal" | "reset" | "restore",
//     path: "/settings/plugins/genui-next",   // the plugin's settings page
//     threadPath: "/projects/…/threads/…",     // a thread, for the terminal phase
//     fontUrl: "https://…/x.woff2",            // a public font file, for setup
//     timeoutMs: 20000,                        // optional
//   };
//
// Phases:
//   setup     Adds the font at PARAMS.fontUrl to the library as "Probe Mono"
//             through the plugin's RPC.
//   set       (L1) In the Fonts view, types "Lato" (a device font) into the
//             interface font and "Probe Mono" (the library face) into the code
//             font; sets the terminal font to "Nowhere Mono" (no such family)
//             through the RPC the CLI's `fonts set` also calls. Then reloads
//             and checks each role, its source and its token on <html>.
//   glyphs    (L4) The platform font Chrome drew each role's sample with, read
//             over CDP: Lato, the library face (a custom font) and, for the
//             missing family, the device's fallback. Also each role's status.
//   terminal  (L3) Records whether an open terminal picks up a new terminal
//             font: after the setting changes, after the colour scheme
//             changes, and after the terminal is opened again. BB offers a
//             terminal only on a thread with a running environment; on one
//             without (an imported fixture thread) the phase records that it
//             measured nothing (`skipped`).
//   reset     (L2) Reset on the code font inherits it, and the token loses the
//             alias; turning the switch off removes the overlay's elements.
//   restore   Inherits every fonts setting and removes the added face.
//
// Preset phases, for the fonts-preset run (a fixture theme's preset applied
// through theme sync; the runner selects the palettes and the instance is
// discarded afterwards, so these phases restore nothing):
//   preset    The server's intent (fonts.get: each role's family, source and
//             resolution, the packaged face in the library), the tokens on
//             <html>, each role's status, and the platform font Chrome drew
//             with, over CDP: in the Fonts view's three samples, then on
//             PARAMS.threadPath's prose, inline code and code block (found by
//             their text, so the page is not written to). PARAMS.expect:
//             { source: "preset" | "base", fallback: "<family>" }; the packaged
//             face draws the interface and terminal, and the missing system
//             family's code falls back to `fallback`, the palette's own mono.
//   off       PARAMS.via "switch": turns the fonts switch off through the RPC
//             the CLI's `fonts set enabled off` calls, and checks the intent
//             is kept. "plugin": the runner has disabled the plugin. Either
//             way, on the thread: no overlay element, no token naming a
//             preset family, the prose not in the packaged face (BB's own
//             sans) and the code
//             in PARAMS.expect.fallback (BB's own stack).
//   on        Turns the fonts switch back on; the runner then runs preset.
//
// Returns { probe, phase, pass, failures: [{ check, expected, actual }], ... }.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.phase !== "string") throw new Error("Prefix the script with const PARAMS = { phase, path };");
const PHASE = PARAMS.phase;
const PATH = PARAMS.path ?? "/settings/plugins/genui-next";
const TIMEOUT_MS = PARAMS.timeoutMs ?? 20000;
const LIBRARY_FAMILY = "Probe Mono";
const DEVICE_FAMILY = "Lato";
const MISSING_FAMILY = "Nowhere Mono";
// The dusk fixture's dusk-type preset (themes/fixtures/theme-fixture-dusk/presets/dusk-type.json).
const PACKAGED_FAMILY = "GenUI Fixture Block";
const PRESET_MISSING = "GenUI Fixture Missing";
const PRESET_INTENT = { sans: PACKAGED_FAMILY, mono: PRESET_MISSING, terminal: PACKAGED_FAMILY };
// The text the live runner's fonts-preset thread holds, one reply of prose, inline code and a code block.
const THREAD_TEXT = { prose: "Fixture prose for the interface font.", inline: "fixtureInlineCode", block: "fixtureBlockCode" };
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

/** Polls the server until `check(snapshot)` holds. */
async function untilServer(what, check, ms = TIMEOUT_MS) {
  const started = Date.now();
  for (;;) {
    const snapshot = await rpc("fonts.get", null).catch(() => null);
    if (snapshot !== null && check(snapshot)) return snapshot;
    if (Date.now() - started > ms) {
      expect(`${what} within ${ms} ms`, false, true, snapshot);
      return snapshot;
    }
    await sleep(200);
  }
}

/** The page's three font tokens, as <html> computes them. */
const tokens = () =>
  page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    return Object.fromEntries(["sans", "mono", "terminal"].map((role) => [role, style.getPropertyValue(`--font-${role}`).trim()]));
  });

/** Opens the plugin's settings page and the Fonts view. */
async function openFonts() {
  await page.goto(`${origin}${PATH}`, { waitUntil: "networkidle2" });
  await until("the settings area", () => document.querySelector("[data-gnx-view]") !== null || [...document.querySelectorAll("[role=tab], button, a")].some((element) => element.textContent.trim() === "Settings"));
  await page.evaluate(() => {
    if (document.querySelector("[data-gnx-view]") !== null) return;
    [...document.querySelectorAll("[role=tab], button, a")].find((element) => element.textContent.trim() === "Settings")?.click();
  });
  await until("the Fonts tab", () => {
    const tab = [...document.querySelectorAll('[role="tab"]')].find((element) => element.textContent.trim() === "Fonts");
    if (tab === undefined) return false;
    tab.click();
    return true;
  });
  return until("the Fonts view", () => document.querySelector("#gnx-fonts-mono") !== null);
}

/** Replaces a role picker's text as a person types it, then leaves the field. */
async function typeInto(id, text, leave) {
  await page.click(`#${id}`, { clickCount: 3 });
  await page.keyboard.press("Backspace");
  await page.keyboard.type(text);
  await page.keyboard.press(leave);
}

const statuses = () =>
  page.evaluate(() =>
    Object.fromEntries(
      ["sans", "mono", "terminal"].map((role) => {
        const field = document.querySelector(`[data-gnx-leaf="fonts.${role}"]`);
        return [role, field?.querySelector('[aria-live="polite"]')?.textContent ?? null];
      }),
    ),
  );

/** What Chrome drew `selector`'s text with, over CDP. */
async function platformFonts(client, selector) {
  const { root } = await client.send("DOM.getDocument", { depth: -1 });
  const { nodeId } = await client.send("DOM.querySelector", { nodeId: root.nodeId, selector });
  if (!nodeId) return null;
  const { fonts } = await client.send("CSS.getPlatformFontsForNode", { nodeId });
  return fonts;
}

/** What Chrome drew the element whose own text holds `text` with, over CDP; null when no element holds it. */
async function platformFontsByText(client, text) {
  await client.send("DOM.getDocument", { depth: -1 });
  const { searchId, resultCount } = await client.send("DOM.performSearch", { query: `//*[text()[contains(., "${text}")]]` });
  try {
    if (resultCount === 0) return null;
    const { nodeIds } = await client.send("DOM.getSearchResults", { searchId, fromIndex: 0, toIndex: 1 });
    const { fonts } = await client.send("CSS.getPlatformFontsForNode", { nodeId: nodeIds[0] });
    return fonts;
  } finally {
    await client.send("DOM.discardSearchResults", { searchId }).catch(() => {});
  }
}

/** The font that drew most of a node's glyphs. */
const mostGlyphs = (fonts) => (fonts ?? []).reduce((best, font) => (best === null || font.glyphCount > best.glyphCount ? font : best), null);

/** Each named node's platform fonts, read over one CDP session. */
async function drawnBy(targets) {
  const client = await page.createCDPSession();
  try {
    await client.send("DOM.enable");
    await client.send("CSS.enable");
    const drawn = {};
    for (const [name, target] of Object.entries(targets)) drawn[name] = target.selector ? await platformFonts(client, target.selector) : await platformFontsByText(client, target.text);
    return drawn;
  } finally {
    await client.detach().catch(() => {});
  }
}

/** The fonts the page uses, settled: every face that loads has loaded. */
async function settled(withPackaged) {
  if (withPackaged) await until("the packaged face loaded", () => [...document.fonts].some((face) => face.family.includes("gnx-font-") && face.status === "loaded"));
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await sleep(300);
}

/** Opens the fonts-preset thread and waits for its three texts. */
async function openThread() {
  await page.goto(`${origin}${PARAMS.threadPath}`, { waitUntil: "networkidle2" });
  await until("the thread's prose and code", (texts) => texts.every((text) => document.body.innerText.includes(text)), Object.values(THREAD_TEXT));
}

const THREAD_TARGETS = { prose: { text: THREAD_TEXT.prose }, inline: { text: THREAD_TEXT.inline }, block: { text: THREAD_TEXT.block } };
const brief = (font) => (font === null ? null : { familyName: font.familyName, isCustomFont: font.isCustomFont, glyphCount: font.glyphCount });
const isPackaged = (font) => font?.familyName === PACKAGED_FAMILY && font?.isCustomFont === true;
const isDevice = (font, family) => font?.familyName === family && font?.isCustomFont === false;

/** On the thread with the overlay off: BB's own stacks draw it. */
async function checkOff(fallback) {
  await openThread();
  await settled(false);
  out.elements = await page.evaluate(() => document.querySelectorAll("style[data-gnx-fonts]").length);
  out.tokens = await tokens();
  const drawn = await drawnBy(THREAD_TARGETS);
  out.thread = Object.fromEntries(Object.entries(drawn).map(([name, fonts]) => [name, brief(mostGlyphs(fonts))]));
  expect("no overlay element", out.elements === 0, 0, out.elements);
  expect("no token names a preset family or alias", !Object.values(out.tokens).some((value) => value.includes(PACKAGED_FAMILY) || value.includes(PRESET_MISSING) || value.includes("gnx-font-")), "BB's stacks", out.tokens);
  // BB's own sans is a web font (Inter) it ships, so the prose is custom either way: the check is the family.
  expect("the prose is not in the packaged face", out.thread.prose !== null && out.thread.prose.familyName !== PACKAGED_FAMILY, `not ${PACKAGED_FAMILY}`, out.thread.prose);
  expect(`the inline code is in BB's own ${fallback}`, isDevice(out.thread.inline, fallback), fallback, out.thread.inline);
  expect(`the code block is in BB's own ${fallback}`, isDevice(out.thread.block, fallback), fallback, out.thread.block);
}

/** Opens the right panel if it is closed, then a terminal in it; records the controls seen when none matches. */
async function openTerminal() {
  const named = () =>
    page.evaluate(() => [...document.querySelectorAll("button, [role=button], [role=tab], [role=menuitem]")].map((element) => (element.getAttribute("aria-label") ?? element.textContent ?? "").trim()).filter((name) => name !== ""));
  const click = (pattern) =>
    page.evaluate((source) => {
      const pattern = new RegExp(source);
      const target = [...document.querySelectorAll("button, [role=button], [role=tab], [role=menuitem]")].find((element) => pattern.test((element.getAttribute("aria-label") ?? element.textContent ?? "").trim()));
      if (target === undefined) return null;
      target.click();
      return (target.getAttribute("aria-label") ?? target.textContent ?? "").trim();
    }, pattern.source);
  if (await page.evaluate(() => document.querySelector(".xterm") !== null)) return { clicked: "already open" };
  const panel = await click(/^Show right panel/);
  await sleep(1200);
  for (const pattern of [/^(Open terminal|Show terminal|New terminal|Terminal)$/, /^(Open new tab|New tab|Add tab)/]) {
    const clicked = await click(pattern);
    if (clicked === null) continue;
    await sleep(800);
    if (await page.evaluate(() => document.querySelector(".xterm") !== null)) return { panel, clicked };
    const inMenu = await click(/^(Open terminal|Terminal|New terminal|Start terminal)/);
    if (inMenu !== null) return { panel, clicked: `${clicked} → ${inMenu}` };
    return { panel, clicked: null, after: clicked, seen: [...new Set(await named())].slice(-40) };
  }
  return { panel, clicked: null, seen: [...new Set(await named())].slice(0, 120) };
}

/** The font family the open terminal measures with (xterm's measure element), or null. */
const terminalFont = () =>
  page.evaluate(() => {
    const measure = document.querySelector(".xterm .xterm-char-measure-element");
    return measure === null ? null : measure.style.fontFamily || getComputedStyle(measure).fontFamily;
  });

/** L3: the open terminal's font at open, after the setting changes, after a scheme change, and reopened. */
async function measureTerminal() {
  await until("a terminal", () => document.querySelector(".xterm") !== null);
  out.atOpen = await terminalFont();
  await rpc("fonts.updateSettings", { terminal: "DejaVu Sans Mono" });
  await sleep(2500);
  out.token = (await tokens()).terminal;
  out.afterSet = await terminalFont();
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  await sleep(2500);
  out.afterSchemeChange = await terminalFont();
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
  await page.reload({ waitUntil: "networkidle2" });
  await sleep(1500);
  out.reopened = await openTerminal();
  await until("the terminal again", () => document.querySelector(".xterm") !== null);
  out.afterReopen = await terminalFont();
  expect("a terminal opened after the change uses the new font", (out.afterReopen ?? "").includes("DejaVu Sans Mono"), "DejaVu Sans Mono, …", out.afterReopen);
}

try {
  if (PHASE === "setup") {
    await page.goto(`${origin}/`, { waitUntil: "networkidle2" });
    const before = await rpc("fonts.get", null);
    out.before = { settings: before.settings, library: before.library.length };
    const added = await rpc("fonts.addFromUrl", { url: PARAMS.fontUrl, family: LIBRARY_FAMILY });
    out.face = added.face;
    expect("the face was added", added.outcome === "added" && added.face.family === LIBRARY_FAMILY, "added", added.outcome);
  } else if (PHASE === "set") {
    await page.setViewport({ width: 1400, height: 900 });
    await openFonts();
    await typeInto("gnx-fonts-sans", DEVICE_FAMILY, "Tab");
    await typeInto("gnx-fonts-mono", LIBRARY_FAMILY, "Enter");
    await rpc("fonts.updateSettings", { terminal: MISSING_FAMILY });
    await untilServer("the three roles stored", (s) => s.settings.sans === DEVICE_FAMILY && s.settings.mono === LIBRARY_FAMILY && s.settings.terminal === MISSING_FAMILY);
    await page.reload({ waitUntil: "networkidle2" });
    await openFonts();
    const snapshot = await rpc("fonts.get", null);
    out.settings = snapshot.settings;
    out.sources = snapshot.sources;
    out.roles = Object.fromEntries(Object.entries(snapshot.roles).map(([role, r]) => [role, r.kind === "library" ? { kind: r.kind, alias: r.alias, faces: r.faces.length } : r]));
    expect("sources after reload", ["sans", "mono", "terminal"].every((role) => snapshot.sources[role] === "base"), "base ×3", snapshot.sources);
    expect("roles resolve: system, library, system", snapshot.roles.sans.kind === "system" && snapshot.roles.mono.kind === "library" && snapshot.roles.terminal.kind === "system", "system, library, system", out.roles);
    const shown = await page.evaluate(() => ["sans", "mono", "terminal"].map((role) => document.querySelector(`#gnx-fonts-${role}`)?.value ?? null));
    expect("the pickers show the stored families", JSON.stringify(shown) === JSON.stringify([DEVICE_FAMILY, LIBRARY_FAMILY, MISSING_FAMILY]), [DEVICE_FAMILY, LIBRARY_FAMILY, MISSING_FAMILY], shown);
    const t = await until("the overlay's tokens", (alias) => {
      const style = getComputedStyle(document.documentElement);
      return style.getPropertyValue("--font-mono").includes(alias);
    }, snapshot.roles.mono.alias);
    void t;
    out.tokens = await tokens();
    expect("--font-sans starts with the device family", out.tokens.sans.startsWith(`"${DEVICE_FAMILY}"`), `"${DEVICE_FAMILY}", …`, out.tokens.sans);
    expect("--font-mono starts with the library alias", out.tokens.mono.startsWith(`"${snapshot.roles.mono.alias}"`), `"${snapshot.roles.mono.alias}", …`, out.tokens.mono);
    expect("--font-terminal starts with the missing family", out.tokens.terminal.startsWith(`"${MISSING_FAMILY}"`), `"${MISSING_FAMILY}", …`, out.tokens.terminal);
    out.elements = await page.evaluate(() => [...document.querySelectorAll("style[data-gnx-fonts]")].map((element) => element.getAttribute("data-gnx-fonts")));
  } else if (PHASE === "glyphs") {
    await openFonts();
    await until("the library face loaded", () => document.fonts.status === "loaded" && [...document.fonts].some((face) => face.family.includes("gnx-font-") && face.status === "loaded"));
    await page.evaluate(() => document.fonts.ready);
    const client = await page.createCDPSession();
    try {
      await client.send("DOM.enable");
      await client.send("CSS.enable");
      out.drawn = {};
      for (const role of ["sans", "mono", "terminal"]) out.drawn[role] = await platformFonts(client, `[data-gnx-font-sample="${role}"]`);
    } finally {
      await client.detach().catch(() => {});
    }
    out.statuses = await statuses();
    const first = (role) => out.drawn[role]?.[0] ?? null;
    expect("the interface sample is drawn in the device family", first("sans")?.familyName === DEVICE_FAMILY && first("sans")?.isCustomFont === false, DEVICE_FAMILY, first("sans"));
    expect("the code sample is drawn in the library face", first("mono")?.isCustomFont === true, "a custom font", first("mono"));
    expect("the terminal sample falls back to a device font", first("terminal") !== null && first("terminal").familyName !== MISSING_FAMILY && first("terminal").isCustomFont === false, "a device font", first("terminal"));
    expect("statuses", out.statuses.sans === "System font" && out.statuses.mono === "Loaded file" && out.statuses.terminal === "Not on this device, using BB default", "System font | Loaded file | Not on this device, using BB default", out.statuses);
  } else if (PHASE === "terminal") {
    // Records what an open terminal does when the token changes. BB opens a terminal in the
    // thread's right panel: Show right panel, then the panel's terminal control.
    await page.goto(`${origin}${PARAMS.threadPath}`, { waitUntil: "networkidle2" });
    await sleep(1500);
    out.opened = await openTerminal();
    // BB offers a terminal only for a thread with a running environment; an imported fixture
    // thread has none. Then nothing is measured, and the result says so.
    if (out.opened.clicked === null) out.skipped = "no terminal control on this thread (no running environment); L3 not measured";
    else await measureTerminal();
  } else if (PHASE === "reset") {
    await openFonts();
    await page.click('[aria-label="Reset Code font"]');
    const after = await untilServer("the code font inherited", (s) => s.settings.mono === null && s.sources.mono === "default");
    out.afterReset = { settings: after?.settings, sources: after?.sources };
    const others = after?.settings.sans === DEVICE_FAMILY && after?.settings.terminal !== null;
    expect("the other roles are kept", others, "sans and terminal kept", after?.settings);
    await until("the code token without the alias", () => !getComputedStyle(document.documentElement).getPropertyValue("--font-mono").includes("gnx-font-"));
    out.monoToken = (await tokens()).mono;
    await page.click("#gnx-fonts-enabled");
    await untilServer("the switch off", (s) => s.settings.enabled === false);
    const gone = await until("the overlay's elements removed", () => document.querySelectorAll("style[data-gnx-fonts]").length === 0);
    out.elementsAfterDisable = gone ? 0 : await page.evaluate(() => document.querySelectorAll("style[data-gnx-fonts]").length);
    out.tokensAfterDisable = await tokens();
    expect("no token names a chosen family", !Object.values(out.tokensAfterDisable).some((value) => value.includes(DEVICE_FAMILY) || value.includes("gnx-font-")), "BB's stacks", out.tokensAfterDisable);
  } else if (PHASE === "restore") {
    await page.goto(`${origin}/`, { waitUntil: "networkidle2" });
    await rpc("theme.inherit", { paths: ["fonts.enabled", "fonts.sans", "fonts.mono", "fonts.terminal"] });
    const snapshot = await rpc("fonts.get", null);
    for (const face of snapshot.library.filter((entry) => entry.family === LIBRARY_FAMILY)) await rpc("fonts.remove", { id: face.id });
    const after = await rpc("fonts.get", null);
    out.restored = { settings: after.settings, library: after.library.length };
    expect("settings back to their defaults", after.settings.enabled === true && after.settings.sans === null && after.settings.mono === null && after.settings.terminal === null, "defaults", after.settings);
    expect("the added face removed", !after.library.some((entry) => entry.family === LIBRARY_FAMILY), 0, after.library.length);
  } else if (PHASE === "preset") {
    const { source, fallback } = PARAMS.expect ?? {};
    if (typeof source !== "string" || typeof fallback !== "string") throw new Error("preset needs PARAMS.expect = { source, fallback }");
    await page.setViewport({ width: 1400, height: 900 });
    await openFonts();
    const snapshot = await rpc("fonts.get", null);
    out.settings = snapshot.settings;
    out.sources = snapshot.sources;
    out.roles = Object.fromEntries(Object.entries(snapshot.roles).map(([role, r]) => [role, r.kind === "library" ? { kind: r.kind, alias: r.alias, faces: r.faces.length } : r]));
    out.library = snapshot.library.map((face) => ({ family: face.family, weight: face.weight, style: face.style }));
    expect("the preset's intent", ["sans", "mono", "terminal"].every((role) => snapshot.settings[role] === PRESET_INTENT[role]) && snapshot.settings.enabled === true, { ...PRESET_INTENT, enabled: true }, snapshot.settings);
    expect(`each role's source is ${source}`, ["sans", "mono", "terminal"].every((role) => snapshot.sources[role] === source), source, snapshot.sources);
    expect("roles resolve: library, system, library", snapshot.roles.sans.kind === "library" && snapshot.roles.mono.kind === "system" && snapshot.roles.terminal.kind === "library", "library, system, library", out.roles);
    await until("the overlay's tokens", (family) => getComputedStyle(document.documentElement).getPropertyValue("--font-mono").includes(family), PRESET_MISSING);
    await settled(true);
    out.tokens = await tokens();
    expect("--font-sans starts with the packaged face's alias", snapshot.roles.sans.kind === "library" && out.tokens.sans.startsWith(`"${snapshot.roles.sans.alias}"`), "the alias first", out.tokens.sans);
    expect(`--font-mono is the missing family, then ${fallback}`, out.tokens.mono.startsWith(`"${PRESET_MISSING}", "${fallback}"`), `"${PRESET_MISSING}", "${fallback}", …`, out.tokens.mono);
    out.statuses = await statuses();
    const samples = await drawnBy({ sans: { selector: '[data-gnx-font-sample="sans"]' }, mono: { selector: '[data-gnx-font-sample="mono"]' }, terminal: { selector: '[data-gnx-font-sample="terminal"]' } });
    out.samples = Object.fromEntries(Object.entries(samples).map(([role, fonts]) => [role, brief(mostGlyphs(fonts))]));
    out.samplesAll = samples;
    expect("the interface sample is drawn in the packaged face", isPackaged(out.samples.sans), PACKAGED_FAMILY, out.samples.sans);
    expect(`the code sample falls back to ${fallback}`, isDevice(out.samples.mono, fallback), fallback, out.samples.mono);
    expect("the terminal sample is drawn in the packaged face", isPackaged(out.samples.terminal), PACKAGED_FAMILY, out.samples.terminal);
    await openThread();
    await settled(true);
    const thread = await drawnBy(THREAD_TARGETS);
    out.thread = Object.fromEntries(Object.entries(thread).map(([name, fonts]) => [name, brief(mostGlyphs(fonts))]));
    out.threadAll = thread;
    expect("the thread's prose is drawn in the packaged face", isPackaged(out.thread.prose), PACKAGED_FAMILY, out.thread.prose);
    expect(`the thread's inline code falls back to ${fallback}`, isDevice(out.thread.inline, fallback), fallback, out.thread.inline);
    expect(`the thread's code block falls back to ${fallback}`, isDevice(out.thread.block, fallback), fallback, out.thread.block);
  } else if (PHASE === "off") {
    const fallback = PARAMS.expect?.fallback;
    if (typeof fallback !== "string") throw new Error("off needs PARAMS.expect = { fallback }");
    if (PARAMS.via === "switch") {
      await page.goto(`${origin}/`, { waitUntil: "networkidle2" });
      await rpc("fonts.updateSettings", { enabled: false });
      const after = await untilServer("the switch off", (s) => s.settings.enabled === false);
      out.settings = after?.settings;
      expect("the roles' intent is kept", ["sans", "mono", "terminal"].every((role) => after?.settings[role] === PRESET_INTENT[role]), PRESET_INTENT, after?.settings);
    } else if (PARAMS.via !== "plugin") throw new Error('off needs PARAMS.via = "switch" | "plugin"');
    await checkOff(fallback);
  } else if (PHASE === "on") {
    await page.goto(`${origin}/`, { waitUntil: "networkidle2" });
    await rpc("fonts.updateSettings", { enabled: true });
    const after = await untilServer("the switch on", (s) => s.settings.enabled === true);
    out.settings = after?.settings;
  } else {
    expect("a known phase", false, "setup|set|glyphs|terminal|reset|restore|preset|off|on", PHASE);
  }
} catch (error) {
  expect("the phase ran", false, "no error", String(error && error.message ? error.message : error));
}

JSON.stringify({ probe: "fonts", phase: PHASE, pass: failures.length === 0, failures, ...out }, null, 1);
