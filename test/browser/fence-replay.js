// Live check of a fence's replay: its settled height, the height held on a
// reload, the end of that hold, refused storage and a remount after
// scrolling. For the live runner on a disposable BB instance (the runner
// passes `browser`, BASE and PARAMS). Run the steps in this order, on one
// page: settle, reload, delayed, refused (on the end thread), then scroll (on
// the top thread).
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     step: "settle" | "reload" | "delayed" | "refused" | "scroll",
//     path: "/projects/<p>/threads/<t>",
//     bundleHash: "<16 hex>",  // the installed bundle's hash, from bb plugin install
//     timeoutMs: 25000,  // how long to wait for a fence or a record, optional
//     quietMs: 3000,     // how long to watch requests after the card shows, optional
//     holdMs: 4000,      // delayed: how long after the fence mounts the active-set read is held, optional
//     reserveMs: 3000,   // delayed: when the hold must end (the fence's limit), optional
//   };
//
// Threads. The end thread's last reply holds a closed card fence, then a
// fence the reply ends inside (unclosed); both are on screen when it opens.
// The top thread's first reply holds one card fence, followed by enough
// messages that scrolling to the end takes the fence out of BB's window.
//
// Steps:
// - settle: both fences render, the unclosed one keeps its note, and each
//   has a stored record holding its frame's width and height.
// - reload: the same page loads again. From the frame's first animation
//   frame until the card shows, the card's frame is held (reserved, busy) at
//   exactly its settled height. After the card shows, no request goes to the
//   plugin's RPC, the plugin's own assets or another origin. BB's requests
//   and other plugins' assets are counted, not failed: BB is still loading
//   the page.
// - delayed: a page script installed before load holds the plugin's
//   genui.activeSet read until `holdMs` after the first fence frame mounts.
//   The frame is reserved and busy, then at `reserveMs` shows the source with
//   the visible loading note and no aria-busy, then the card once the read
//   returns.
// - refused: a page script installed before load makes localStorage refuse
//   every fence record (get, set and remove throw). Both fences still render,
//   nothing stays busy and the page reports no error.
// - scroll: the card is scrolled out of BB's window (its frame unmounts) and
//   back. It comes back as a new node, rendered at once at the same height,
//   with no request to the plugin's RPC, its own assets or another origin
//   meanwhile (BB's requests and other plugins' assets are counted).
//
// The plugin's own assets. BB fetches every chunk a bundle's manifest lists.
// The plugin's one chunk is lang-core's ci-info orphan, built empty (the
// build scan holds it so); fetching it is allowed at any time, and every
// fetch of it during a step must return an empty body. Any other fetch of the
// plugin's assets after the card fails.
//
// Every step fails on a page error. Settings are never written.
//
// Returns { probe, step, path, pass, failures: [{ check, expected, actual }], ... }.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.path !== "string") throw new Error("Prefix the script with const PARAMS = { step, path, bundleHash };");
if (typeof PARAMS.bundleHash !== "string" || !/^[a-f0-9]{16}$/.test(PARAMS.bundleHash)) throw new Error("PARAMS.bundleHash is the installed bundle's 16-hex hash");
const STEPS = ["settle", "reload", "delayed", "refused", "scroll"];
if (!STEPS.includes(PARAMS.step)) throw new Error(`PARAMS.step is one of ${STEPS.join(", ")}`);
const STEP = PARAMS.step;
const PATH = PARAMS.path;
const TIMEOUT_MS = PARAMS.timeoutMs ?? 25000;
const QUIET_MS = PARAMS.quietMs ?? 3000;
const HOLD_MS = PARAMS.holdMs ?? 4000;
const RESERVE_MS = PARAMS.reserveMs ?? 3000;
const PREFIX = "gnx.fence.v1:";
const LOADING = "Components are loading.";
const ENDED = "The reply ended before this block closed.";
const PLUGIN_HTTP = "/api/v1/plugins/genui-next/";
const OWN_ASSETS = `/plugin-app-assets/${PARAMS.bundleHash}/`;
// The plugin's one empty leftover chunk: BB 0.51 names it ci-info-<id>.js, BB 0.52 chunk-<id>.js.
const ORPHAN = /^chunks\/(?:ci-info|chunk)-[A-Z0-9]{8}\.js$/;
/** Kinds a step fails on after the card shows or while scrolling. */
const FORBIDDEN = ["plugin", "own", "other", "daemon", "data", "blob"];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");
const failures = [];
const expect = (check, ok, expected, actual) => {
  if (!ok) failures.push({ check, expected, actual });
  return ok;
};

