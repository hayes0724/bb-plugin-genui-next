// Live check of the chat motion parts (loader, shimmer, unread marker) on a
// running BB, for the live runner (one phase per call, on one page).
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     phase: "switches" | "running" | "reduced" | "look" | "unread-open" | "unread-clear" | "restore",
//     ...                     // per phase, below
//     timeoutMs: 20000,       // optional: wait for a route, a row or a mark
//   };
//
// The threads come from the runner: R has a step BB shows running (an execute
// tool call left in progress), U a finished step that is the first unread row
// after its turn's last reply, so BB puts its unread divider right before it.
//
// switches {a, b, rounds = 5, maxPluginRunMs = 8}: both threads are visited
//   by URL and once by sidebar click (warm), then `rounds` sidebar clicks each
//   way are timed (click to the target's last row in the DOM, plus two
//   frames) under a V8 CPU profile. Every sample is attributed to the plugin
//   bundle by walking its stack (perf.js's walk); the longest contiguous plugin
//   run must stay within maxPluginRunMs. The positive control flips chat.loader
//   between dots and drive over RPC (plugin code re-applies the root) and puts
//   back the value it found. No rule of a stylesheet the plugin adds (style
//   elements it marks data-gnx-*, CSSOM rules nested in @media, @layer or
//   @supports, adopted sheets) holds ":has("; BB's own count is reported only.
//   Switch times are info: they count only under the runner's load limit.
//   Then, outside the profile, `rounds` more switches to b each start its
//   running step's loader afresh, in a different frame each time: after each,
//   every gnx-chat-* animation on the icon holder (the loader's ::before and
//   the verb's band) gives its start misalignment, -(startTime + the phase
//   property for its period) modulo the period. Each must carry its phase
//   property, its delay must be that property plus a fixed offset (delay minus
//   phase the same every round, over rounds that wrote different phases, so
//   a stylesheet that ignored the property fails), and across the rounds the
//   misalignment of each animation (by name and pseudo-element) must spread
//   by at most maxPhaseSpreadMs (17, a frame): loaders started in different
//   frames move together.
// running {path}: on R, the running step's icon holder (the header's first
//   span's first span, found by position as markers.ts does) carries
//   data-gnx-chat-icon, holds BB's icon as [data-icon], which computes to
//   display none, and its ::before (the loader) is 14 px square and animated;
//   the verb BB shines carries data-gnx-chat-shine and is animated.
// reduced {path}: prefers-reduced-motion is emulated as reduce (and left on
//   for the runner's screenshot; restore clears it): the loader's ::before and
//   the verb compute animation-name none, the still frame is painted (a
//   background image), BB's icon stays hidden and the verb still reads Running.
// running and reduced also take {loader, scheme}, both optional: `scheme` sets
//   the emulated colour scheme ("" or absent clears it), and `loader` (drive,
//   dots, orbit or bb) is set as chat.loader over RPC first, then checked for
//   itself. drive, dots and orbit: the root names the choice, the ::before
//   paints square cells (drive, orbit) or round ones (dots), and, in motion,
//   runs its period's animations (px-a..d at 650 ms; orb-0..7 at 950 ms) with
//   the holder carrying that period's phase property. bb: the root has no
//   loader token or choice, BB's icon shows and nothing is painted before it;
//   the verb still shines (the holder keeps its running mark, the shimmer's
//   phase carrier). Each animation's delay must be its period's phase plus
//   its stagger (90 ms steps for drive and dots, 110 for orbit): the holder
//   carries every period's phase, so the delay shows which one the loader
//   reads. The result carries `clip`, a rectangle round the
//   step's icon and verb, for the runner's close-up. The loader is left set:
//   restore puts it back.
// look {scheme, reducedMotion}: sets the emulated colour scheme and reduced
//   motion ("" clears either), for a screenshot.
// unread-open {path, from}: from `from` (by URL), a frame recorder and a
//   layout-shift observer start, then U is opened by its sidebar row. BB's
//   divider must be marked data-gnx-chat-unread and folded (0 px), the step
//   after it must be a work row whose header carries data-gnx-chat-unread-step
//   and "New"; the gap from the row above to the step must equal BB's gap
//   between rows with no divider (measured on the same list) within 0.5 px;
//   in no painted frame (read after paint) may the step sit off that gap (a
//   fold landing a frame late is a jump), and no painted frame may show a
//   folded divider before a message (a stale fold). Layout shifts are reported
//   only: BB's own scroll restore and pinned-to-end scrolling move every row,
//   the step's neighbours too, which the gap does not count.
// unread-clear {path}: after the runner sent U a follow-up turn (the page stays
//   open): reports what BB did with its divider (removed, moved or kept) and
//   requires that it no longer marks the step, that the step lost "New", that
//   the step's gap stayed BB's in every painted frame since open, and that no
//   painted frame showed a folded divider before a message. Layout shifts are
//   reported only, as above.
// restore {loader}: puts chat.loader back to `loader` when it differs, and
//   clears both emulations.
//
// Returns { probe, phase, pass, failures, ... }. Nothing is written but
// chat.loader (control, a running or reduced loader, restore), which restore
// puts back.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
const PHASES = ["switches", "running", "reduced", "look", "unread-open", "unread-clear", "restore"];
if (typeof PARAMS !== "object" || PARAMS === null || !PHASES.includes(PARAMS.phase)) throw new Error(`Prefix the script with const PARAMS = { phase: ${PHASES.join(" | ")} };`);
const PHASE = PARAMS.phase;
const TIMEOUT_MS = PARAMS.timeoutMs ?? 20000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const threadOf = (path) => /\/threads\/(thr_[a-z0-9]+)/.exec(path ?? "")?.[1] ?? null;
const PANEL = BB.timelinePanel.css;
/** BB's hooks the page-side code reads; passed into each callback, where BB does not exist. */
const DOM = Object.freeze({
  panel: BB.timelinePanel.css,
  row: BB.timelineRow.css,
  rowAttr: BB.timelineRow.attr,
  divider: BB.unreadDivider.css,
  dividerAttr: BB.unreadDivider.attr,
  verb: BB.runningVerb.css,
  summary: BB.summaryRow.css,
  iconAttr: BB.stepIcon.attr,
  sidebarAttr: BB.sidebarRow.attr,
});
/**
 * Each chat.loader choice as styles.ts draws it: round or square cells, its animations in order,
 * their period, and the stagger between them (animation i starts at its period's phase plus
 * i x gap). bb draws nothing.
 */
