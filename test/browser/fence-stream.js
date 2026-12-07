// Live check of a fence while a reply streams: a growing fence keeps nothing
// while it streams and settles its record once, after the stream closes. For
// the live runner on a disposable BB instance (the runner passes `browser`,
// BASE and PARAMS). The reply comes from a scripted agent that streams one of
// the replies in fence-stream.json in small chunks after a start delay, so
// this probe loads the thread before the first chunk arrives. It only
// watches: it never types, clicks or writes settings.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     step: "growing" | "follow-up",
//     path: "/projects/<p>/threads/<t>",
//     code: "<length>:<hash>",  // the reply's record code, from fence-stream.json
//     marker: "<text>",         // what only the finished card shows, from fence-stream.json
//     previousCode: "<length>:<hash>",  // follow-up: the earlier reply's record code
//     timeoutMs: 90000,  // how long to wait for the stream to close, and then for the record, optional
//     quietMs: 5000,     // how long to watch for more writes after the record, optional
//     minGrowing: 3,     // how many distinct states the fence must show while streaming, optional
//   };
//
// Steps:
// - growing: the thread's only reply streams. The last fence frame on the
//   page (data-gnx-fence-status) is seen streaming, renders and shows at
//   least `minGrowing` distinct states while it does, then closes as a
//   rendered card showing `marker`.
// - follow-up: the same thread after the runner sent it a second prompt, so
//   a second reply streams the other program under a new message id, below
//   the first reply's settled card. The same checks, and the first reply's
//   record (`previousCode`) is there at load. (A regenerated reply, the same
//   turn rerun, cannot be scripted: BB edits messages only on providers that
//   rewind a session, and its ACP provider forks only at the tip.)
//
// Both steps: a script installed before the page's scripts records every
// localStorage write under the fence prefix, and what was there at load.
// - No fence record is written while the fence streams, and no new record
//   before the stream closes.
// - After the close, exactly one new record is written, once, with no write
//   to it again or removal in the quiet window: the program's code and the
//   closed card's width and height.
// - Every record there at load keeps its code, heights and state (a remount
//   may rewrite one with a new last use), and none is removed.
//
// Every step fails on a page error.
//
// Returns { probe, step, path, pass, failures: [{ check, expected, actual }], stream, record, writes, ... }.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.path !== "string") throw new Error("Prefix the script with const PARAMS = { step, path, code, marker };");
const STEPS = ["growing", "follow-up"];
if (!STEPS.includes(PARAMS.step)) throw new Error(`PARAMS.step is one of ${STEPS.join(", ")}`);
if (typeof PARAMS.code !== "string" || !/^\d+:[a-z0-9]+$/.test(PARAMS.code)) throw new Error("PARAMS.code is the reply's record code, <length>:<hash>");
if (typeof PARAMS.marker !== "string" || PARAMS.marker === "") throw new Error("PARAMS.marker is text only the finished card shows");
if (PARAMS.step === "follow-up" && (typeof PARAMS.previousCode !== "string" || PARAMS.previousCode === "")) throw new Error("PARAMS.previousCode is the earlier reply's record code");
const STEP = PARAMS.step;
const PATH = PARAMS.path;
const TIMEOUT_MS = PARAMS.timeoutMs ?? 90000;
const QUIET_MS = PARAMS.quietMs ?? 5000;
const MIN_GROWING = PARAMS.minGrowing ?? 3;
const PREFIX = "gnx.fence.v1:";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");
const failures = [];
const expect = (check, ok, expected, actual) => {
  if (!ok) failures.push({ check, expected, actual });
  return ok;
};

/**
 * Installed before the page's scripts. In window.__gnxStream: `start`, the
 * fence records there at load; `writes`, every set or removal of one since,
 * with performance.now(); `samples`, the last fence frame on the page on
 * every animation frame, one entry per change.
 */
