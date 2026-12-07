// Live check of what BB reports about a theme plugin while the live runner
// reloads, reinstalls or updates it (the theme sync checks V1 and V2), on a
// disposable BB with GenUI Next and the dawn fixture theme installed. The
// runner acts; this probe samples, one phase per call, on one page. It judges
// nothing about BB: the runner does, from what `sample` returns.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = { phase, ... };   // per phase, below
//
// Phases:
//   applied {identity, timeoutMs = 60000}
//       Polls GenUI Next's theme.status every 250 ms until it is applied for
//       `identity` (<pluginId>:<BB's theme id>). { pass, status }
//   sample {durationMs, intervalMs = 1000, settleMs = 15000, themeId, pluginId, token}
//       1. Opens a CDP session on the page, enables Network and loads GenUI
//          Next's settings page, so BB's realtime socket (/ws) is created
//          while Network is on (CDP reports frames only for sockets created
//          after that). Each socket created is recorded {t, requestId, url},
//          and whether BB's page sent a subscription to system changes.
//       2. The positive control: once BB names `themeId` as the active theme,
//          it re-puts the appearance BB already holds (PUT
//          /api/v1/settings/appearance with that theme and its favicon
//          colour), which BB answers with a system "config-changed". The
//          control's frame is marked. { sentAt, frameAt } (frameAt null if
//          none arrived within 5 s).
//       3. From the call's start (after 2), a tick every intervalMs on a fixed
//          grid. Each tick reads, in an order that alternates (even ticks the
//          plugin list first, odd ticks the theme first), then the status:
//            list   GET /api/v1/plugins: pluginId's whole row, or null;
//            theme  GET /api/v1/settings/themes: active.themeId, and whether
//                   its plugin themes list themeId;
//            status GenUI Next's theme.status: phase and memory's
//                   observedThemeId, hold and lastRun.
//          Each read has a 2 s limit and records its own start and end; a
//          failed one records { error }. A tick due while the previous tick's
//          reads are out is skipped: { skipped: "reads out", i, due, fired }.
//          Every tick records when it was due and when its timer fired.
//          When the grid starts, the page holds window.__gnxSampleReady =
//          {token, at}, which `ready` waits for.
//       4. Every system "changed" frame received on BB's socket: {t, changes}.
//       It returns at durationMs, or once the runner's `mark` has been seen
//       and settleMs has passed with every tick reading pluginId running and
//       themeId active.
//       { pass, ticks, skipped, frames, sockets, subscribedSystem, control, start, end }
//   ready {token, timeoutMs = 60000}
//       Waits until the sample started with `token` has started its tick
//       grid, so the runner's baseline counts from there. { pass, at }
//   mark
//       Tells a running sample the runner's action has finished
//       (window.__gnxActionDone). { pass, at }
//
// Writes only the control's PUT, which stores what BB already holds.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.phase !== "string") throw new Error("Prefix the script with const PARAMS = { phase, ... };");
const PHASE = PARAMS.phase;
const READ_MS = 2000;
const CONTROL_MS = 5000;
const SOCKET_MS = 15000;
const NAMED_MS = 30000;
const VIEW_PATH = "/settings/plugins/genui-next";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => Date.now();
const page = await browser.getPage("main");
const failures = [];
const out = {};

/** A realtime frame's payload as a system change ({ changes }), or null for anything else. */
function systemFrame(payload) {
  let message;
  try {
    message = JSON.parse(payload);
  } catch {
    return null;
  }
  if (message === null || typeof message !== "object" || message.type !== "changed" || message.entity !== "system" || !Array.isArray(message.changes)) return null;
  return { changes: message.changes.filter((change) => typeof change === "string") };
}

/** Whether a frame the page sent subscribes to system changes. */
function subscribesSystem(payload) {
  let message;
  try {
    message = JSON.parse(payload);
  } catch {
    return false;
  }
  if (message === null || typeof message !== "object" || message.type !== "subscribe") return false;
  const targets = Array.isArray(message.targets) ? message.targets : message.target ? [message.target] : [];
  return targets.some((target) => target?.kind === "system");
}

/**
 * One read, in the page, same-origin: { start, end, ...what } or { start, end, error }. The page's
 * fetch is aborted at READ_MS; a page that does not answer at all is cut off here a little later.
 */
