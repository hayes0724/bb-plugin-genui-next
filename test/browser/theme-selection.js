// Live check of committed theme selection through path-installed themes, for
// the live runner on a disposable BB instance with GenUI Next and the fixture
// themes (themes/fixtures) installed. The runner makes each selection (a
// first install, BB's picker through the steps below, or `bb theme set`) and
// calls a step on the same page; each step reads GenUI Next's theme status
// through the plugin's RPC, as the Theme view does.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = { step, ... };   // per step, below
//
// Steps:
//   status         The theme status now, compact. { status }
//   await          After a selection the runner committed at PARAMS.since (ms
//                  since the epoch, this host's clock): polls the status every
//                  100 ms until PARAMS.expect holds, for PARAMS.timeoutMs.
//                  expect is one of
//                    { phase: "applied", identity, leaves: { path: value }, edits?: { path: value } }
//                      every preset leaf shows its value from the preset, and
//                      each edit its own value from the edit;
//                    { phase: "failed", identity, path? }
//                      the theme failed with a reason (and a path when path
//                      is true, that path when it is a string), and no preset
//                      layer shows;
//                    { phase: "plain", identity }.
//                  It must hold within PARAMS.deadlineMs (15 s by default).
//                  With expect.cause (a cause or a list of them), the run
//                  behind it is asserted too: once it holds, the status's
//                  memory.lastRun must be for expect.identity with one of
//                  those causes (event:system:config-changed for a
//                  selection, poll for a poll pickup), started no earlier
//                  than expect.runAfter (default `since`), so a leftover run
//                  for the same palette does not pass. lastRun is returned
//                  either way.
//                  Timings from `since`: observed (when this probe first saw
//                  the service's memory name the palette), applied (the
//                  server's own apply time), matched. The wake is classified
//                  against PARAMS.eventMs (2 s by default; the service polls
//                  every 10 s): on the apply time when there is one ("event"
//                  within it, else "poll"), otherwise on the observation,
//                  which is only an upper bound ("event" within it, else
//                  "unknown"). wakeBasis says which.
//   receipt        A theme package's first-install receipt, from its own
//                  install.status (PARAMS.pluginId). { receipt }
//   picker-hover   From the Theme view, follows "Change in Appearance" to BB's
//                  Appearance page, opens the Palette menu and rests the
//                  pointer on each of PARAMS.hover (palette names) for
//                  PARAMS.dwellMs, longer than the service's poll together.
//                  Then Escape. The hover must preview (the page's background
//                  changes at least once), and nothing is written: the
//                  status's revision, seq, activation and claim are as before,
//                  and BB's palette is unchanged.
//   picker-select  On BB's Appearance page (opened as above when not already
//                  there), opens the Palette menu and selects PARAMS.name.
//                  Returns { since }, taken right before the click, for await.
//   edit           Writes PARAMS.value to PARAMS.path (background.* only)
//                  through background.updateSettings, as the Background view
//                  does, and checks the leaf shows it as an edit.
//   reload-page    Reloads the page and waits for the plugin's RPC.
//   retry          Opens the Theme view at PARAMS.path, checks its header
//                  names the problem and offers Retry, presses it, and checks
//                  the theme still fails with a reason, no preset layer shows,
//                  and every leaf's base is as before (nothing is folded into
//                  base).
//
// Returns { probe: "theme-selection", step, pass, failures: [{ check, expected, actual }], ... }.
// Writes only through the steps named above: the edit, and Retry.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.step !== "string") throw new Error("Prefix the script with const PARAMS = { step, ... };");
const STEP = PARAMS.step;
const TIMEOUT_MS = PARAMS.timeoutMs ?? 30000;
const DEADLINE_MS = PARAMS.deadlineMs ?? 15000;
const EVENT_MS = PARAMS.eventMs ?? 2000;
const VIEW_PATH = PARAMS.viewPath ?? "/settings/plugins/genui-next";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");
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

/** The RPC is same-origin: opens the Theme view first when the page is elsewhere (about:blank). */
async function onOrigin() {
  if ((await page.evaluate(() => location.origin).catch(() => null)) !== new URL(BASE).origin) await page.goto(new URL(VIEW_PATH, BASE).href);
}

