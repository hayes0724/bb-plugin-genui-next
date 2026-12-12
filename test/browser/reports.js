// Live check of the shipped Reports pack and Custom Tests summary, for the
// live runner on a disposable BB instance (the runner passes `browser`, BASE
// and PARAMS). The runner calls it once per phase on one page, in order, and
// makes its CLI changes between phases.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     phase: "import" | "open" | "stage" | "look" | "reload",
//     path: "/settings/plugins/genui-next" | "/projects/<p>/threads/<t>",
//     file: "/abs/reports.json",   // import: the pack file to choose in Add library…
//     bundleHash: "<16 hex>",      // open and reload: the installed bundle's hash
//     expect: { … },               // open, look and reload: what the card shows (below)
//     answer: "…",                 // stage: the Button's answer
//     timeoutMs: 25000,            // optional
//     quietMs: 3000,               // open and reload: how long to watch requests after the card shows
//   };
//
// expect: { source: true, note } when the root shows its source with that
// note; otherwise the card: { counts: [failed, passed, skipped], rows,
// firstRow, label, pressed, draft, standIn } (each optional; `standIn` is a
// stand-in's note inside the card).
//
// Phases:
//   import  On the plugin's settings page, Generative UI tab: Add library…,
//           chooses `file`, waits for its preview, and adds it. The panel
//           closes and genui.manager lists the pack's components.
//   open    Opens the thread; once the card (or its source) shows, checks
//           `expect` and that for `quietMs` no request goes to the plugin's
//           RPC, its own assets, another origin or the daemon (other than
//           its status poll), and no data: or blob: URL loads. The backdrop's
//           media is not the card's: a seeded backdrop video is fetched in
//           ranges whenever the page plays it, so those requests are
//           recorded apart, as backdropAfterCard.
//   stage   Clicks the card's Button with the mouse: it is pressed, and the
//           message box holds `answer`.
//   look    Checks `expect` on the page as it is, after the runner's change.
//   reload  Loads the page again (after a restart, say) and checks as open.
// After its checks, open, look and reload wheel the thread until the summary's
// top is at the top of the view (BB keeps a thread at its end unless the
// person scrolls, so the probe scrolls as a person does), so the runner's
// screenshot shows its counts and the table's first rows.
//
// Evaluates to JSON: { probe, phase, path, pass, failures: [{ check, expected, actual }], seen, … }.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.phase !== "string" || typeof PARAMS.path !== "string") {
  throw new Error("Prefix the script with const PARAMS = { phase, path };");
}
const PHASE = PARAMS.phase;
if (!["import", "open", "stage", "look", "reload"].includes(PHASE)) throw new Error(`PARAMS.phase must be import, open, stage, look or reload, not ${PHASE}`);
if ((PHASE === "open" || PHASE === "reload") && (typeof PARAMS.bundleHash !== "string" || !/^[a-f0-9]{16}$/.test(PARAMS.bundleHash))) {
  throw new Error("PARAMS.bundleHash is the installed bundle's 16-hex hash");
}
if (PHASE === "import" && (typeof PARAMS.file !== "string" || !PARAMS.file.startsWith("/"))) throw new Error("PARAMS.file is the absolute path of the pack file to import");
if (PHASE === "stage" && typeof PARAMS.answer !== "string") throw new Error("PARAMS.answer is the Button's answer");
const PATH = PARAMS.path;
const EXPECT = PARAMS.expect ?? {};
const TIMEOUT_MS = PARAMS.timeoutMs ?? 25000;
const QUIET_MS = PARAMS.quietMs ?? 3000;
const PLUGIN_HTTP = "/api/v1/plugins/genui-next/";
/** The backdrop's media route (the appearance background), which the page streams on its own schedule. */
const BACKDROP_MEDIA = `${PLUGIN_HTTP}http/background/media`;
const OWN_ASSETS = typeof PARAMS.bundleHash === "string" ? `/plugin-app-assets/${PARAMS.bundleHash}/` : null;
/** The plugin's one empty chunk (lang-core's ci-info orphan), which BB may fetch at any time: BB 0.51 names it ci-info-<id>.js, 0.52 chunk-<id>.js. */
const ORPHAN = /^chunks\/(?:ci-info|chunk)-[A-Z0-9]{8}\.js$/;
const FORBIDDEN = ["plugin", "own", "other", "daemon", "data", "blob"];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");
const failures = [];
const expect = (check, ok, expected, actual) => {
  if (!ok) failures.push({ check, expected, actual });
  return ok;
};
const origin = new URL(BASE).origin;