const PIXELS = ["a", "b", "c", "d"].map((step) => `gnx-chat-px-${step}`);
const LOADER_LOOKS = {
  drive: { round: false, names: PIXELS, period: 650, gap: 90 },
  dots: { round: true, names: PIXELS, period: 650, gap: 90 },
  orbit: { round: false, names: [0, 1, 2, 3, 4, 5, 6, 7].map((step) => `gnx-chat-orb-${step}`), period: 950, gap: 110 },
  bb: null,
};
/** A CSS time ("-0.243s", "90ms", "12.5ms") in ms, or null. */
const msOf = (time) => {
  const match = /^(-?[\d.]+(?:e-?\d+)?)(ms|s)$/.exec(String(time ?? "").trim());
  return match === null ? null : Number(match[1]) * (match[2] === "s" ? 1000 : 1);
};

const page = await browser.getPage("main");
const failures = [];
const expect = (check, ok, expected, actual) => {
  if (!ok) failures.push({ check, expected, actual });
};
const out = { probe: "chat-motion", phase: PHASE };

/** Opens `path` by URL and waits for its timeline. */
async function open(path) {
  await page.goto(BASE + path);
  await page.waitForSelector(`${PANEL} ${BB.timelineRow.css}`, { timeout: TIMEOUT_MS });
}