/** Another plugin's RPC, same-origin as the plugin's. */
const pluginRpc = (pluginId, method, input) =>
  page.evaluate(
    async ([pluginId, method, input]) => {
      const response = await fetch(`/api/v1/plugins/${pluginId}/rpc/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      const body = await response.json();
      if (!body.ok) throw new Error(`${pluginId} ${method}: ${JSON.stringify(body.error)}`);
      return body.result;
    },
    [pluginId, method, input],
  );

/** Deep equality for JSON values. */
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** What the steps compare and report of a status. */
const compact = (s) => ({
  identity: s.identity,
  phase: s.phase,
  reason: s.reason ?? null,
  path: s.path ?? null,
  revision: s.revision,
  activationRev: s.activationRev,
  seq: s.seq,
  appliedAt: s.appliedAt ?? null,
  observedThemeId: s.memory?.observedThemeId ?? null,
  memoryPhase: s.memory?.phase ?? null,
  retry: s.retry ?? null,
  assets: s.assets ?? {},
  unsupported: s.unsupported ?? [],
});

/** Why `s` does not yet meet `want`, or null when it does. */
function unmet(s, want) {
  if (s.identity !== want.identity) return `identity ${s.identity}`;
  if (s.phase !== want.phase) return `phase ${s.phase}`;
  if (want.phase === "applied") {
    const edits = want.edits ?? {};
    for (const [path, value] of Object.entries(want.leaves ?? {})) {
      if (Object.hasOwn(edits, path)) continue;
      const leaf = s.leaves?.[path];
      if (leaf === undefined) return `${path} missing`;
      if (leaf.source !== "preset" || !same(leaf.value, value)) return `${path} ${JSON.stringify(leaf.value)} from ${leaf.source}`;
    }
    for (const [path, value] of Object.entries(edits)) {
      const leaf = s.leaves?.[path];
      if (leaf?.source !== "edit" || !same(leaf.value, value)) return `${path} ${JSON.stringify(leaf?.value)} from ${leaf?.source}`;
    }
  }
  if (want.phase === "failed") {
    if (typeof s.reason !== "string" || s.reason === "") return "no reason";
    if (want.path === true && (typeof s.path !== "string" || s.path === "")) return "no path";
    if (typeof want.path === "string" && s.path !== want.path) return `path ${s.path}`;
    const presetLeaf = Object.entries(s.leaves ?? {}).find(([, leaf]) => leaf.source === "preset");
    if (presetLeaf !== undefined) return `${presetLeaf[0]} still from the preset`;
  }
  return null;
}

/** The page's background colour, which BB's palette (or its hover preview) sets. */
const canvas = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);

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

/** Opens the Theme view, then BB's Appearance page through its link; true when the Palette button shows. */
async function openAppearance() {
  const here = await page.evaluate((palette) => document.querySelector(palette) !== null, BB.paletteButton.css).catch(() => false);
  if (here) return true;
  await page.goto(new URL(VIEW_PATH, BASE).href);
  const href = await until("the Theme view's Change in Appearance link", () =>
    [...document.querySelectorAll("[data-gnx-theme-view] a")].find((a) => a.textContent.trim() === "Change in Appearance")?.getAttribute("href") ?? null,
  );
  if (href === null) return false;
  out.appearanceHref = href;
  await page.goto(new URL(href, BASE).href);
  return (await until("BB's Palette button", (palette) => document.querySelector(palette) !== null, BB.paletteButton.css)) !== null;
}

/** Opens the Palette menu with a real click (BB's menu opens on pointer down); the names of its items, or null. */
async function openPalette() {
  await page.click(BB.paletteButton.css);
  return until("the Palette menu", () => {
    const items = [...document.querySelectorAll('[role="menuitem"]')];
    return items.length === 0 ? null : items.map((item) => item.textContent.trim());
  });
}

/** The menu item for a palette name: its text is the name, then the plugin in brackets for a plugin palette. */
const itemIndex = (names, name) => names.findIndex((text) => text === name || (text.startsWith(name) && text.slice(name.length).trimStart().startsWith("(")));

async function itemHandle(name) {
  const items = await page.$$('[role="menuitem"]');
  const names = await Promise.all(items.map((item) => item.evaluate((element) => element.textContent.trim())));
  const at = itemIndex(names, name);
  return at === -1 ? null : items[at];
}

if (STEP === "status") {
  await onOrigin();
  out.status = compact(await rpc("theme.status", null));
} else if (STEP === "await") {
  const want = PARAMS.expect;
  const since = PARAMS.since;
  if (typeof since !== "number" || typeof want !== "object" || want === null) throw new Error("await needs PARAMS.since and PARAMS.expect");
  await onOrigin();
  const timings = { observed: null, applied: null, matched: null };
  let last = null;
  let why = "no status";
  for (;;) {
    const s = await rpc("theme.status", null).catch((error) => ({ error: error.message }));
    const at = Date.now() - since;
    if (s.error === undefined) {
      last = s;
      const themeId = want.identity.slice(want.identity.indexOf(":") + 1);
      if (timings.observed === null && s.memory?.observedThemeId === themeId) timings.observed = at;
      if (timings.applied === null && s.identity === want.identity && typeof s.appliedAt === "number" && s.appliedAt >= since) timings.applied = s.appliedAt - since;
      why = unmet(s, want);
      if (why === null) {
        timings.matched = at;
        break;
      }
    } else why = s.error;
    if (at > TIMEOUT_MS) break;
    await sleep(100);
  }
  out.timings = timings;
  if (timings.applied !== null) {
    out.wakeBasis = "applied";
    out.wake = timings.applied <= EVENT_MS ? "event" : "poll";
  } else if (timings.observed !== null) {
    out.wakeBasis = "observed";
    out.wake = timings.observed <= EVENT_MS ? "event" : "unknown";
  } else out.wake = null;
  out.status = last === null ? null : compact(last);
  out.lastRun = last?.memory?.lastRun ?? null;
  if (want.phase === "applied" && last !== null) out.leaves = Object.fromEntries(Object.keys({ ...want.leaves, ...want.edits }).map((path) => [path, last.leaves?.[path] ?? null]));
  if (expect(`${want.phase} ${want.identity} within ${TIMEOUT_MS} ms`, timings.matched !== null, null, why)) {
    expect(`${want.phase} ${want.identity} within ${DEADLINE_MS} ms`, timings.matched <= DEADLINE_MS, DEADLINE_MS, timings.matched);
    if (want.cause !== undefined) {
      const causes = [want.cause].flat();
      if (expect("the last run's palette", out.lastRun?.identity === want.identity, want.identity, out.lastRun)) {
        const after = want.runAfter ?? since;
        expect("the last run started after the selection", out.lastRun.at >= after, after, out.lastRun.at);
        expect("the last run's cause", causes.includes(out.lastRun.cause), causes, out.lastRun.cause);
      }
    }
  }
} else if (STEP === "receipt") {
  await onOrigin();
  const answer = await pluginRpc(PARAMS.pluginId, "install.status", {});
  out.receipt = answer?.receipt ?? null;
  expect(`${PARAMS.pluginId} has a first-install receipt`, out.receipt !== null, "a receipt", answer);
} else if (STEP === "picker-hover") {
  const names = PARAMS.hover ?? [];
  const dwellMs = PARAMS.dwellMs ?? 6000;
  if (await openAppearance()) {
    const before = compact(await rpc("theme.status", null));
    const resting = await canvas();
    const menu = await openPalette();
    out.menu = menu;
    const previews = [];
    if (menu !== null) {
      for (const name of names) {
        const item = await itemHandle(name);
        if (!expect(`the Palette menu lists ${name}`, item !== null, name, menu)) continue;
        await item.hover();
        await sleep(dwellMs);
        previews.push({ name, canvas: await canvas() });
      }
      await page.keyboard.press("Escape");
      await sleep(1000);
    }
    const after = compact(await rpc("theme.status", null));
    out.before = before;
    out.after = after;
    out.previews = previews;
    out.resting = { before: resting, after: await canvas() };
    expect("hovering previews a palette", previews.some((preview) => preview.canvas !== resting), "a canvas other than " + resting, previews);
    for (const key of ["identity", "revision", "activationRev", "seq", "appliedAt"]) {
      expect(`hovering writes nothing: ${key}`, same(before[key], after[key]), before[key], after[key]);
    }
    expect("the palette is back after Escape", out.resting.after === resting, resting, out.resting.after);
  }
} else if (STEP === "picker-select") {
  if (await openAppearance()) {
    const menu = await openPalette();
    out.menu = menu;
    const item = menu === null ? null : await itemHandle(PARAMS.name);
    if (expect(`the Palette menu lists ${PARAMS.name}`, item !== null, PARAMS.name, menu)) {
      await item.hover();
      out.since = Date.now();
      await item.click();
      await until("the Palette menu closes", () => document.querySelectorAll('[role="menuitem"]').length === 0, null, 5000);
    }
  }
} else if (STEP === "edit") {
  const path = PARAMS.path;
  if (typeof path !== "string" || !path.startsWith("background.")) throw new Error("edit writes a background.* leaf");
  await onOrigin();
  await rpc("background.updateSettings", { [path.slice("background.".length)]: PARAMS.value });
  const s = await rpc("theme.status", null);
  out.leaf = s.leaves?.[path] ?? null;
  out.status = compact(s);
  expect(`${path} shows the edit`, out.leaf?.source === "edit" && same(out.leaf.value, PARAMS.value), { source: "edit", value: PARAMS.value }, out.leaf);
} else if (STEP === "reload-page") {
  await page.reload();
  const started = Date.now();
  for (;;) {
    const ok = await rpc("theme.status", null).then(() => true, () => false);
    if (ok) break;
    if (Date.now() - started > TIMEOUT_MS) {
      expect(`the plugin answers after a reload within ${TIMEOUT_MS} ms`, false, true, false);
      break;
    }
    await sleep(150);
  }
} else if (STEP === "retry") {
  await page.goto(new URL(VIEW_PATH, BASE).href);
  const header = await until("the Theme view's header offers Retry", () => {
    const view = document.querySelector("[data-gnx-theme-view]");
    const retry = view === null ? null : [...view.querySelectorAll("header button")].find((button) => button.textContent.trim() === "Retry");
    return retry === undefined || retry === null ? null : { line: view.querySelector('header [role="status"]')?.textContent.trim() ?? null };
  });
  out.header = header;
  if (header !== null) {
    const before = await rpc("theme.status", null);
    expect("the header names the problem", typeof header.line === "string" && header.line !== "", "a status line", header.line);
    await page.evaluate(() => [...document.querySelectorAll("[data-gnx-theme-view] header button")].find((button) => button.textContent.trim() === "Retry").click());
    // The reply lands in the view; the status is read after it settles.
    const started = Date.now();
    let after = before;
    while (Date.now() - started < TIMEOUT_MS) {
      await sleep(250);
      after = await rpc("theme.status", null);
      if (after.memory?.phase !== "running" && after.phase !== "running") break;
    }
    out.before = compact(before);
    out.after = compact(after);
    expect("the theme still fails after Retry, with a reason", after.phase === "failed" && typeof after.reason === "string", "failed with a reason", { phase: after.phase, reason: after.reason ?? null });
    const presetLeaf = Object.entries(after.leaves ?? {}).find(([, leaf]) => leaf.source === "preset");
    expect("no preset layer shows after Retry", presetLeaf === undefined, null, presetLeaf?.[0] ?? null);
    const baseOf = (s) => Object.fromEntries(Object.entries(s.leaves ?? {}).filter(([, leaf]) => Object.hasOwn(leaf, "base")).map(([path, leaf]) => [path, leaf.base]));
    expect("Retry folds nothing into base", same(baseOf(before), baseOf(after)), baseOf(before), baseOf(after));
    out.line = await page.evaluate(() => document.querySelector('[data-gnx-theme-view] header [role="status"]')?.textContent.trim() ?? null);
  }
} else {
  throw new Error(`unknown step ${STEP}`);
}

JSON.stringify({ probe: "theme-selection", step: STEP, pass: failures.length === 0, failures, ...out });