/** backdrop (its background media), plugin (its RPC), own (its bundle), orphan, assets (other plugins'), server, daemon-status, daemon, data, blob or other. */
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
    if (parsed.pathname === BACKDROP_MEDIA) return "backdrop";
    if (parsed.pathname.startsWith(PLUGIN_HTTP)) return "plugin";
    if (OWN_ASSETS !== null && parsed.pathname.includes(OWN_ASSETS)) return ORPHAN.test(parsed.pathname.slice(parsed.pathname.indexOf(OWN_ASSETS) + OWN_ASSETS.length)) ? "orphan" : "own";
    return /plugin-app-assets\//.test(parsed.pathname) ? "assets" : "server";
  }
  if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") return parsed.pathname === "/status" ? "daemon-status" : "daemon";
  return "other";
};
const requests = [];
const onRequest = (request) =>
  requests.push({
    at: Date.now(),
    url: request.url(),
    kind: kindOf(request.url()),
  });

/** The summary's fence as the page shows it. Runs in the page: self-contained. */
const report = ({ composer, scroller: scrollerCss }) => {
  const fences = [...document.querySelectorAll("[data-gnx-fence]")];
  const fence = fences.find((f) => f.textContent.includes("CustomTestsSummaryV1") || f.querySelector('[data-gnx-fence-view="interactive.button"]') !== null) ?? fences.at(-1) ?? null;
  const editor = document.querySelector(composer);
  const draft = editor === null ? null : editor.innerText.replace(/ /g, " ").replace(/\n+$/, "");
  if (fence === null) return { fence: null, draft };
  // Where the summary's top is in the thread's scroller, for the screenshot.
  const scroller = document.querySelector(scrollerCss);
  const place =
    scroller === null
      ? null
      : {
          offset: Math.round(fence.getBoundingClientRect().top - scroller.getBoundingClientRect().top),
          atEnd: scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2,
        };
  const state = fence.getAttribute("data-gnx-fence-state");
  const button = fence.querySelector('[data-gnx-fence-view="interactive.button"]');
  const rows = [...fence.querySelectorAll('[data-gnx-fence-view="core.table"] tbody tr')].map((tr) => [...tr.children].map((td) => td.textContent));
  return {
    fence: state,
    notes: [...fence.querySelectorAll("[data-gnx-fence-notes] li")].map((li) => li.textContent),
    counts: [...fence.querySelectorAll('[data-gnx-fence-view="interactive.metric"]')].map((m) => Number((m.lastElementChild?.textContent ?? "").replace(/[^\d.-]/g, ""))),
    rows: rows.length,
    firstRow: rows[0] ?? null,
    standIns: [...fence.querySelectorAll("[data-gnx-fence-stand-in]")].map((s) => s.textContent),
    label: button?.textContent.trim() ?? null,
    pressed: button === null ? null : button.getAttribute("aria-pressed") === "true",
    status: fence.querySelector("[data-gnx-answer-status]")?.textContent ?? null,
    draft,
    place,
  };
};
const seen = () => page.evaluate(report, { composer: BB.composerEditor.css, scroller: BB.threadScroller.css });

/** Polls until `test` holds for what the page shows, or the deadline (a failure); the last view. */
async function until(what, test) {
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const now = await seen();
    if (test(now)) return now;
    if (Date.now() > deadline) {
      failures.push({
        check: `waited for ${what}`,
        expected: true,
        actual: now,
      });
      return now;
    }
    await sleep(200);
  }
}