/** Calls a plugin RPC from the page. */
const rpc = (method, input) =>
  page.evaluate(async (method, input) => {
    const response = await fetch(`/api/v1/plugins/genui-next/rpc/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
    return (await response.json()).result;
  }, method, input);

/** Opens collapsed sidebar groups, whose rows are not rendered. */
const openSidebarGroups = () =>
  page.evaluate(() => {
    for (const button of document.querySelectorAll("button[aria-expanded=false]")) {
      if (/^(Inactive|Settled|Active|Running|Idle) \(/.test(button.textContent.trim())) button.click();
    }
  });

/**
 * The running step: its row, header (button), icon holder, BB's icon, verb, and the loader's computed
 * look. A running bundle's header shines first, so the verb is the first whose own row is no summary.
 */
const runningParts = () =>
  page.evaluate((dom) => {
    const verb = [...document.querySelectorAll(`${dom.panel} ${dom.verb}`)].find((shine) => shine.closest(dom.row)?.matches(dom.summary) === false) ?? null;
    if (verb === null) return null;
    const row = verb.closest(dom.row);
    const box = row.firstElementChild;
    const top = box?.firstElementChild ?? null;
    const step = top?.classList.contains("group/timeline-row") && top.firstElementChild?.tagName === "BUTTON" ? top.firstElementChild : top?.tagName === "DIV" ? top : null;
    const holder = step?.firstElementChild?.firstElementChild ?? null;
    const icon = holder === null ? null : [...holder.children].find((child) => child.hasAttribute(dom.iconAttr)) ?? null;
    const before = holder === null ? null : getComputedStyle(holder, "::before");
    const verbStyle = getComputedStyle(verb);
    // The close-up: the holder (icon or loader) through the verb, padded; the whole header when the holder is missing.
    const from = (holder ?? step ?? row).getBoundingClientRect();
    const to = verb.getBoundingClientRect();
    const clipLeft = Math.min(from.left, to.left) - 8;
    const clipTop = Math.min(from.top, to.top) - 6;
    const clip = { x: Math.max(0, Math.floor(clipLeft)), y: Math.max(0, Math.floor(clipTop)), width: Math.ceil(Math.max(from.right, to.right) + 8 - clipLeft), height: Math.ceil(Math.max(from.bottom, to.bottom) + 6 - clipTop) };
    const holderStyle = holder === null ? null : getComputedStyle(holder);
    const phases = holderStyle === null ? {} : Object.fromEntries([650, 950, 1400].map((period) => [period, holderStyle.getPropertyValue(`--gnx-chat-phase-${period}`).trim() || null]));
    return {
      rowId: row.getAttribute(dom.rowAttr),
      rowWork: row.getAttribute("data-gnx-chat-work"),
      stepTag: step?.tagName ?? null,
      holderMarked: holder?.hasAttribute("data-gnx-chat-icon") ?? false,
      holderText: holder?.textContent.trim().slice(0, 80) ?? null,
      icon: icon === null ? null : { tag: icon.tagName.toLowerCase(), name: icon.getAttribute(dom.iconAttr), display: getComputedStyle(icon).display },
      loader: before === null ? null : { content: before.content, width: before.width, height: before.height, animationName: before.animationName, animationDuration: before.animationDuration, animationDelay: before.animationDelay, backgroundImage: before.backgroundImage.slice(0, 60), round: before.backgroundImage.includes("radial-gradient"), square: before.backgroundImage.includes("linear-gradient") },
      phases,
      clip,
      verb: { text: verb.textContent.trim(), marked: verb.hasAttribute("data-gnx-chat-shine"), animationName: verbStyle.animationName, maskImage: verbStyle.maskImage || verbStyle.webkitMaskImage || "" },
      root: { chat: document.documentElement.getAttribute("data-gnx-chat"), loader: document.documentElement.getAttribute("data-gnx-chat-loader") },
      reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
    };
  }, DOM);

const waitRunning = async () => {
  await page.waitForFunction((panel) => document.querySelector(`${panel} [data-gnx-chat-icon]`) !== null, { timeout: TIMEOUT_MS }, PANEL).catch(() => {});
  await sleep(500);
  return runningParts();
};

// ---- Attribution (perf.js's walk) ----------------------------------------------------------
async function pluginBundles() {
  return new Set(
    await page.evaluate(async () => {
      const urls = performance
        .getEntriesByType("resource")
        .map((entry) => entry.name.replace(/\?.*/, ""))
        .filter((url) => /plugin-app-assets\/[^/]+\/app\.js$/.test(url));
      const found = [];
      for (const url of new Set(urls)) {
        const source = await (await fetch(url)).text();
        if (source.includes("data-gnx-chat-icon") || source.includes("data-gnx-background")) found.push(url);
      }
      return found;
    }),
  );
}

function analyze(profile, bundles) {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map();
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  const isPlugin = (node) => bundles.has(node.callFrame.url.replace(/\?.*/, ""));
  const memo = new Map();
  const hasPlugin = (id) => {
    if (memo.has(id)) return memo.get(id);
    const result = isPlugin(nodes.get(id)) || (parent.has(id) && hasPlugin(parent.get(id)));
    memo.set(id, result);
    return result;
  };
  const idle = (id) => ["(idle)", "(program)", "(garbage collector)"].includes(nodes.get(id).callFrame.functionName);
  let busy = 0;
  let plugin = 0;
  let run = 0;
  let longest = 0;
  let runs = 0;
  const self = new Map();
  /** The longest run's samples: its start index and length, to break it down after the walk. */
  let runStart = 0;
  let longestAt = [0, 0];
  for (let index = 0; index < profile.samples.length; index += 1) {
    const id = profile.samples[index];
    const dt = profile.timeDeltas[index + 1] ?? profile.timeDeltas[index] ?? 0;
    if (!idle(id)) busy += dt;
    if (hasPlugin(id)) {
      plugin += dt;
      if (run === 0) {
        runs += 1;
        runStart = index;
      }
      run += dt;
      if (run > longest) longestAt = [runStart, index + 1];
      longest = Math.max(longest, run);
      const frame = nodes.get(id).callFrame;
      const key = `${frame.functionName || "(anonymous)"}@${frame.url.split("/").pop().replace(/\?.*/, "")}:${frame.lineNumber}`;
      self.set(key, (self.get(key) ?? 0) + dt);
    } else run = 0;
  }
  const ms = (us) => Math.round(us / 100) / 10;
  // The longest run, broken down: self time by function, and the plugin frames on the stack (outermost
  // first) by time, so a miss names its code.
  const label = (id) => {
    const frame = nodes.get(id).callFrame;
    return `${frame.functionName || "(anonymous)"}@${frame.url.split("/").pop().replace(/\?.*/, "")}:${frame.lineNumber}:${frame.columnNumber}`;
  };
  const runSelf = new Map();
  const runStacks = new Map();
  for (let index = longestAt[0]; index < longestAt[1]; index += 1) {
    const id = profile.samples[index];
    const dt = profile.timeDeltas[index + 1] ?? profile.timeDeltas[index] ?? 0;
    runSelf.set(label(id), (runSelf.get(label(id)) ?? 0) + dt);
    const chain = [];
    for (let at = id; at !== undefined; at = parent.get(at)) if (isPlugin(nodes.get(at))) chain.unshift(label(at));
    const key = chain.join(" > ");
    runStacks.set(key, (runStacks.get(key) ?? 0) + dt);
  }
  const top = (map, n) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, us]) => `${name} ${ms(us)} ms`);
  return {
    durationMs: ms(profile.endTime - profile.startTime),
    samples: profile.samples.length,
    busyMs: ms(busy),
    pluginMs: ms(plugin),
    pluginRuns: runs,
    longestPluginRunMs: ms(longest),
    pluginTopSelf: [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, us]) => `${name} ${ms(us)} ms`),
    longestRun: { samples: longestAt[1] - longestAt[0], self: top(runSelf, 10), pluginStacks: top(runStacks, 8) },
  };
}

async function profiled(cdp, interval, work) {
  await cdp.send("Profiler.enable");
  await cdp.send("Profiler.setSamplingInterval", { interval });
  await cdp.send("Profiler.start");
  let value;
  let profile = null;
  try {
    value = await work();
  } finally {
    profile = (await cdp.send("Profiler.stop")).profile;
    await cdp.send("Profiler.disable");
  }
  return { value, profile };
}

/** Rules holding ":has(" in the plugin's sheets (style elements marked data-gnx-*, adopted sheets) and in BB's, nested rules included. */
const hasScan = () =>
  page.evaluate(() => {
    const flat = (rules, into) => {
      for (const rule of rules) {
        if (rule.cssRules && rule.cssRules.length > 0) flat(rule.cssRules, into);
        into.push(rule.cssText);
      }
      return into;
    };
    const rulesOf = (sheet) => {
      try {
        return flat(sheet.cssRules, []);
      } catch {
        return null;
      }
    };
    const owned = (sheet) => {
      const node = sheet.ownerNode;
      return node instanceof Element && node.getAttributeNames().some((name) => name.startsWith("data-gnx"));
    };
    const plugin = { sheets: 0, rules: 0, has: [], styleText: 0 };
    const bb = { sheets: 0, unreadable: 0, has: 0 };
    for (const sheet of document.styleSheets) {
      const rules = rulesOf(sheet);
      if (owned(sheet)) {
        plugin.sheets += 1;
        plugin.rules += rules?.length ?? 0;
        for (const text of rules ?? []) if (text.includes(":has(")) plugin.has.push(text.slice(0, 160));
        if ((sheet.ownerNode.textContent ?? "").includes(":has(")) plugin.styleText += 1;
      } else {
        bb.sheets += 1;
        if (rules === null) bb.unreadable += 1;
        else bb.has += rules.filter((text) => text.includes(":has(")).length;
      }
    }
    const adopted = [...document.adoptedStyleSheets].map((sheet) => rulesOf(sheet) ?? []);
    return { plugin, bb, adopted: { sheets: adopted.length, has: adopted.flat().filter((text) => text.includes(":has(")).length } };
  });

/** A recorded frame whose divider is folded (marked or 0 px) before a message row, which keeps BB's divider. */
const staleFold = (frame) => frame.divider !== null && /^(assistant|user|user-seed|system)/.test(frame.divider.beforeKind ?? "") && (frame.divider.marked || frame.divider.height === 0);

const media = (scheme, reducedMotion) =>
  page.emulateMediaFeatures([
    { name: "prefers-color-scheme", value: scheme ?? "" },
    { name: "prefers-reduced-motion", value: reducedMotion ?? "" },
  ]);

// ---- Phases --------------------------------------------------------------------------------
if (PHASE === "switches") {
  const A = threadOf(PARAMS.a);
  const B = threadOf(PARAMS.b);
  if (A === null || B === null) throw new Error("PARAMS.a and PARAMS.b must be thread routes");
  const ROUNDS = PARAMS.rounds ?? 5;
  const MAX_RUN = PARAMS.maxPluginRunMs ?? 8;
  const lastRowOf = async (path, thread) => {
    await open(path);
    await sleep(2000);
    return page.evaluate((thread, dom) => [...document.querySelectorAll(`[${dom.rowAttr}^="${thread}:"]`)].at(-1)?.getAttribute(dom.rowAttr) ?? null, thread, DOM);
  };
  const switchTo = (thread, lastRow) =>
    page.evaluate(
      (thread, lastRow, dom) =>
        new Promise((resolve, reject) => {
          const link = document.querySelector(`a[${dom.sidebarAttr}="${thread}"]`);
          if (!link) return reject(new Error(`No sidebar row for ${thread}`));
          const selector = `[${dom.rowAttr}="${CSS.escape(lastRow)}"]`;
          const start = performance.now();
          let done = false;
          const there = () => document.querySelector(selector) !== null && location.pathname.endsWith(thread);
          const finish = () => {
            if (done) return;
            done = true;
            observer.disconnect();
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - start)));
          };
          const observer = new MutationObserver(() => there() && finish());
          observer.observe(document.body, { childList: true, subtree: true });
          link.click();
          if (there()) finish();
          setTimeout(() => {
            if (!done) {
              observer.disconnect();
              reject(new Error(`Timed out waiting for ${lastRow}`));
            }
          }, 10000);
        }),
      thread,
      lastRow, DOM,
    );
  const lastA = await lastRowOf(PARAMS.a, A);
  await openSidebarGroups();
  const lastB = await lastRowOf(PARAMS.b, B);
  await openSidebarGroups();
  if (lastA === null || lastB === null) throw new Error("A switch thread rendered no rows");
  // Warm: one click each way, untimed.
  await switchTo(A, lastA);
  await sleep(600);
  await switchTo(B, lastB);
  await sleep(600);
  const bundles = await pluginBundles();
  const cdp = await page.createCDPSession();
  const toA = [];
  const toB = [];
  const { profile } = await profiled(cdp, 100, async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      toA.push(await switchTo(A, lastA));
      await sleep(600);
      toB.push(await switchTo(B, lastB));
      await sleep(600);
    }
  });
  const measured = analyze(profile, bundles);
  // Positive control: chat.loader flipped over RPC, then put back.
  const original = (await rpc("chat.get", null))?.settings?.loader ?? null;
  out.originalLoader = original;
  const control = await profiled(cdp, 100, async () => {
    try {
      for (let round = 0; round < 20; round += 1) {
        await rpc("chat.updateSettings", { loader: round % 2 === 0 ? "dots" : "drive" });
        await sleep(80);
      }
    } finally {
      if (original !== null) await rpc("chat.updateSettings", { loader: original });
    }
  });
  const controlProfile = analyze(control.profile, bundles);
  // Phase spread: each switch to b remounts its running step, so its loader starts in a new frame.
  const MAX_SPREAD = PARAMS.maxPhaseSpreadMs ?? 17;
  const phaseRead = () =>
    page.evaluate(async () => {
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      for (let tries = 0; tries < 60; tries += 1) {
        const holder = document.querySelector("[data-gnx-chat-icon]");
        const animations = holder?.getAnimations({ subtree: true }).filter((animation) => /^gnx-chat-/.test(animation.animationName ?? "")) ?? [];
        if (holder && animations.length > 0 && animations.every((animation) => animation.startTime !== null)) {
          const style = getComputedStyle(holder);
          return animations.map((animation) => {
            const period = Number(animation.effect.getTiming().duration);
            const raw = style.getPropertyValue(`--gnx-chat-phase-${period}`).trim();
            const phase = raw === "" ? null : Number.parseFloat(raw);
            const delay = Number(animation.effect.getTiming().delay);
            const off = (((-(animation.startTime + (phase ?? 0))) % period) + period) % period;
            return {
              name: animation.animationName,
              pseudo: animation.effect.pseudoElement ?? null,
              period,
              startTime: Math.round(animation.startTime * 10) / 10,
              phase,
              delay,
              // The stagger the stylesheet adds to the phase: fixed per animation when the delay holds the property.
              offsetMs: phase === null ? null : Math.round((delay - phase) * 10) / 10,
              misalignmentMs: Math.round((off > period / 2 ? off - period : off) * 10) / 10,
            };
          });
        }
        await frame();
      }
      return null;
    });
  const phaseRounds = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    await switchTo(A, lastA);
    await sleep(600);
    await switchTo(B, lastB);
    await sleep(300);
    phaseRounds.push(await phaseRead());
  }
  // The plugin's attribute writes over one switch each way (outside every profile): how many per mark,
  // and how many found the same value already there (a scope scanned twice).
  const countWrites = async (thread, lastRow) => {
    await page.evaluate(() => {
      const counts = {};
      const native = Element.prototype.setAttribute;
      window.__gnxWrites = { counts, native };
      Element.prototype.setAttribute = function (name, value) {
        if (name.startsWith("data-gnx-chat")) {
          const entry = (counts[name] ??= { sets: 0, same: 0 });
          entry.sets += 1;
          if (this.getAttribute(name) === String(value)) entry.same += 1;
        }
        return native.call(this, name, value);
      };
    });
    let counts;
    try {
      await switchTo(thread, lastRow);
      await sleep(300);
    } finally {
      counts = await page.evaluate(() => {
        Element.prototype.setAttribute = window.__gnxWrites.native;
        const { counts } = window.__gnxWrites;
        delete window.__gnxWrites;
        return counts;
      });
    }
    return { counts, ...(await page.evaluate((dom) => ({ rows: document.querySelectorAll(dom.row).length, elements: document.querySelectorAll(`${dom.row} *`).length }), DOM)) };
  };
  out.writes = { toA: await countWrites(A, lastA) };
  await sleep(600);
  out.writes.toB = await countWrites(B, lastB);
  // Keyed by animation and pseudo-element: the loader's ::before and the verb's band apart.
  const keyOf = (animation) => `${animation.name}${animation.pseudo ?? ""}`;
  const spreadOf = (values) => Math.round((Math.max(...values) - Math.min(...values)) * 10) / 10;
  const byKey = {};
  const offsetsByKey = {};
  for (const reading of phaseRounds) {
    for (const animation of reading ?? []) {
      (byKey[keyOf(animation)] ??= []).push(animation.misalignmentMs);
      if (animation.offsetMs !== null) (offsetsByKey[keyOf(animation)] ??= []).push(animation.offsetMs);
    }
  }
  const spreads = Object.fromEntries(Object.entries(byKey).map(([key, values]) => [key, spreadOf(values)]));
  const maxSpread = Math.max(0, ...Object.values(spreads));
  // The phase reaches the animation only if its delay moves with the property: delay minus phase is the same every round.
  const offsetSpreads = Object.fromEntries(Object.entries(offsetsByKey).map(([key, values]) => [key, spreadOf(values)]));
  // Distinct phases per animation: two periods differ even within one round, so only a key's own rounds tell.
  const phasesByKey = {};
  for (const reading of phaseRounds) for (const animation of reading ?? []) if (animation.phase !== null) (phasesByKey[keyOf(animation)] ??= new Set()).add(animation.phase);
  const distinctPhases = Object.fromEntries(Object.entries(phasesByKey).map(([key, values]) => [key, values.size]));
  const unphased = phaseRounds.flatMap((reading) => (reading ?? []).filter((animation) => animation.phase === null).map((animation) => animation.name));
  out.phase = { rounds: phaseRounds, spreadMsByAnimation: spreads, maxSpreadMs: maxSpread, offsetSpreadMsByAnimation: offsetSpreads, distinctPhasesByAnimation: distinctPhases };
  const after = (await rpc("chat.get", null))?.settings?.loader ?? null;
  const scan = await hasScan();
  const median = (values) => {
    const sorted = [...values].sort((x, y) => x - y);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };
  const visible = await page.evaluate(() => document.visibilityState);
  expect("the chat restyle is on", await page.evaluate(() => document.documentElement.hasAttribute("data-gnx-chat")), true, false);
  expect("plugin bundle found", bundles.size > 0, "> 0", bundles.size);
  expect("positive control sees plugin code", controlProfile.pluginMs > 0, "> 0 ms", controlProfile.pluginMs);
  expect("the control put chat.loader back", after === original, original, after);
  expect(`no plugin run over ${MAX_RUN} ms across the switches`, measured.longestPluginRunMs <= MAX_RUN, `<= ${MAX_RUN}`, measured.longestPluginRunMs);
  expect("the plugin adds a chat stylesheet", scan.plugin.sheets > 0, "> 0", scan.plugin.sheets);
  expect("a running loader after every switch to b", phaseRounds.every((reading) => reading !== null), ROUNDS, phaseRounds.filter((reading) => reading !== null).length);
  expect("every loader animation carries its phase property", unphased.length === 0, [], [...new Set(unphased)]);
  expect("the rounds wrote different phases for each animation (the check below can tell)", Object.keys(distinctPhases).length > 0 && Object.values(distinctPhases).every((count) => count > 1), "> 1 each", distinctPhases);
  expect("each animation's delay is its phase property plus a fixed offset", Object.values(offsetSpreads).every((spread) => spread <= 0.5) && Object.keys(offsetSpreads).length > 0, "<= 0.5 ms", offsetSpreads);
  expect(`loaders started in different frames share a phase within ${MAX_SPREAD} ms`, maxSpread <= MAX_SPREAD, `<= ${MAX_SPREAD}`, spreads);
  expect("no plugin rule holds :has(", scan.plugin.has.length === 0 && scan.plugin.styleText === 0 && scan.adopted.has === 0, 0, { rules: scan.plugin.has, styleText: scan.plugin.styleText, adopted: scan.adopted.has });
  Object.assign(out, {
    threads: { a: A, b: B, lastA, lastB },
    visible,
    switchesMs: { toA: toA.map(Math.round), toB: toB.map(Math.round) },
    medianMs: Math.round(median([...toA, ...toB]) * 10) / 10,
    pluginBundles: [...bundles].map((url) => url.split("/").slice(-3).join("/")),
    profile: measured,
    positiveControl: controlProfile,
    hasScan: scan,
  });
} else if (PHASE === "running" || PHASE === "reduced") {
  const choice = PARAMS.loader ?? null;
  if (choice !== null && !Object.hasOwn(LOADER_LOOKS, choice)) throw new Error(`PARAMS.loader must be one of ${Object.keys(LOADER_LOOKS).join(", ")}`);
  await media(PARAMS.scheme ?? "", PHASE === "reduced" ? "reduce" : "");
  if (threadOf(PARAMS.path) !== threadOf(await page.evaluate(() => location.pathname))) await open(PARAMS.path);
  if (choice !== null) {
    await rpc("chat.updateSettings", { loader: choice });
    // The overlay re-reads on chat:changed; the root names the choice once applied (bb: no loader at all).
    const applied = await page
      .waitForFunction(
        (choice) => {
          const root = document.documentElement;
          const token = (root.getAttribute("data-gnx-chat") ?? "").split(" ").includes("loader");
          return choice === "bb" ? !token && !root.hasAttribute("data-gnx-chat-loader") : token && root.getAttribute("data-gnx-chat-loader") === choice;
        },
        { timeout: TIMEOUT_MS },
        choice,
      )
      .then(() => true, () => false);
    expect(`the root takes chat.loader ${choice}`, applied, choice, await page.evaluate(() => ({ chat: document.documentElement.getAttribute("data-gnx-chat"), loader: document.documentElement.getAttribute("data-gnx-chat-loader") })));
  }
  const parts = await waitRunning();
  out.parts = parts;
  out.loader = choice;
  out.clip = parts?.clip ?? null;
  expect("BB shows a running step (a shining verb)", parts !== null, "a running step", null);
  if (parts !== null) {
    const look = choice === null ? null : LOADER_LOOKS[choice];
    expect("the step header is found by position (button)", parts.stepTag === "BUTTON", "BUTTON", parts.stepTag);
    expect("BB's step icon carries data-icon inside the holder", parts.icon !== null && parts.icon.name !== null && parts.icon.name !== "", `an element with ${BB.stepIcon.attr}`, parts.icon);
    expect("the verb carries data-gnx-chat-shine", parts.verb.marked, true, false);
    expect("the verb reads Running", /^Running\b/.test(parts.verb.text), "Running…", parts.verb.text);
    if (choice === "bb") {
      // The holder keeps data-gnx-chat-icon under bb: it is the running mark that also carries the
      // shimmer's phase. With no loader token on the root, no rule paints from it or hides BB's icon.
      expect("the root has no loader token", !(parts.root.chat ?? "").split(" ").includes("loader"), "no loader", parts.root.chat);
      expect("the root names no loader choice", parts.root.loader === null, null, parts.root.loader);
      expect("BB's icon shows", parts.icon !== null && parts.icon.display !== "none", "not none", parts.icon?.display ?? null);
      expect("nothing is painted before the icon", (parts.loader?.backgroundImage ?? "none") === "none", "none", parts.loader?.backgroundImage ?? null);
    } else {
      expect("the icon holder carries data-gnx-chat-icon", parts.holderMarked, true, false);
      expect("BB's icon is hidden behind the loader", parts.icon?.display === "none", "none", parts.icon?.display ?? null);
      expect("the loader is 14 px square", parts.loader?.width === "14px" && parts.loader?.height === "14px", "14px × 14px", parts.loader && `${parts.loader.width} × ${parts.loader.height}`);
      expect("the loader is painted", (parts.loader?.backgroundImage ?? "none") !== "none", "a background image", parts.loader?.backgroundImage ?? null);
      if (look !== null) {
        expect(`the root names ${choice}`, parts.root.loader === choice, choice, parts.root.loader);
        expect(`${choice} paints ${look.round ? "round" : "square"} cells`, parts.loader?.round === look.round && parts.loader?.square === !look.round, look.round ? "radial gradients" : "linear gradients only", parts.loader && { round: parts.loader.round, square: parts.loader.square });
      }
    }
    if (PHASE === "running") {
      expect("motion is not reduced", parts.reducedMotion === false, false, parts.reducedMotion);
      expect("the verb's band animates", parts.verb.animationName !== "none", "an animation", parts.verb.animationName);
      if (choice !== "bb") expect("the loader animates", parts.loader?.animationName !== "none", "an animation", parts.loader?.animationName ?? null);
      if (look !== null && choice !== "bb") {
        const names = (parts.loader?.animationName ?? "").split(",").map((name) => name.trim());
        const durations = (parts.loader?.animationDuration ?? "").split(",").map((duration) => duration.trim());
        expect(`${choice} runs its own animations`, names.length === look.names.length && names.every((name, index) => name === look.names[index]), look.names, names);
        expect(`${choice}'s animations run ${look.period} ms`, durations.length === names.length && durations.every((duration) => duration === `${look.period / 1000}s`), `${look.period / 1000}s each`, durations);
        expect(`the holder carries the ${look.period} ms phase`, parts.phases[look.period] !== null, "a phase", parts.phases);
        // The holder carries every period's phase (markers.ts writes all three), so only the delays show
        // which one the loader reads: animation i's delay must be that phase plus i x gap, within 1 ms.
        const phase = msOf(parts.phases[look.period]);
        const delays = (parts.loader?.animationDelay ?? "").split(",").map(msOf);
        const wanted = look.names.map((_, index) => (phase === null ? null : phase + index * look.gap));
        const off = delays.map((delay, index) => (delay === null || wanted[index] == null ? null : Math.round((delay - wanted[index]) * 1000) / 1000));
        out.delays = { phase: parts.phases[look.period], delays: parts.loader?.animationDelay ?? null, offMs: off };
        expect(`${choice}'s delays are the ${look.period} ms phase plus ${look.gap} ms steps`, delays.length === look.names.length && off.every((value) => value !== null && Math.abs(value) <= 1), `phase + i x ${look.gap} ms, within 1 ms`, out.delays);
      }
    } else {
      expect("reduced motion is emulated", parts.reducedMotion === true, true, parts.reducedMotion);
      expect("the verb holds still", parts.verb.animationName === "none", "none", parts.verb.animationName);
      if (choice !== "bb") expect("the loader holds still", parts.loader?.animationName === "none", "none", parts.loader?.animationName ?? null);
    }
  }
} else if (PHASE === "look") {
  await media(PARAMS.scheme ?? "", PARAMS.reducedMotion ?? "");
  await sleep(600);
  out.media = await page.evaluate(() => ({ dark: matchMedia("(prefers-color-scheme: dark)").matches, reduced: matchMedia("(prefers-reduced-motion: reduce)").matches }));
} else if (PHASE === "restore") {
  await media("", "");
  const now = (await rpc("chat.get", null))?.settings?.loader ?? null;
  if (typeof PARAMS.loader === "string" && now !== PARAMS.loader) await rpc("chat.updateSettings", { loader: PARAMS.loader });
  const back = (await rpc("chat.get", null))?.settings?.loader ?? null;
  out.loader = { found: now, wanted: PARAMS.loader ?? null, now: back };
  if (typeof PARAMS.loader === "string") expect("chat.loader is back", back === PARAMS.loader, PARAMS.loader, back);
  out.media = await page.evaluate(() => ({ reduced: matchMedia("(prefers-reduced-motion: reduce)").matches }));
} else if (PHASE === "unread-open") {
  const U = threadOf(PARAMS.path);
  if (U === null || threadOf(PARAMS.from) === null) throw new Error("PARAMS.path and PARAMS.from must be thread routes");
  await media("", "");
  await open(PARAMS.from);
  await openSidebarGroups();
  await page.waitForSelector(BB.sidebarRowOf.css(U), { timeout: TIMEOUT_MS });
  // The recorder: every frame, the divider, the row after it (the step, once seen, by id) and the row
  // above; frames are kept when something changed. Layout shifts are kept with their sources' rows.
  await page.evaluate((U, dom) => {
    const state = { thread: U, stepId: null, frames: [], shifts: [], started: performance.now(), last: "" };
    window.__gnxMotion = state;
    const rowOf = (node) => (node instanceof Element ? node : node?.parentElement)?.closest?.(dom.row) ?? null;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        state.shifts.push({
          at: Math.round(entry.startTime - state.started),
          value: Math.round(entry.value * 10000) / 10000,
          recentInput: entry.hadRecentInput,
          rows: (entry.sources ?? []).map((source) => rowOf(source.node)?.getAttribute(dom.rowAttr) ?? (source.node?.getAttribute?.(dom.dividerAttr) ?? null)),
        });
      }
    }).observe({ type: "layout-shift" });
    // Read after paint: a rAF callback can run before the plugin's own rAF flush in the same frame,
    // so each frame posts a message from rAF and reads in its handler, a task after the frame.
    const channel = new MessageChannel();
    const kindOf = (rowId) => rowId?.split(":")[1] ?? null;
    const read = () => {
      const panel = document.querySelector(dom.panel);
      const divider = panel?.querySelector(dom.divider) ?? null;
      if (state.stepId === null && divider !== null && location.pathname.endsWith(U)) state.stepId = divider.nextElementSibling?.getAttribute(dom.rowAttr) ?? null;
      const step = state.stepId === null ? null : panel?.querySelector(`[${dom.rowAttr}="${CSS.escape(state.stepId)}"]`) ?? null;
      const above = step?.previousElementSibling?.matches(dom.divider) ? step.previousElementSibling.previousElementSibling : step?.previousElementSibling ?? null;
      const header = step?.querySelector("[data-gnx-chat-unread-step]") ?? null;
      const record = {
        divider: divider === null ? null : { key: divider.getAttribute(dom.dividerAttr), before: divider.nextElementSibling?.getAttribute(dom.rowAttr) ?? null, beforeKind: kindOf(divider.nextElementSibling?.getAttribute(dom.rowAttr)), marked: divider.hasAttribute("data-gnx-chat-unread"), height: Math.round(divider.getBoundingClientRect().height * 10) / 10 },
        step: step === null ? null : { gap: above === null ? null : Math.round((step.getBoundingClientRect().top - above.getBoundingClientRect().bottom) * 10) / 10, top: Math.round(step.getBoundingClientRect().top * 10) / 10, new: header !== null && getComputedStyle(header, "::after").content.includes("New") },
      };
      const text = JSON.stringify(record);
      if (text !== state.last && state.frames.length < 4000) state.frames.push({ at: Math.round(performance.now() - state.started), ...record });
      state.last = text;
      if (!state.stopped) state.raf = requestAnimationFrame(frame);
    };
    channel.port1.onmessage = read;
    const frame = () => channel.port2.postMessage(0);
    state.raf = requestAnimationFrame(frame);
  }, U, DOM);
  await page.click(BB.sidebarRowOf.css(U));
  await page.waitForFunction(() => window.__gnxMotion.stepId !== null, { timeout: TIMEOUT_MS }).catch(() => {});
  await sleep(2000);
  const now = await page.evaluate((dom) => {
    const state = window.__gnxMotion;
    state.openedAt = Math.round(performance.now() - state.started);
    const panel = document.querySelector(dom.panel);
    const divider = panel.querySelector(dom.divider);
    const step = state.stepId === null ? null : panel.querySelector(`[${dom.rowAttr}="${CSS.escape(state.stepId)}"]`);
    const header = step?.querySelector("[data-gnx-chat-unread-step]") ?? null;
    // BB's gap between window items with no divider between them, in the same list.
    const list = step?.parentElement ?? null;
    const gaps = [];
    const items = list === null ? [] : [...list.children];
    for (let index = 1; index < items.length; index += 1) {
      const [a, b] = [items[index - 1], items[index]];
      if (a.matches(dom.divider) || b.matches(dom.divider)) continue;
      gaps.push(Math.round((b.getBoundingClientRect().top - a.getBoundingClientRect().bottom) * 10) / 10);
    }
    const counts = {};
    for (const gap of gaps) counts[gap] = (counts[gap] ?? 0) + 1;
    const baseline = gaps.length === 0 ? null : Number(Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0]);
    const above = divider?.previousElementSibling ?? step?.previousElementSibling ?? null;
    return {
      stepId: state.stepId,
      divider: divider === null ? null : { key: divider.getAttribute(dom.dividerAttr), marked: divider.hasAttribute("data-gnx-chat-unread"), height: divider.getBoundingClientRect().height, text: divider.textContent.trim().slice(0, 40), role: divider.querySelector("[role]")?.getAttribute("role") ?? null },
      step: step === null ? null : { work: step.getAttribute("data-gnx-chat-work"), headerMarked: header !== null, newText: header === null ? null : getComputedStyle(header, "::after").content, gap: above === null ? null : Math.round((step.getBoundingClientRect().top - above.getBoundingClientRect().bottom) * 10) / 10 },
      baselineGap: baseline,
      gaps: counts,
      frames: state.frames.length,
    };
  }, DOM);
  const recorded = await page.evaluate(() => ({ frames: window.__gnxMotion.frames, shifts: window.__gnxMotion.shifts }));
  const offGap = recorded.frames.filter((frame) => frame.step !== null && frame.step.gap !== null && now.baselineGap !== null && Math.abs(frame.step.gap - now.baselineGap) > 0.5);
  const staleFolds = recorded.frames.filter(staleFold);
  const stepShifts = recorded.shifts.filter((shift) => !shift.recentInput && shift.rows.includes(now.stepId));
  Object.assign(out, { thread: U, ...now, offGapFrames: offGap.length, staleFoldFrames: staleFolds.length, shifts: recorded.shifts, stepShifts, recorder: recorded.frames.slice(0, 60) });
  expect("BB put its unread divider before a row", now.divider !== null && now.stepId !== null, "a divider", now.divider);
  if (now.divider !== null && now.step !== null) {
    expect("the row after the divider is a work step", now.step.work !== null, "data-gnx-chat-work", now.step.work);
    expect("the divider carries data-gnx-chat-unread", now.divider.marked, true, false);
    expect("the divider is folded", now.divider.height === 0, 0, now.divider.height);
    expect("the step header carries data-gnx-chat-unread-step", now.step.headerMarked, true, false);
    expect("the step header shows New", (now.step.newText ?? "").includes("New"), '"New"', now.step.newText);
    expect("BB's gap between rows was measured", now.baselineGap !== null, "a gap", now.gaps);
    expect("the step sits at BB's gap below the row above (no extra gap, no overlap)", now.baselineGap !== null && now.step.gap !== null && Math.abs(now.step.gap - now.baselineGap) <= 0.5, now.baselineGap, now.step.gap);
    expect("no painted frame showed the step off BB's gap (no fold jump)", offGap.length === 0, 0, offGap.slice(0, 5));
    expect("no painted frame showed a folded divider before a message", staleFolds.length === 0, 0, staleFolds.slice(0, 5));
  }
} else if (PHASE === "unread-clear") {
  const state = await page.evaluate((dom) => {
    const state = window.__gnxMotion;
    if (state === undefined) return null;
    const panel = document.querySelector(dom.panel);
    const divider = panel?.querySelector(dom.divider) ?? null;
    const step = state.stepId === null ? null : panel?.querySelector(`[${dom.rowAttr}="${CSS.escape(state.stepId)}"]`) ?? null;
    const header = step?.querySelector("[data-gnx-chat-unread-step]") ?? null;
    const above = step?.previousElementSibling ?? null;
    return {
      thread: state.thread,
      stepId: state.stepId,
      openedAt: state.openedAt ?? null,
      onThread: location.pathname.endsWith(state.thread),
      divider: divider === null ? null : { key: divider.getAttribute(dom.dividerAttr), before: divider.nextElementSibling?.getAttribute(dom.rowAttr) ?? null, marked: divider.hasAttribute("data-gnx-chat-unread"), height: divider.getBoundingClientRect().height },
      step: step === null ? null : { headerMarked: header !== null, newText: header === null ? null : getComputedStyle(header, "::after").content, aboveIsDivider: above?.matches(dom.divider) ?? false, gap: above === null ? null : Math.round((step.getBoundingClientRect().top - above.getBoundingClientRect().bottom) * 10) / 10 },
      frames: state.frames,
      shifts: state.shifts,
    };
  }, DOM);
  expect("the recorder from unread-open is still running on U", state !== null && state.onThread, true, state === null ? null : { onThread: state.onThread });
  if (state !== null) {
    const since = state.openedAt ?? 0;
    const later = state.frames.filter((frame) => frame.at >= since);
    const gaps = [...new Set(later.filter((frame) => frame.step !== null && frame.step.gap !== null).map((frame) => frame.step.gap))];
    const bb = PARAMS.baselineGap ?? null;
    const what = state.divider === null ? "removed" : state.divider.before === state.stepId ? "kept" : "moved";
    const stepShifts = state.shifts.filter((shift) => shift.at >= since && !shift.recentInput && shift.rows.includes(state.stepId));
    const staleFolds = later.filter(staleFold);
    Object.assign(out, { thread: state.thread, stepId: state.stepId, divider: what, dividerNow: state.divider, step: state.step, gapsSinceOpen: gaps, staleFoldFrames: staleFolds.length, stepShifts, recorder: later.slice(0, 80), shifts: state.shifts.filter((shift) => shift.at >= since) });
    expect("BB no longer puts its divider before the step", what !== "kept", "removed or moved", what);
    expect("the step is still in the page", state.step !== null, "the step", null);
    if (state.step !== null) {
      expect("the step header dropped New", !state.step.headerMarked, false, state.step.newText);
      expect("BB's gap was handed over from unread-open", bb !== null, "a gap", bb);
      expect("the step's gap stayed BB's in every painted frame since open", bb !== null && gaps.every((gap) => Math.abs(gap - bb) <= 0.5), bb, gaps);
      expect("the step sits at BB's gap now", bb !== null && state.step.gap !== null && Math.abs(state.step.gap - bb) <= 0.5, bb, state.step.gap);
    }
    expect("no painted frame showed a folded divider before a message", staleFolds.length === 0, 0, staleFolds.slice(0, 5));
  }
  await page.evaluate(() => {
    if (window.__gnxMotion) window.__gnxMotion.stopped = true;
    if (window.__gnxMotion?.raf) cancelAnimationFrame(window.__gnxMotion.raf);
  });
}

JSON.stringify({ ...out, pass: failures.length === 0, failures }, null, 1);
