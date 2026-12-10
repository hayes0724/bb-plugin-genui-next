// Live performance check for the background layer.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     phase: "typing" | "scrolling",
//     path: "/" for typing, a long thread route for scrolling,
//     phaseMs: 15000,          // optional
//     maxPluginRunMs: 50,      // optional: longest run of plugin code allowed
//     timeoutMs: 20000,        // optional: wait for the route and the layer
//   };
//
// (A bb browser-automation run is limited to 120 s, so the two 15 s phases run
// separately; they add up to the 30 s of typing and scrolling the acceptance
// criterion names.)
//
// It records a V8 CPU profile (the same sampler DevTools uses) over real typing
// in the New thread composer, or real wheel-scrolling of a long thread, then
// attributes every sample to the plugin bundle by walking its stack. It
// reports the longest contiguous run of samples with a plugin frame on the
// stack (the ">50 ms task from plugin code" test), the total time spent in
// plugin code, and the frame-interval distribution while the work ran.
//
// Typing happens in the New thread composer and is cleared afterwards, so no
// draft is left in any thread. The positive control flips `opacity` over RPC
// and puts back the value it found. Returns { probe, pass, failures, ... }:
// it fails without a background layer, when the positive control cannot see
// plugin code, or when a plugin run exceeds maxPluginRunMs.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || !["typing", "scrolling"].includes(PARAMS.phase)) throw new Error("Prefix the script with const PARAMS = { phase: 'typing' | 'scrolling', path };");
const PHASE = PARAMS.phase;
const PATH = PARAMS.path ?? (PHASE === "typing" ? "/" : null);
if (typeof PATH !== "string" || !PATH.startsWith("/")) throw new Error("PARAMS.path must be a route such as /projects/<p>/threads/<t>");
const PHASE_MS = PARAMS.phaseMs ?? 15000;
const MAX_PLUGIN_RUN_MS = PARAMS.maxPluginRunMs ?? 50;
const TIMEOUT_MS = PARAMS.timeoutMs ?? 20000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const page = await browser.getPage("main");
const cdp = await page.createCDPSession();

// Frame intervals and long tasks, measured inside the page.
const instrument = () =>
  page.evaluate(() => {
    window.__frames = [];
    window.__long = [];
    let last = performance.now();
    const tick = (now) => {
      window.__frames.push(now - last);
      last = now;
      window.__raf = requestAnimationFrame(tick);
    };
    window.__raf = requestAnimationFrame(tick);
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) window.__long.push(Math.round(entry.duration));
    }).observe({ type: "longtask" });
  });
const collect = () =>
  page.evaluate(() => {
    cancelAnimationFrame(window.__raf);
    const sorted = [...window.__frames].sort((a, b) => a - b);
    const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
    return {
      frames: sorted.length,
      p50: Math.round(at(0.5) * 10) / 10,
      p95: Math.round(at(0.95) * 10) / 10,
      p99: Math.round(at(0.99) * 10) / 10,
      max: Math.round(sorted[sorted.length - 1] ?? 0),
      over50ms: sorted.filter((ms) => ms > 50).length,
      longTasks: window.__long,
    };
  });

const typingPhase = PHASE === "typing";
await page.goto(BASE + PATH);
await page.waitForSelector(
  typingPhase ? BB.composer.css : `${BB.timelinePanel.css} ${BB.threadScroller.css}`,
  { timeout: TIMEOUT_MS },
);
// A deadline, not a fixed wait: on a busy host the plugin can mount late. A
// missing layer still fails below; the settle lets the video start.
await page.waitForSelector(".gnx-bg-layer", { timeout: TIMEOUT_MS }).catch(() => {});
await sleep(1000);
const layers = await page.evaluate(() => document.querySelectorAll(".gnx-bg-layer").length);
const video = await page.evaluate(() => {
  const element = document.querySelector(".gnx-bg-layer video");
  return element === null ? null : { playing: !element.paused, readyState: element.readyState };
});

// Plugin bundles are served from plugin-app-assets/<hash>/app.js, so the plugin
// bundle is the one whose source holds the plugin's own marker.
const PLUGIN_BUNDLES = new Set(
  await page.evaluate(async () => {
    const urls = performance
      .getEntriesByType("resource")
      .map((entry) => entry.name.replace(/\?.*/, ""))
      .filter((url) => /plugin-app-assets\/[^/]+\/app\.js$/.test(url));
    const found = [];
    for (const url of new Set(urls)) {
      const source = await (await fetch(url)).text();
      if (source.includes("data-gnx-background")) found.push(url);
    }
    return found;
  }),
);

await cdp.send("Profiler.enable");
await cdp.send("Profiler.setSamplingInterval", { interval: 500 });
await cdp.send("Profiler.start");
await instrument();

let workload = {};
if (typingPhase) {
  // Typing in the New thread composer; cleared afterwards so no draft is left.
  await page.evaluate((editable) => document.querySelector(editable).focus(), BB.composerEditable.css);
  const sentence = "The quick brown fox jumps over the lazy dog while the city glows behind it. ";
  const until = Date.now() + PHASE_MS;
  let typed = 0;
  while (Date.now() < until) {
    await page.keyboard.type(sentence.slice(typed % sentence.length, (typed % sentence.length) + 8), { delay: 45 });
    typed += 8;
  }
  workload = { charactersTyped: typed };
} else {
  const box = await page.evaluate((scroller) => {
    const area = document.querySelector(scroller);
    const rect = area.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, scrollHeight: area.scrollHeight };
  }, `${BB.timelinePanel.css} ${BB.threadScroller.css}`);
  await page.mouse.move(box.x, box.y);
  const until = Date.now() + PHASE_MS;
  let direction = -1;
  let ticks = 0;
  while (Date.now() < until) {
    await page.mouse.wheel({ deltaY: direction * 160 });
    await sleep(24);
    if (++ticks % 120 === 0) direction *= -1;
  }
  workload = { wheelEvents: ticks, scrollableHeight: box.scrollHeight };
}
const frames = await collect();
if (typingPhase) {
  await page.evaluate((editable) => {
    const editor = document.querySelector(editable);
    editor.focus();
    document.execCommand("selectAll");
    document.execCommand("delete");
  }, BB.composerEditable.css);
}