const origin = new URL(BASE).origin;
/** plugin (its RPC), assets (any plugin's bundle files), server (the rest of the instance), daemon-status, daemon, data, blob or other. */
const kindOf = (url) => {
  if (url.startsWith("data:")) return "data";
  if (url.startsWith("blob:")) return "blob";
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return "other";
  }
  if (parsed.origin === origin) {
    if (parsed.pathname.startsWith(PLUGIN_HTTP)) return "plugin";
    if (parsed.pathname.includes(OWN_ASSETS)) return ORPHAN.test(parsed.pathname.slice(parsed.pathname.indexOf(OWN_ASSETS) + OWN_ASSETS.length)) ? "orphan" : "own";
    return /plugin-app-assets\//.test(parsed.pathname) ? "assets" : "server";
  }
  if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") return parsed.pathname === "/status" ? "daemon-status" : "daemon";
  return "other";
};
const requests = [];
const errors = [];
const onRequest = (request) => requests.push({ at: Date.now(), url: request.url(), kind: kindOf(request.url()) });
const onError = (error) => errors.push(String(error?.message ?? error));
/** Every fetch of the empty orphan chunk, with its body's size (null when it could not be read). */
const orphans = [];
const onResponse = (response) => {
  if (kindOf(response.url()) !== "orphan") return;
  orphans.push(
    response.buffer().then(
      (body) => ({ url: response.url(), bytes: body.length }),
      () => ({ url: response.url(), bytes: null }),
    ),
  );
};

/** In the page: what each fence frame shows, in document order. Self-contained. */
const readFrames = () =>
  [...document.querySelectorAll("[data-gnx-fence-frame]")].map((frame) => {
    const box = frame.getBoundingClientRect();
    const state = frame.querySelector("[data-gnx-fence-reserved]")
      ? "reserved"
      : frame.querySelector('[data-gnx-fence-state="rendered"]')
        ? "rendered"
        : frame.querySelector('[data-gnx-fence-state="source"]')
          ? "source"
          : frame.querySelector("[data-gnx-fence-placeholder]")
            ? "placeholder"
            : "plain";
    return {
      state,
      width: Math.round(box.width),
      height: Math.round(box.height),
      busy: frame.getAttribute("aria-busy") === "true",
      hidden: frame.querySelector(".sr-only")?.textContent ?? null,
      notes: [...frame.querySelectorAll("[data-gnx-fence-notes] li")].map((note) => note.textContent),
      ended: (frame.textContent ?? "").includes("The reply ended before this block closed."),
    };
  });

/** In the page: our records, parsed. Self-contained. */
const readRecords = (prefix) =>
  Object.keys(localStorage)
    .filter((key) => key.startsWith(prefix))
    .map((key) => {
      try {
        const record = JSON.parse(localStorage.getItem(key));
        return { key: key.slice(prefix.length), code: record.code, heights: record.heights };
      } catch {
        return { key: key.slice(prefix.length), corrupt: true };
      }
    });

/**
 * Installed before the page's scripts: samples the first fence frame on every
 * animation frame into window.__gnxSamples, one entry per change, with
 * performance.now() (ms since navigation), and notes when a frame first
 * enters the DOM in window.__gnxMountedAt. `read` is readFrames.
 */