const watcher = (prefix) => {
  const parse = (value) => {
    try {
      const record = JSON.parse(value);
      return { code: record.code, heights: record.heights, state: record.state };
    } catch {
      return { corrupt: true };
    }
  };
  const start = {};
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key !== null && key.startsWith(prefix)) start[key.slice(prefix.length)] = parse(localStorage.getItem(key));
    }
  } catch {
    // Storage refused: nothing there at load.
  }
  const writes = [];
  const samples = [];
  window.__gnxStream = { start, writes, samples };
  for (const name of ["setItem", "removeItem"]) {
    const original = Storage.prototype[name];
    Storage.prototype[name] = function (key, ...rest) {
      if (String(key).startsWith(prefix)) {
        const write = { at: Math.round(performance.now()), op: name === "setItem" ? "set" : "remove", key: String(key).slice(prefix.length) };
        writes.push(name === "setItem" ? { ...write, ...parse(rest[0]) } : write);
      }
      return original.call(this, key, ...rest);
    };
  }
  const read = () => {
    const frames = document.querySelectorAll("[data-gnx-fence-frame]");
    const frame = frames[frames.length - 1];
    if (frame === undefined) return null;
    const box = frame.getBoundingClientRect();
    const state = frame.querySelector('[data-gnx-fence-state="rendered"]')
      ? "rendered"
      : frame.querySelector('[data-gnx-fence-state="source"]')
        ? "source"
        : frame.querySelector("[data-gnx-fence-placeholder]")
          ? "placeholder"
          : frame.querySelector("[data-gnx-fence-reserved]")
            ? "reserved"
            : "plain";
    return {
      frames: frames.length,
      status: frame.getAttribute("data-gnx-fence-status"),
      state,
      text: (frame.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 400),
      width: Math.round(box.width),
      height: Math.round(box.height),
    };
  };
  let last = "";
  const tick = () => {
    if (window.__gnxStream?.samples !== samples) return; // a later watcher took over
    const now = document.documentElement ? read() : null;
    if (now !== null) {
      const key = JSON.stringify(now);
      if (key !== last) {
        samples.push({ at: Math.round(performance.now()), ...now });
        last = key;
      }
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};

/** In the page: the fence records there now, parsed as at load. */
const readNow = (prefix) => {
  const now = {};
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key === null || !key.startsWith(prefix)) continue;
    try {
      const record = JSON.parse(localStorage.getItem(key));
      now[key.slice(prefix.length)] = { code: record.code, heights: record.heights, state: record.state };
    } catch {
      now[key.slice(prefix.length)] = { corrupt: true };
    }
  }
  return now;
};

/** Runs `fn(...args)` in every document from the next navigation on; returns the removal. */
const beforeLoad = async (fn, ...args) => {
  const { identifier } = await page.evaluateOnNewDocument(`(${fn})(${args.map((arg) => JSON.stringify(arg)).join(", ")})`);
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

/** The watched stream: the first streaming sample, the close after it, and the samples between. */
const phases = (samples) => {
  const first = samples.findIndex((sample) => sample.status === "streaming");
  const closed = first < 0 ? -1 : samples.findIndex((sample, i) => i > first && sample.status !== "streaming");
  return { first, closed };
};
const watched = () => page.evaluate(() => window.__gnxStream ?? { start: {}, writes: [], samples: [] });
const same = (a, b) => a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b);