async function read(kind, ids) {
  const start = now();
  const inPage = page.evaluate(
    async ([kind, ids, limit]) => {
      const start = Date.now();
      try {
        const signal = AbortSignal.timeout(limit);
        const json = async (response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.json();
        };
        if (kind === "list") {
          const body = await json(await fetch("/api/v1/plugins", { signal }));
          return { start, end: Date.now(), row: body.plugins.find((plugin) => plugin.id === ids.pluginId) ?? null };
        }
        if (kind === "theme") {
          const body = await json(await fetch("/api/v1/settings/themes", { signal }));
          return { start, end: Date.now(), activeThemeId: body.active?.themeId ?? null, faviconColor: body.active?.faviconColor ?? null, listed: (body.plugins ?? []).some((theme) => theme.id === ids.themeId) };
        }
        const body = await json(await fetch("/api/v1/plugins/genui-next/rpc/theme.status", { method: "POST", headers: { "content-type": "application/json" }, body: "null", signal }));
        if (!body.ok) throw new Error(`theme.status: ${JSON.stringify(body.error)}`);
        const s = body.result;
        return { start, end: Date.now(), phase: s.phase, identity: s.identity, observedThemeId: s.memory?.observedThemeId ?? null, hold: s.memory?.hold ?? null, lastRun: s.memory?.lastRun ?? null };
      } catch (error) {
        return { start, end: Date.now(), error: String(error?.message ?? error) };
      }
    },
    [kind, ids, READ_MS],
  );
  const cut = sleep(READ_MS + 500).then(() => ({ start, end: now(), error: "the page did not answer" }));
  return Promise.race([inPage.catch((error) => ({ start, end: now(), error: String(error?.message ?? error) })), cut]);
}