const profile = (await cdp.send("Profiler.stop")).profile;
await cdp.send("Profiler.disable");

// ---- Attribute samples to the plugin bundle --------------------------------------------
const analyze = (profile) => {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map();
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  const isPlugin = (node) => PLUGIN_BUNDLES.has(node.callFrame.url.replace(/\?.*/, ""));
  const pluginUrls = new Set(profile.nodes.filter(isPlugin).map((node) => node.callFrame.url));
  const stackHasPlugin = new Map();
  const hasPlugin = (id) => {
    if (stackHasPlugin.has(id)) return stackHasPlugin.get(id);
    const node = nodes.get(id);
    const result = isPlugin(node) || (parent.has(id) && hasPlugin(parent.get(id)));
    stackHasPlugin.set(id, result);
    return result;
  };
  const idle = (id) => ["(idle)", "(program)", "(garbage collector)"].includes(nodes.get(id).callFrame.functionName);
  let totalBusyUs = 0;
  let pluginUs = 0;
  let run = 0;
  let longestRun = 0;
  let runs = 0;
  const selfByFunction = new Map();
  const urlSamples = new Map();
  for (let index = 0; index < profile.samples.length; index += 1) {
    const id = profile.samples[index];
    const dt = profile.timeDeltas[index + 1] ?? profile.timeDeltas[index] ?? 0;
    if (!idle(id)) {
      totalBusyUs += dt;
      const url = nodes.get(id).callFrame.url.replace(/\?.*/, "") || "(native)";
      urlSamples.set(url, (urlSamples.get(url) ?? 0) + 1);
    }
    if (hasPlugin(id)) {
      pluginUs += dt;
      if (run === 0) runs += 1;
      run += dt;
      longestRun = Math.max(longestRun, run);
      const frame = nodes.get(id).callFrame;
      const key = `${frame.functionName || "(anonymous)"}@${frame.url.split("/").pop().replace(/\?.*/, "")}:${frame.lineNumber}`;
      selfByFunction.set(key, (selfByFunction.get(key) ?? 0) + dt);
    } else {
      run = 0;
    }
  }
  const ms = (us) => Math.round(us / 100) / 10;
  return {
    durationMs: ms(profile.endTime - profile.startTime),
    samples: profile.samples.length,
    busyMs: ms(totalBusyUs),
    pluginMs: ms(pluginUs),
    pluginShareOfBusyPercent: totalBusyUs === 0 ? 0 : Math.round((pluginUs / totalBusyUs) * 1000) / 10,
    pluginRuns: runs,
    longestPluginRunMs: ms(longestRun),
    pluginBundleUrls: [...pluginUrls].map((url) => url.replace(/\?.*/, "")),
    pluginTopSelf: [...selfByFunction.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, us]) => `${name} ${ms(us)} ms`),
    busiestScripts: [...urlSamples.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([url, count]) => `${url.split("/").slice(-3).join("/")} ${count}`),
  };
};

// ---- Positive control -------------------------------------------------------------------
// Prove the attribution can see the plugin: flip a setting over RPC. The server
// publishes background:changed, the overlay refetches and applies it, and that
// is real plugin code on the main thread.
const control = async () => {
  await cdp.send("Profiler.enable");
  await cdp.send("Profiler.setSamplingInterval", { interval: 100 });
  await cdp.send("Profiler.start");
  await page.evaluate(async () => {
    const call = async (method, input) => {
      const response = await fetch(`/api/v1/plugins/genui-next/rpc/background.${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      return (await response.json()).result;
    };
    const original = (await call("get", null)).settings.opacity;
    try {
      for (let round = 0; round < 40; round += 1) {
        await call("updateSettings", { opacity: round % 2 === 0 ? 0.9 : 1 });
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
    } finally {
      await call("updateSettings", { opacity: original });
    }
  });
  const result = (await cdp.send("Profiler.stop")).profile;
  await cdp.send("Profiler.disable");
  return analyze(result);
};

const measured = analyze(profile);
const controlProfile = await control();

const failures = [];
const expect = (check, ok, expected, actual) => {
  if (!ok) failures.push({ check, expected, actual });
};
expect("background layer present", layers > 0, "> 0", layers);
expect("plugin bundle found", PLUGIN_BUNDLES.size > 0, "> 0", PLUGIN_BUNDLES.size);
expect("positive control sees plugin code", controlProfile.pluginMs > 0, "> 0 ms", controlProfile.pluginMs);
expect(`no plugin run over ${MAX_PLUGIN_RUN_MS} ms`, measured.longestPluginRunMs <= MAX_PLUGIN_RUN_MS, `<= ${MAX_PLUGIN_RUN_MS}`, measured.longestPluginRunMs);

JSON.stringify(
  {
    probe: "perf",
    pass: failures.length === 0,
    failures,
    phase: PHASE,
    path: PATH,
    pluginBundles: [...PLUGIN_BUNDLES].map((url) => url.split("/").slice(-3).join("/")),
    backgroundLayers: layers,
    video,
    workload,
    frames,
    profile: measured,
    positiveControl: controlProfile,
  },
  null,
  1,
);