/** How far below the scroller's top the summary's top may sit and count as at the top. */
const TOP_SLACK = 40;
/**
 * Wheels the thread, as a person scrolls, until the summary's top is at the top of the view (within
 * TOP_SLACK), or as near as the thread lets it come (the thread at its end); the last view.
 */
async function summaryToTop() {
  const center = await page.evaluate((scroller) => {
    const box = document.querySelector(scroller)?.getBoundingClientRect();
    return box ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : null;
  }, BB.threadScroller.css);
  let now = await seen();
  if (center === null || now.place == null) return now;
  await page.mouse.move(center.x, center.y);
  for (let i = 0; i < 40; i += 1) {
    const { offset, atEnd } = now.place;
    if (offset >= 0 && (offset <= TOP_SLACK || atEnd)) return now;
    await page.mouse.wheel({ deltaY: Math.max(-2400, Math.min(2400, offset - TOP_SLACK / 2)) });
    await sleep(200);
    now = await seen();
    if (now.place == null) return now;
  }
  return now;
}
/** Whether `now` has the summary's top at the top of the view, as summaryToTop leaves it. */
const atTop = (now) => now.place != null && now.place.offset >= 0 && (now.place.offset <= TOP_SLACK || now.place.atEnd);

/** Whether the page shows what `EXPECT` names. */
const shows = (now) => {
  if (EXPECT.source === true) return now.fence === "source" && (EXPECT.note === undefined || now.notes.some((n) => n.includes(EXPECT.note)));
  if (now.fence !== "rendered") return false;
  if (EXPECT.standIn !== undefined && !now.standIns.includes(EXPECT.standIn)) return false;
  if (EXPECT.standIn === undefined && now.standIns.length > 0) return false;
  if (EXPECT.label !== undefined && now.label !== EXPECT.label) return false;
  if (EXPECT.pressed !== undefined && now.pressed !== EXPECT.pressed) return false;
  return true;
};
/** Checks every part of `EXPECT` on `now`, one failure per part. */
function judge(now) {
  if (EXPECT.source === true) {
    expect("the root shows its source", now.fence === "source", "source", now.fence);
    if (EXPECT.note !== undefined) expect("the source's note", now.notes?.some((n) => n.includes(EXPECT.note)) === true, EXPECT.note, now.notes ?? null);
  } else {
    // A card that isn't drawn is one failure, not one per part.
    if (expect("the card is drawn", now.fence === "rendered", "rendered", now.fence)) {
      if (EXPECT.counts !== undefined) expect("the counts", JSON.stringify(now.counts) === JSON.stringify(EXPECT.counts), EXPECT.counts, now.counts);
      if (EXPECT.rows !== undefined) expect("the table's rows", now.rows === EXPECT.rows, EXPECT.rows, now.rows);
      if (EXPECT.firstRow !== undefined) expect("the first row", JSON.stringify(now.firstRow) === JSON.stringify(EXPECT.firstRow), EXPECT.firstRow, now.firstRow);
      expect("the stand-ins", JSON.stringify(now.standIns) === JSON.stringify(EXPECT.standIn === undefined ? [] : [EXPECT.standIn]), EXPECT.standIn === undefined ? [] : [EXPECT.standIn], now.standIns);
      if (EXPECT.label !== undefined) expect("the Button's label", now.label === EXPECT.label, EXPECT.label, now.label);
      if (EXPECT.pressed !== undefined) expect("the Button is pressed", now.pressed === EXPECT.pressed, EXPECT.pressed, now.pressed);
    }
  }
  if (EXPECT.draft !== undefined) expect("the message box", now.draft === EXPECT.draft, EXPECT.draft, now.draft);
}