const sampler = (read) => {
  const samples = [];
  window.__gnxSamples = samples;
  window.__gnxMountedAt = undefined;
  // The mount itself, as React commits it, not the next animation frame (which a busy page delays).
  const mounts = new MutationObserver(() => {
    if (window.__gnxSamples !== samples) mounts.disconnect();
    else if (window.__gnxMountedAt === undefined && document.querySelector("[data-gnx-fence-frame]") !== null) {
      window.__gnxMountedAt = performance.now();
      mounts.disconnect();
    }
  });
  mounts.observe(document, { childList: true, subtree: true });
  let last = "";
  let frames = 0;
  const tick = () => {
    if (window.__gnxSamples !== samples) return; // a later sampler took over
    frames += 1;
    const first = document.documentElement ? read()[0] : undefined;
    if (first !== undefined) {
      const key = JSON.stringify(first);
      if (key !== last) {
        samples.push({ at: Math.round(performance.now()), frame: frames, ...first });
        last = key;
      }
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};

/**
 * Run in the page before scrolling back: samples the first fence frame on
 * each of the 30 animation frames after it mounts again, noting whether it is
 * the node marked as window.__gnxFrame. `read` is readFrames.
 */
const remountSampler = (read) => {
  const samples = [];
  window.__gnxSamples = samples;
  const tick = () => {
    const frame = document.querySelector("[data-gnx-fence-frame]");
    if (frame !== null) samples.push({ ...read()[0], same: frame === window.__gnxFrame });
    if (samples.length < 30) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};

/**
 * Installed after the sampler, before the page's scripts: holds every
 * genui.activeSet read until `holdMs` after the first fence frame mounted
 * (window.__gnxMountedAt), or 30 s after navigation if none does.
 */
const holder = (holdMs) => {
  window.__gnxHeld = 0;
  const original = window.fetch;
  const released = () =>
    new Promise((resolve) => {
      const check = () => {
        const mounted = window.__gnxMountedAt;
        if ((mounted !== undefined && performance.now() >= mounted + holdMs) || performance.now() > 30000) resolve();
        else setTimeout(check, 20);
      };
      check();
    });
  window.fetch = function fetch(input, init) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url ?? "";
    if (!url.includes("/rpc/genui.activeSet")) return original.call(this, input, init);
    window.__gnxHeld += 1;
    return released().then(() => original.call(this, input, init));
  };
};

/** Installed before the page's scripts: localStorage refuses every key under `prefix`. */
const refuser = (prefix) => {
  window.__gnxRefused = 0;
  for (const name of ["getItem", "setItem", "removeItem"]) {
    const original = Storage.prototype[name];
    Storage.prototype[name] = function (key, ...rest) {
      if (String(key).startsWith(prefix)) {
        window.__gnxRefused += 1;
        throw new DOMException("The operation is insecure.", "SecurityError");
      }
      return original.call(this, key, ...rest);
    };
  }
};

/** Runs `fn(...args)` in every document from the next navigation on; returns the removal. */
const beforeLoad = async (fn, ...args) => {
  const { identifier } = await page.evaluateOnNewDocument(`(${fn})(${args.map((arg) => (typeof arg === "function" ? String(arg) : JSON.stringify(arg))).join(", ")})`);
  return () => page.removeScriptToEvaluateOnNewDocument(identifier);
};

/** Polls `read` until `done(value)` or the timeout; returns the last value. */
const until = async (read, done, timeoutMs = TIMEOUT_MS) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await sleep(250);
  }
};
const frames = () => page.evaluate(readFrames);
const records = () => page.evaluate(readRecords, PREFIX);
const holds = (all, frame) => all.some((record) => !record.corrupt && record.heights.some(([w, h]) => w === frame.width && h === frame.height));
const cardShown = (seen) => seen.length > 0 && seen[0].state === "rendered";

