// Live check of the play policy in real Chromium, for `bb browser-automation`.
//
//   bb browser-automation run <session> --script-file test/browser/policy.js \
//     --script-host <host-id> --timeout 100s --json
//
// Real in this run: prefers-reduced-motion (Chromium's own media feature) and
// window focus (Chromium's focus emulation, which makes document.hasFocus() and
// the focus/blur events genuine). Simulated: the hidden state. Headless Chrome
// cannot hide or minimize its page, so the script overrides
// document.visibilityState and fires `visibilitychange`; that proves the wiring
// on a real <video>, not that an OS hides the window. Check that last part by
// hand in the desktop app (switch to another app, hide the window, and watch
// the video stop).
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");

const rpc = (method, input) =>
  page.evaluate(
    async ([method, input]) => {
      const response = await fetch(`/api/v1/plugins/genui-next/rpc/background.${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      return response.json();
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
const settleOn = async (wantPaused) => {
  // The spec allows one second; sample every 100 ms and report how long it took.
  const started = Date.now();
  for (;;) {
    const now = await state();
    if (now.paused === wantPaused || Date.now() - started > 1500) {
      return { ...now, tookMs: Date.now() - started };
    }
    await sleep(100);
  }
};
const advances = async () => {
  const before = (await state()).time;
  await sleep(700);
  return (await state()).time !== before;
};

await page.goto(BASE + "/");
await page.waitForSelector("[id=\"root-compose-main-panel\"] .gnx-bg-layer video", { timeout: 20000 });
await sleep(2500);
const out = { playing: await state(), playingAdvances: await advances() };

// ---- Reduced motion (real) -----------------------------------------------------
await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
out.reducedMotionOn = await settleOn(true);
out.reducedMotionStaysFrozen = !(await advances());
await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }]);
out.reducedMotionOff = await settleOn(false);

// ---- Focus (real) -----------------------------------------------------------------
await page.emulateFocusedPage(false);
out.blurred = await settleOn(true);
out.blurredStaysFrozen = !(await advances());
await page.emulateFocusedPage(true);
out.refocused = await settleOn(false);

// ---- Hidden (simulated signal) -------------------------------------------------
const setVisibility = (value) =>
  page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, value);
await setVisibility("hidden");
out.hidden = await settleOn(true);
out.hiddenStaysFrozen = !(await advances());
await setVisibility("visible");
out.visibleAgain = await settleOn(false);

// ---- pauseOnBlur off: blur keeps playing, hidden still pauses ------------------------
await rpc("updateSettings", { pauseOnBlur: false });
await sleep(800);
await page.emulateFocusedPage(false);
await sleep(600);
out.pauseOnBlurOff_blurred = { ...(await state()), advances: await advances() };
await setVisibility("hidden");
out.pauseOnBlurOff_hidden = await settleOn(true);
await setVisibility("visible");
await page.emulateFocusedPage(true);
await rpc("updateSettings", { pauseOnBlur: true });
await page.evaluate(() => delete document.visibilityState); // back to the real getter
await sleep(800);
out.restored = await state();

JSON.stringify(out, null, 1);