const result = {
  probe: "reports",
  phase: PHASE,
  path: PATH,
  pass: false,
  failures,
};
page.on("request", onRequest);
try {
  if (PHASE === "import") {
    await page.goto(`${origin}${PATH}`, { waitUntil: "networkidle2" });
    await page.waitForFunction(() => [...document.querySelectorAll('[role="tab"]')].some((tab) => tab.textContent.trim() === "Generative UI"), { timeout: TIMEOUT_MS });
    await page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent.trim() === "Generative UI").click());
    await page.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Add library…"), { timeout: TIMEOUT_MS });
    await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Add library…").click());
    const input = await page.waitForSelector('input[type="file"][accept*="json"]', { timeout: TIMEOUT_MS });
    await input.uploadFile(PARAMS.file);
    const previewed = await page
      .waitForFunction(() => [...document.querySelectorAll("p")].some((p) => /^reports: new, revision \d+$/.test(p.textContent.trim())), { timeout: TIMEOUT_MS })
      .then(
        () => true,
        () => false,
      );
    expect(
      "the import preview names the new pack",
      previewed,
      "reports: new, revision 1",
      await page.evaluate(() => [...document.querySelectorAll("p")].map((p) => p.textContent.trim()).filter((t) => t.startsWith("reports"))),
    );
    if (previewed) {
      await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Add library" && !b.disabled)?.click());
      const closed = await page
        .waitForFunction(() => document.querySelector('[data-gnx-manager-panel][aria-label="Add a library"]') === null, { timeout: TIMEOUT_MS })
        .then(
          () => true,
          () => false,
        );
      expect("the Add a library panel closes once it is added", closed, true, closed);
    }
    const listed = await page.evaluate(async () => {
      const response = await fetch("/api/v1/plugins/genui-next/rpc/genui.manager", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "null",
      });
      const body = await response.json();
      if (!body.ok) throw new Error(`genui.manager: ${JSON.stringify(body.error)}`);
      return body.result.components
        .filter((c) => c.id.startsWith("reports/"))
        .map((c) => c.id)
        .sort();
    });
    result.listed = listed;
    expect("the manager lists the pack's components", JSON.stringify(listed) === JSON.stringify(["reports/test-counts@1", "reports/test-table@1"]), ["reports/test-counts@1", "reports/test-table@1"], listed);
  } else if (PHASE === "open" || PHASE === "reload") {
    if (PHASE === "reload") await page.reload({ waitUntil: "domcontentloaded" });
    else await page.goto(`${origin}${PATH}`, { waitUntil: "domcontentloaded" });
    const now = await until("the summary's fence", shows);
    const shownAt = Date.now();
    await sleep(QUIET_MS);
    judge(now);
    const after = requests.filter((r) => r.at >= shownAt && FORBIDDEN.includes(r.kind));
    result.requestsAfterCard = after.map((r) => `${r.kind} ${r.url}`);
    result.backdropAfterCard = requests.filter((r) => r.at >= shownAt && r.kind === "backdrop").map((r) => r.url);
    expect("no request to the plugin, its own assets, another origin or the daemon after the card shows", after.length === 0, [], result.requestsAfterCard);
  } else if (PHASE === "stage") {
    const handle = await page.waitForSelector('[data-gnx-fence] [data-gnx-fence-view="interactive.button"]', { timeout: TIMEOUT_MS });
    await handle.click();
    const now = await until("the Button pressed and its answer in the message box", (s) => s.pressed === true && s.draft === PARAMS.answer);
    expect("the Button is pressed", now.pressed === true, true, now.pressed);
    expect("the message box holds the answer", now.draft === PARAMS.answer, PARAMS.answer, now.draft);
    expect("the status says it was added", now.status === "Added to your message", "Added to your message", now.status);
  } else {
    judge(await until("the change", shows));
  }
  if (PHASE === "open" || PHASE === "look" || PHASE === "reload") {
    // The summary's top in view, where the runner takes its screenshot.
    result.seen = await summaryToTop();
    expect("the summary's top is at the top of the view", atTop(result.seen), `0 to ${TOP_SLACK} px below the thread's top`, result.seen.place ?? null);
  } else result.seen = await seen();
} catch (error) {
  failures.push({
    check: "the phase ran",
    expected: "no error",
    actual: String(error?.message ?? error),
  });
} finally {
  page.off("request", onRequest);
}
result.pass = failures.length === 0;

JSON.stringify(result, null, 1);