const result = { probe: "fence-stream", step: STEP, path: PATH };
const errors = [];
const onError = (error) => errors.push(String(error?.message ?? error));
const removals = [];
page.on("pageerror", onError);
try {
  removals.push(await beforeLoad(watcher, PREFIX));
  await page.goto(`${new URL(BASE).origin}${PATH}`, { waitUntil: "domcontentloaded" });
  const closing = await until(watched, (value) => phases(value.samples).closed >= 0);
  const closeIndex = phases(closing.samples).closed;
  const closedAt = closeIndex >= 0 ? closing.samples[closeIndex].at : Infinity;
  const isNew = (write) => !(write.key in closing.start);
  if (closeIndex >= 0) await until(watched, (value) => value.writes.some((write) => write.at >= closedAt && isNew(write)));
  await sleep(QUIET_MS);
  const { start, writes, samples } = await watched();
  const now = await page.evaluate(readNow, PREFIX);
  const { first, closed } = phases(samples);
  const startedAt = first >= 0 ? samples[first].at : Infinity;
  const endedAt = closed >= 0 ? samples[closed].at : Infinity;
  const streaming = first < 0 ? [] : samples.slice(first, closed < 0 ? undefined : closed).filter((sample) => sample.status === "streaming");
  const growing = new Set(streaming.map((sample) => JSON.stringify([sample.state, sample.text, sample.height]))).size;
  const final = samples[samples.length - 1] ?? null;
  result.stream = { samples: samples.length, streaming: streaming.length, growing, startedAtMs: first >= 0 ? startedAt : null, closedAfterMs: closed >= 0 ? endedAt - startedAt : null, final };
  result.start = start;
  result.writes = writes;
  result.samples = samples.slice(0, 400);

  if (STEP === "follow-up") {
    const previous = Object.entries(start).find(([, record]) => record.code === PARAMS.previousCode);
    result.previous = previous === undefined ? null : { key: previous[0], code: previous[1].code };
    expect("the earlier reply's record is there at load", previous !== undefined, PARAMS.previousCode, Object.values(start).map((record) => record.code));
  }
  expect("the fence streams while the page watches", first >= 0, "a streaming sample", samples.slice(0, 5));
  expect(`the fence grows through at least ${MIN_GROWING} states while streaming`, growing >= MIN_GROWING, MIN_GROWING, growing);
  expect("the card renders while streaming", streaming.some((sample) => sample.state === "rendered"), "rendered", [...new Set(streaming.map((sample) => sample.state))]);
  expect("the stream closes", closed >= 0, "a closed sample", final);
  const during = writes.filter((write) => write.at >= startedAt && write.at < endedAt);
  expect("nothing is written to a fence record while it streams", during.length === 0, [], during);
  const early = writes.filter((write) => write.at < endedAt && isNew(write));
  expect("nothing is written to a new fence record before the stream closes", early.length === 0, [], early);
  const after = writes.filter((write) => write.at >= endedAt && isNew(write));
  const once = after.length === 1 && after[0].op === "set";
  expect("the closed fence's record is written once", once, 1, after);
  const record = after.find((write) => write.op === "set") ?? null;
  result.record = record === null ? null : { key: record.key, code: record.code, heights: record.heights };
  expect("the closed card is rendered and shows its last line", final !== null && final.status === "closed" && final.state === "rendered" && final.text.includes(PARAMS.marker), { status: "closed", state: "rendered", marker: PARAMS.marker }, final);
  if (record !== null) {
    expect("the record's code is the program's", record.code === PARAMS.code, PARAMS.code, record.code);
    const heights = Array.isArray(record.heights) ? record.heights : [];
    expect("the record holds the closed card's height at its width", final !== null && heights.some(([w, h]) => w === final.width && h === final.height), final === null ? null : [final.width, final.height], heights);
    expect("the record is still there after the quiet window", same(now[record.key], { code: record.code, heights: record.heights, state: record.state }), record.code, now[record.key] ?? null);
  }
  const changed = Object.entries(start).filter(([key, record]) => !same(now[key], record)).map(([key, record]) => ({ key, atLoad: record, now: now[key] ?? null }));
  expect("every record there at load keeps its code, heights and state", changed.length === 0, [], changed);
} catch (error) {
  if (failures.length === 0) failures.push({ check: "the step ran", expected: "no error", actual: String(error?.message ?? error) });
} finally {
  page.off("pageerror", onError);
  for (const remove of removals) await remove();
}
expect("no page error", errors.length === 0, [], errors);

JSON.stringify({ ...result, pass: failures.length === 0, failures }, null, 1);
