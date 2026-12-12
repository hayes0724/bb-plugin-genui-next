// Live check of catalog agreement, for the live runner on a disposable BB
// instance (the runner passes `browser`, BASE and PARAMS). The runner calls it
// once per phase on one page, and makes its catalog changes between phases.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     phase: "manager" | "open" | "look",
//     path: "/settings/plugins/genui-next" | "/projects/<p>/threads/<t>",
//     bundleHash: "<16 hex>",   // open: the installed bundle's hash
//     expect: { … },            // below
//     timeoutMs: 25000,         // optional
//     quietMs: 3000,            // open: how long to watch requests after the fences show
//   };
//
// Phases:
//   manager  On the plugin's settings page, Generative UI tab: the manager's
//            component rows ([data-gnx-component], their [data-gnx-status]).
//            expect: { callable: [ids] }, the IDs whose row reads Active,
//            sorted. Answers `rows: [{ id, status }]`.
//   open     Opens the thread. expect: { fences: [{ state, views?, note? }] },
//            one per fence in the thread, in order: "rendered" with exactly
//            the fence views it draws (sorted) when `views` is given and no
//            stand-in, or "source" with a note naming `note`. Once the page
//            shows them, for `quietMs` no request may go to the plugin's RPC,
//            its own assets, another origin or the daemon (other than its
//            status poll), and no data: or blob: URL loads. The backdrop's
//            media is not the fences': a seeded backdrop video is fetched in
//            ranges whenever the page plays it. Those requests are answered
//            apart, as backdropAfterFences.
//   look     The same expectation on the page as it is, after the runner's
//            change; it opens the thread first when the page is elsewhere.
//            With expect.sameLoad, the page must still be the load an earlier
//            phase made (nothing reloaded it), and it is not opened again.
//
// Evaluates to JSON: { probe, phase, path, pass, failures: [{ check, expected, actual }], seen, rows?, … }.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.phase !== "string" || typeof PARAMS.path !== "string") {
  throw new Error("Prefix the script with const PARAMS = { phase, path, expect };");
}
const PHASE = PARAMS.phase;
if (!["manager", "open", "look"].includes(PHASE)) throw new Error(`PARAMS.phase must be manager, open or look, not ${PHASE}`);
if (PHASE === "open" && (typeof PARAMS.bundleHash !== "string" || !/^[a-f0-9]{16}$/.test(PARAMS.bundleHash))) throw new Error("PARAMS.bundleHash is the installed bundle's 16-hex hash");
if (PHASE === "manager" && !Array.isArray(PARAMS.expect?.callable)) throw new Error("PARAMS.expect.callable is the IDs the manager shows as Active");
if (PHASE !== "manager" && !Array.isArray(PARAMS.expect?.fences)) throw new Error("PARAMS.expect.fences is what each fence in the thread shows");
const PATH = PARAMS.path;
const EXPECT = PARAMS.expect;
const TIMEOUT_MS = PARAMS.timeoutMs ?? 25000;
const QUIET_MS = PARAMS.quietMs ?? 3000;
const PLUGIN_HTTP = "/api/v1/plugins/genui-next/";
/** The backdrop's media route (the appearance background), which the page streams on its own schedule. */
const BACKDROP_MEDIA = `${PLUGIN_HTTP}http/background/media`;
const OWN_ASSETS = typeof PARAMS.bundleHash === "string" ? `/plugin-app-assets/${PARAMS.bundleHash}/` : null;
/** The plugin's one empty chunk (lang-core's ci-info orphan), which BB may fetch at any time: BB 0.51 names it ci-info-<id>.js, 0.52 chunk-<id>.js. */
const ORPHAN = /^chunks\/(?:ci-info|chunk)-[A-Z0-9]{8}\.js$/;
const FORBIDDEN = ["plugin", "own", "other", "daemon", "data", "blob"];
/** Set on the page by each load this script makes; a look with sameLoad needs it still there. */
const LOAD_MARK = "__gnxCatalogAgreementLoad";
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
const onRequest = (request) => requests.push({ at: Date.now(), url: request.url(), kind: kindOf(request.url()) });

/** Every fence on the page, in order: its state, the views it draws, its stand-ins and notes. Runs in the page: self-contained. */
const fencesOnPage = () =>
  [...document.querySelectorAll("[data-gnx-fence]")].map((fence) => ({
    state: fence.getAttribute("data-gnx-fence-state"),
    views: [...new Set([...fence.querySelectorAll("[data-gnx-fence-view]")].map((v) => v.getAttribute("data-gnx-fence-view")))].sort(),
    standIns: [...fence.querySelectorAll("[data-gnx-fence-stand-in]")].map((s) => s.textContent),
    notes: [...fence.querySelectorAll("[data-gnx-fence-notes] li")].map((li) => li.textContent),
  }));
