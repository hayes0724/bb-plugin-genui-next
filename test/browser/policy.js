// Live check of the play policy in real Chromium.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     path: "/",            // any route with a background, optional
//     settleMs: 1000,       // how fast a pause or resume must happen, optional
//     timeoutMs: 20000,     // wait for the video, optional
//   };
//
// Real in this run: prefers-reduced-motion (Chromium's own media feature).
// Window focus is real when Chromium's focus emulation can blur the page, and
// simulated otherwise (`focusSignal` in the result says which). Simulated: the
// hidden state: headless Chrome cannot hide or minimize its page, so the script
// overrides document.visibilityState and fires `visibilitychange`. That proves
// the wiring on a real <video>, not that an OS hides the window. Check that last part by
// hand in the desktop app (switch to another app, hide the window, and watch
// the video stop).
//
// It writes `pauseOnBlur` for one case and puts back the value it found, and
// undoes every emulation, in `finally`. Returns
// { probe, pass, failures: [{ check, expected, actual }], ... }.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
const P = typeof PARAMS === "object" && PARAMS !== null ? PARAMS : {};
const PATH = P.path ?? "/";
const SETTLE_MS = P.settleMs ?? 1000;
const TIMEOUT_MS = P.timeoutMs ?? 20000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");
const failures = [];
const expect = (check, ok, expected, actual) => {
  if (!ok) failures.push({ check, expected, actual });
  return ok;
};

const rpc = (method, input) =>
  page.evaluate(
    async ([method, input]) => {
      const response = await fetch(`/api/v1/plugins/genui-next/rpc/background.${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      const body = await response.json();
      if (!body.ok) throw new Error(`background.${method}: ${JSON.stringify(body.error)}`);
      return body.result;
    },
    [method, input],
  );
const state = () =>
  page.evaluate(() => {
    const video = document.querySelector(".gnx-bg-layer video");
    return video === null
      ? null
      : {
          paused: video.paused,
          time: Math.round(video.currentTime * 100) / 100,
          focus: document.hasFocus(),
          visibility: document.visibilityState,
        };
  });
/** Samples every 100 ms until the video's paused state is `wantPaused`. */
const settleOn = async (check, wantPaused) => {
  const started = Date.now();
  for (;;) {
    const now = await state();
    const tookMs = Date.now() - started;
    if (now !== null && now.paused === wantPaused) {
      expect(check, tookMs <= SETTLE_MS, `within ${SETTLE_MS} ms`, `${tookMs} ms`);
      return { ...now, tookMs };
    }
    if (tookMs > SETTLE_MS + 500) {
      expect(check, false, wantPaused ? "paused" : "playing", now);
      return { ...now, tookMs };
    }
    await sleep(100);
  }
};
const advances = async () => {
  const before = (await state())?.time;
  await sleep(700);
  return (await state())?.time !== before;
};
const setVisibility = (value) =>
  page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, value);

// Turning focus emulation off blurs the page only when the browser has not
// really focused it; a lone headless page often has. Then blur is simulated
// like the hidden state: document.hasFocus() answers false and `blur` fires.
let focusSignal = "real";
const blur = async () => {
  await page.emulateFocusedPage(false);
  await sleep(100);
  if (await page.evaluate(() => document.hasFocus())) {
    focusSignal = "simulated";
    await page.evaluate(() => {
      document.hasFocus = () => false;
      window.dispatchEvent(new Event("blur"));
    });
  }
};
const focus = async () => {
  await page.evaluate(() => {
    if (Object.hasOwn(document, "hasFocus")) {
      delete document.hasFocus;
      window.dispatchEvent(new Event("focus"));
    }
  });
  await page.emulateFocusedPage(true);
};

const out = {};
let originalPauseOnBlur = null;
try {
  await page.goto(BASE + PATH);
  await page.emulateFocusedPage(true);
  await page.waitForSelector(".gnx-bg-layer video", { timeout: TIMEOUT_MS });
  originalPauseOnBlur = (await rpc("get", null)).settings.pauseOnBlur;
  if (originalPauseOnBlur !== true) await rpc("updateSettings", { pauseOnBlur: true });
  out.playing = await settleOn("plays when focused and visible", false);
  out.playingAdvances = await advances();
  expect("playing video advances", out.playingAdvances, true, out.playingAdvances);

  // ---- Reduced motion (real) ---------------------------------------------------
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  out.reducedMotionOn = await settleOn("reduced motion pauses", true);
  out.reducedMotionStaysFrozen = !(await advances());
  expect("reduced motion stays frozen", out.reducedMotionStaysFrozen, true, false);
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }]);
  out.reducedMotionOff = await settleOn("motion allowed resumes", false);

  // ---- Focus (real where Chromium allows it) -------------------------------------
  await blur();
  out.focusSignal = focusSignal;
  out.blurred = await settleOn("blur pauses", true);
  out.blurredStaysFrozen = !(await advances());
  expect("blurred stays frozen", out.blurredStaysFrozen, true, false);
  await focus();
  out.refocused = await settleOn("focus resumes", false);

  // ---- Hidden (simulated signal) -------------------------------------------------
  await setVisibility("hidden");
  out.hidden = await settleOn("hidden pauses", true);
  out.hiddenStaysFrozen = !(await advances());
  expect("hidden stays frozen", out.hiddenStaysFrozen, true, false);
  await setVisibility("visible");
  out.visibleAgain = await settleOn("visible resumes", false);

  // ---- pauseOnBlur off: blur keeps playing, hidden still pauses ----------------------
  await rpc("updateSettings", { pauseOnBlur: false });
  await sleep(800);
  await blur();
  await sleep(600);
  out.pauseOnBlurOff_blurred = { ...(await state()), advances: await advances() };
  expect("pauseOnBlur off: blurred keeps playing", out.pauseOnBlurOff_blurred.advances, true, out.pauseOnBlurOff_blurred);
  await setVisibility("hidden");
  out.pauseOnBlurOff_hidden = await settleOn("pauseOnBlur off: hidden still pauses", true);
} finally {
  await page.evaluate(() => { delete document.visibilityState; delete document.hasFocus; }).catch(() => {}); // the real getters again
  await page.emulateMediaFeatures([]).catch(() => {});
  await page.emulateFocusedPage(true).catch(() => {});
  if (originalPauseOnBlur !== null) await rpc("updateSettings", { pauseOnBlur: originalPauseOnBlur }).catch(() => {});
}
out.restoredPauseOnBlur = originalPauseOnBlur === null ? null : (await rpc("get", null)).settings.pauseOnBlur === originalPauseOnBlur;
expect("pauseOnBlur put back", out.restoredPauseOnBlur !== false, true, out.restoredPauseOnBlur);

JSON.stringify({ probe: "policy", path: PATH, pass: failures.length === 0, failures, ...out }, null, 1);