if (PHASE === "applied") {
  if ((await page.evaluate(() => location.origin).catch(() => null)) !== new URL(BASE).origin) await page.goto(new URL(VIEW_PATH, BASE).href);
  const deadline = now() + (PARAMS.timeoutMs ?? 60000);
  let status = null;
  while (now() < deadline) {
    status = await read("status", {});
    if (status.error === undefined && status.phase === "applied" && status.identity === PARAMS.identity) break;
    await sleep(250);
  }
  out.status = status;
  if (!(status?.phase === "applied" && status?.identity === PARAMS.identity)) failures.push({ check: `GenUI Next applies ${PARAMS.identity}`, expected: "applied", actual: status });
} else if (PHASE === "ready") {
  // The sample's own page load replaces the document, so an earlier sample's marker is never read as this one's.
  const deadline = now() + (PARAMS.timeoutMs ?? 60000);
  let ready = null;
  while (now() < deadline) {
    ready = await page.evaluate(() => window.__gnxSampleReady ?? null).catch(() => null);
    if (ready?.token === PARAMS.token) break;
    await sleep(100);
  }
  out.at = ready?.token === PARAMS.token ? ready.at : null;
  if (out.at === null) failures.push({ check: "the sample started its tick grid", expected: PARAMS.token, actual: ready });
} else if (PHASE === "mark") {
  out.at = await page.evaluate(() => {
    window.__gnxActionDone = Date.now();
    return window.__gnxActionDone;
  });
} else if (PHASE === "sample") {
  const { durationMs, themeId, pluginId } = PARAMS;
  const intervalMs = PARAMS.intervalMs ?? 1000;
  const settleMs = PARAMS.settleMs ?? 15000;
  const ids = { themeId, pluginId };
  const sockets = [];
  const bbSockets = new Set();
  const frames = [];
  let subscribedSystem = null;
  const cdp = await page.createCDPSession();
  cdp.on("Network.webSocketCreated", (event) => {
    sockets.push({ t: now(), requestId: event.requestId, url: event.url });
    try {
      if (new URL(event.url).pathname === "/ws" && new URL(event.url).origin.replace(/^ws/, "http") === new URL(BASE).origin) bbSockets.add(event.requestId);
    } catch {
      // not a URL: not BB's
    }
  });
  cdp.on("Network.webSocketFrameReceived", (event) => {
    if (!bbSockets.has(event.requestId)) return;
    const frame = systemFrame(event.response?.payloadData ?? "");
    if (frame !== null) frames.push({ t: now(), changes: frame.changes });
  });
  cdp.on("Network.webSocketFrameSent", (event) => {
    if (subscribedSystem === null && bbSockets.has(event.requestId) && subscribesSystem(event.response?.payloadData ?? "")) subscribedSystem = now();
  });
  await cdp.send("Network.enable");
  try {
    await page.goto(new URL(VIEW_PATH, BASE).href);
    for (const until = now() + SOCKET_MS; bbSockets.size === 0 && now() < until; ) await sleep(100);
    if (bbSockets.size === 0) failures.push({ check: "BB's realtime socket is created after Network is enabled", expected: "/ws", actual: sockets.map((s) => s.url) });

    // The positive control (I2): BB's own config-changed, for a selection it already holds.
    const control = { sentAt: null, frameAt: null, status: null };
    let named = null;
    for (const until = now() + NAMED_MS; now() < until; ) {
      const theme = await read("theme", ids);
      if (theme.error === undefined && theme.activeThemeId === themeId) {
        named = theme;
        break;
      }
      await sleep(250);
    }
    if (bbSockets.size > 0 && named !== null) {
      const at = frames.length;
      control.sentAt = now();
      control.status = await page.evaluate(
        async ([themeId, faviconColor]) => (await fetch("/api/v1/settings/appearance", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ themeId, faviconColor }) })).status,
        [themeId, named.faviconColor],
      );
      // Checked once more after the deadline, so a frame that came during the last sleep counts.
      const deadline = control.sentAt + CONTROL_MS;
      for (;;) {
        const seen = frames.slice(at).find((frame) => frame.changes.includes("config-changed") && frame.t <= deadline);
        if (seen !== undefined) {
          seen.control = true;
          control.frameAt = seen.t;
          break;
        }
        if (now() > deadline) break;
        await sleep(20);
      }
    } else if (named === null) {
      failures.push({ check: `BB names ${themeId} before sampling`, expected: themeId, actual: null });
    }
    out.control = control;

    // The ticks, on a fixed grid from the call's start.
    const ticks = [];
    const skipped = [];
    const start = now();
    await page.evaluate(([token, at]) => {
      window.__gnxSampleReady = { token, at };
    }, [PARAMS.token ?? null, start]);
    let readsOut = false;
    let actionDone = null;
    let stableSince = null;
    let stop = false;
    const tick = async (i, due, fired) => {
      const first = i % 2 === 0 ? "list" : "theme";
      const second = first === "list" ? "theme" : "list";
      const got = { i, due, fired, order: first === "list" ? "list-first" : "theme-first" };
      got[first] = await read(first, ids);
      got[second] = await read(second, ids);
      got.status = await read("status", ids);
      delete got.theme.faviconColor;
      ticks.push(got);
      if (actionDone === null) actionDone = await page.evaluate(() => window.__gnxActionDone ?? null).catch(() => null);
      const stable = got.list.row?.status === "running" && got.theme.activeThemeId === themeId;
      stableSince = stable ? (stableSince ?? got.list.start) : null;
      // The settle counts only from the action's end: a supplier stable all along still waits settleMs after it.
      if (actionDone !== null && stableSince !== null && now() - Math.max(stableSince, actionDone) >= settleMs) stop = true;
    };
    await new Promise((resolve) => {
      const schedule = (i) => {
        const due = start + i * intervalMs;
        setTimeout(() => fire(i, due), Math.max(0, due - now()));
      };
      const fire = (i, due) => {
        const fired = now();
        if (stop || fired - start >= durationMs) {
          const finish = () => (readsOut ? setTimeout(finish, 20) : resolve());
          finish();
          return;
        }
        if (readsOut) {
          skipped.push({ skipped: "reads out", i, due, fired });
        } else {
          readsOut = true;
          tick(i, due, fired).finally(() => {
            readsOut = false;
          });
        }
        schedule(i + 1);
      };
      schedule(0);
    });
    Object.assign(out, { ticks, skipped, frames, sockets, subscribedSystem, start, end: now(), actionDone });
  } finally {
    await cdp.detach().catch(() => {});
  }
} else {
  throw new Error(`unknown phase ${PHASE}`);
}

JSON.stringify({ probe: "theme-sync", phase: PHASE, pass: failures.length === 0, failures, ...out });