const seenFences = () => page.evaluate(fencesOnPage);

/** Whether `fence` shows what `want` names; the first part that differs, or null. */
function differs(fence, want) {
  if (fence === undefined) return "missing";
  if (fence.state !== want.state) return `state ${fence.state}`;
  if (want.state === "source") return fence.notes.some((note) => note.includes(want.note)) ? null : "note";
  if (fence.standIns.length > 0) return "stand-ins";
  if (want.views !== undefined && JSON.stringify(fence.views) !== JSON.stringify(want.views)) return "views";
  return null;
}
const shows = (fences) => fences.length === EXPECT.fences.length && EXPECT.fences.every((want, at) => differs(fences[at], want) === null);

/** Polls until `test` holds for `read()`, or the deadline (a failure); the last value. */
async function until(what, read, test) {
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const now = await read();
    if (test(now)) return now;
    if (Date.now() > deadline) {
      failures.push({ check: `waited for ${what}`, expected: true, actual: now });
      return now;
    }
    await sleep(200);
  }
}

/** One failure per fence that does not show what it should, and one for the count. */
function judge(fences) {
  expect("the number of fences", fences.length === EXPECT.fences.length, EXPECT.fences.length, fences.length);
  EXPECT.fences.forEach((want, at) => {
    const part = differs(fences[at], want);
    if (part !== null) failures.push({ check: `fence ${at + 1}: ${part}`, expected: want, actual: fences[at] ?? null });
  });
}

/** Opens the thread and marks the load. */
async function open() {
  await page.goto(`${origin}${PATH}`, { waitUntil: "domcontentloaded" });
  await page.evaluate((mark) => {
    window[mark] = true;
  }, LOAD_MARK);
}

const result = { probe: "catalog-agreement", phase: PHASE, path: PATH, pass: false, failures };
page.on("request", onRequest);
try {
  if (PHASE === "manager") {
    await page.goto(`${origin}${PATH}`, { waitUntil: "networkidle2" });
    await page.waitForFunction(() => [...document.querySelectorAll('[role="tab"]')].some((tab) => tab.textContent.trim() === "Generative UI"), { timeout: TIMEOUT_MS });
    await page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent.trim() === "Generative UI").click());
    const readRows = () =>
      page.evaluate(() => [...document.querySelectorAll("[data-gnx-component]")].map((row) => ({ id: row.getAttribute("data-gnx-component"), status: row.querySelector("[data-gnx-status]")?.textContent ?? null })));
    const active = (rows) => rows.filter((row) => row.status === "Active").map((row) => row.id).sort();
    const rows = await until("the manager's Active rows", readRows, (now) => JSON.stringify(active(now)) === JSON.stringify(EXPECT.callable));
    result.rows = rows;
    expect("the manager's Active rows", JSON.stringify(active(rows)) === JSON.stringify(EXPECT.callable), EXPECT.callable, active(rows));
  } else {
    const here = await page.evaluate(() => location.pathname);
    if (PHASE === "open") await open();
    else if (EXPECT.sameLoad === true) {
      const same = await page.evaluate((mark) => window[mark] === true, LOAD_MARK);
      expect("the page is still the thread as an earlier phase loaded it", here === PATH && same, { path: PATH, loaded: true }, { path: here, loaded: same });
    } else if (here !== PATH) await open();
    const fences = await until("the fences", seenFences, shows);
    const shownAt = Date.now();
    judge(fences);
    if (PHASE === "open") {
      await sleep(QUIET_MS);
      const after = requests.filter((r) => r.at >= shownAt && FORBIDDEN.includes(r.kind));
      result.requestsAfterFences = after.map((r) => `${r.kind} ${r.url}`);
      result.backdropAfterFences = requests.filter((r) => r.at >= shownAt && r.kind === "backdrop").map((r) => r.url);
      expect("no request to the plugin, its own assets, another origin or the daemon after the fences show", after.length === 0, [], result.requestsAfterFences);
    }
  }
  if (PHASE !== "manager") result.seen = { fences: await seenFences() };
} catch (error) {
  failures.push({ check: "the phase ran", expected: "no error", actual: String(error?.message ?? error) });
} finally {
  page.off("request", onRequest);
}
result.pass = failures.length === 0;

JSON.stringify(result, null, 1);