const result = { probe: "fence-replay", step: STEP, path: PATH };
const removals = [];
page.on("request", onRequest);
page.on("response", onResponse);
page.on("pageerror", onError);
try {
  if (STEP === "settle") {
    await page.goto(`${origin}${PATH}`, { waitUntil: "networkidle2" });
    const seen = await until(frames, (value) => value.length >= 2 && value.every((frame) => frame.state === "rendered"));
    const stored = await until(records, (value) => seen.every((frame) => holds(value, frame)));
    result.frames = seen;
    result.records = stored;
    if (expect("both fences rendered", seen.length === 2 && seen.every((frame) => frame.state === "rendered"), ["rendered", "rendered"], seen.map((frame) => frame.state))) {
      expect("the unclosed fence keeps its note", seen[1].ended, true, seen[1]);
      expect("the closed card has no note", !seen[0].ended, false, seen[0]);
      seen.forEach((frame, i) => expect(`fence ${i + 1}'s height is stored at its width`, holds(stored, frame), [frame.width, frame.height], stored));
    }
  } else if (STEP === "reload" || STEP === "delayed") {
    const settled = (await frames())[0] ?? null;
    result.settled = settled;
    if (!expect("the card is rendered and settled before the reload", settled !== null && settled.state === "rendered" && holds(await records(), settled), "a settled card", settled)) throw new Error("not settled");
    removals.push(await beforeLoad(sampler, readFrames));
    if (STEP === "delayed") removals.push(await beforeLoad(holder, HOLD_MS));
    const navigated = Date.now();
    await page.goto(`${origin}${PATH}`, { waitUntil: "domcontentloaded" });
    const shown = await until(frames, cardShown, TIMEOUT_MS + HOLD_MS);
    const appearedAt = Date.now();
    if (STEP === "reload") await sleep(QUIET_MS);
    // The page samples on its own frames; wait for it to have seen the card too.
    const samples = await until(() => page.evaluate(() => window.__gnxSamples ?? []), (value) => value.some((sample) => sample.state === "rendered"), 5000);
    result.samples = samples;
    result.cardAfterMs = appearedAt - navigated;
    const firstRendered = samples.findIndex((sample) => sample.state === "rendered");
    expect("the card shows", cardShown(shown) && firstRendered >= 0, "rendered", shown[0] ?? null);
    const first = samples[0];
    expect("the frame is reserved from its first sampled frame, busy, with the hidden note", first !== undefined && first.state === "reserved" && first.busy && first.hidden === LOADING, { state: "reserved", busy: true, hidden: LOADING }, first ?? null);
    const free = samples.filter((sample) => sample.state !== "reserved");
    expect("only the reserved frame is busy or carries the hidden note", free.every((sample) => !sample.busy && sample.hidden === null), [], free.filter((sample) => sample.busy || sample.hidden !== null));
    if (STEP === "reload") {
      const held = firstRendered >= 0 ? samples.slice(0, firstRendered + 1) : samples;
      const off = held.filter((sample) => sample.width === settled.width && sample.height !== settled.height);
      expect("the frame's height never differs from the settled height until the card shows", held.length > 0 && off.length === 0, settled.height, off);
      expect("the frame keeps the settled width", held.every((sample) => sample.width === settled.width), settled.width, held.map((sample) => sample.width));
      const after = requests.filter((request) => request.at >= appearedAt);
      const outside = after.filter((request) => FORBIDDEN.includes(request.kind)).map((request) => ({ url: request.url, kind: request.kind, atMs: request.at - appearedAt }));
      expect("no request to the plugin's RPC, its own assets or another origin after the card shows", outside.length === 0, [], outside);
      const pathsOf = (kind) => after.filter((request) => request.kind === kind).map((request) => new URL(request.url).pathname);
      result.requestsAfterCard = { outside, orphan: pathsOf("orphan"), assets: pathsOf("assets"), server: pathsOf("server") };
    } else {
      const heldReads = await page.evaluate(() => window.__gnxHeld ?? 0);
      result.heldReads = heldReads;
      expect("the active-set read was held back", heldReads > 0, ">= 1", heldReads);
      const source = samples.find((sample) => sample.state === "source");
      const mountedAt = await page.evaluate(() => window.__gnxMountedAt ?? null);
      const sinceMount = source === undefined || mountedAt === null ? null : Math.round(source.at - mountedAt);
      result.mountedAtMs = mountedAt === null ? null : Math.round(mountedAt);
      result.sourceAfterMs = sinceMount;
      expect("the source shows with the visible loading note", source !== undefined && source.notes.includes(LOADING) && !source.busy, { notes: [LOADING], busy: false }, source ?? null);
      expect(`the source shows ${RESERVE_MS} ms after the frame mounts`, sinceMount !== null && sinceMount >= RESERVE_MS - 50 && sinceMount <= RESERVE_MS + 750, RESERVE_MS, sinceMount);
      const late = samples[firstRendered];
      expect("the card replaces the source once the read returns", source !== undefined && late !== undefined && late.at > source.at, "rendered after source", late ?? null);
    }
  } else if (STEP === "refused") {
    removals.push(await beforeLoad(refuser, PREFIX));
    await page.goto(`${origin}${PATH}`, { waitUntil: "domcontentloaded" });
    const seen = await until(frames, (value) => value.length >= 2 && value.every((frame) => frame.state === "rendered"));
    await sleep(1500); // a settle and a flush, both refused
    const after = await frames();
    const refused = await page.evaluate(() => window.__gnxRefused ?? 0);
    result.frames = after;
    result.refusedCalls = refused;
    expect("both fences render with storage refused", seen.length === 2 && after.every((frame) => frame.state === "rendered"), ["rendered", "rendered"], after.map((frame) => frame.state));
    expect("nothing stays busy", after.every((frame) => !frame.busy), false, after.map((frame) => frame.busy));
    expect("the fence store asked storage and was refused", refused > 0, ">= 1", refused);
  } else {
    await page.goto(`${origin}${PATH}`, { waitUntil: "networkidle2" });
    const center = await page.evaluate((scroller) => {
      const box = document.querySelector(scroller)?.getBoundingClientRect();
      return box ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : null;
    }, BB.threadScroller.css);
    if (!expect("the thread's scroller is found", center !== null, BB.threadScroller.css, null)) throw new Error("no scroller");
    await page.mouse.move(center.x, center.y);
    const top = () => page.evaluate((scroller) => Math.round(document.querySelector(scroller)?.scrollTop ?? -1), BB.threadScroller.css);
    const wheelUntil = async (deltaY, done) => {
      for (let i = 0; i < 60; i += 1) {
        await page.mouse.wheel({ deltaY });
        await sleep(400);
        const seen = await frames();
        if (done(seen, await top())) return seen;
      }
      return frames();
    };
    const atTop = await wheelUntil(-3000, (seen, y) => y === 0 && cardShown(seen));
    const stored = cardShown(atTop) ? await until(records, (value) => holds(value, atTop[0])) : [];
    result.before = atTop[0] ?? null;
    if (!expect("the card renders and settles at the top", cardShown(atTop) && holds(stored, atTop[0]), "a settled card", atTop[0] ?? null)) throw new Error("not settled");
    const settled = atTop[0];
    await page.evaluate(() => {
      window.__gnxFrame = document.querySelector("[data-gnx-fence-frame]");
    });
    const from = Date.now();
    const away = await wheelUntil(3000, (seen) => seen.length === 0);
    expect("scrolling away unmounts the fence", away.length === 0, 0, away.length);
    await page.evaluate(`(${remountSampler})(${readFrames})`);
    const back = await wheelUntil(-3000, (seen, y) => y === 0 && seen.length > 0);
    const samples = await until(() => page.evaluate(() => window.__gnxSamples ?? []), (value) => value.length >= 30, 5000);
    result.samples = samples;
    result.back = back[0] ?? null;
    const first = samples[0];
    expect("the fence comes back", first !== undefined, "a frame", null);
    if (first !== undefined) {
      expect("it comes back as a new node", samples.every((sample) => !sample.same), false, samples.filter((sample) => sample.same).length);
      expect("it is rendered from its first frame back", samples.every((sample) => sample.state === "rendered"), "rendered", samples.map((sample) => sample.state));
      expect("it keeps its height", samples.every((sample) => sample.width !== settled.width || sample.height === settled.height), settled.height, samples.map((sample) => [sample.width, sample.height]));
    }
    const meanwhile = requests.filter((request) => request.at >= from && FORBIDDEN.includes(request.kind)).map((request) => ({ url: request.url, kind: request.kind }));
    const countOf = (kind) => requests.filter((request) => request.at >= from && request.kind === kind).length;
    result.requestsWhileScrolling = { plugin: meanwhile, orphan: countOf("orphan"), assets: countOf("assets"), server: countOf("server") };
    expect("no request to the plugin's RPC, its own assets or another origin while scrolling", meanwhile.length === 0, [], meanwhile);
  }
} catch (error) {
  if (failures.length === 0) failures.push({ check: "the step ran", expected: "no error", actual: String(error?.message ?? error) });
} finally {
  page.off("request", onRequest);
  page.off("response", onResponse);
  page.off("pageerror", onError);
  for (const remove of removals) await remove();
}
expect("no page error", errors.length === 0, [], errors);
const orphanFetches = await Promise.all(orphans);
result.orphanFetches = orphanFetches;
expect("every fetch of the plugin's orphan chunk is empty", orphanFetches.every((fetch) => fetch.bytes === 0), 0, orphanFetches.filter((fetch) => fetch.bytes !== 0));

JSON.stringify({ ...result, pass: failures.length === 0, failures }, null, 1);
