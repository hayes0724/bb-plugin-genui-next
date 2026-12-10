// Live check of a bound Slider and Metric in an openui-lang fence, for the
// live runner on a disposable BB instance (the runner passes `browser`, BASE
// and PARAMS).
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     path: "/projects/<p>/threads/<t>",  // a thread whose reply holds the fence below
//     timeoutMs: 25000,                    // how long to wait for the fence, optional
//     settleMs: 1000,                      // the wait for the fence memory's flush before the reload, optional
//     stepMs: 5000,                        // how long each step may take to show its result, optional
//   };
//
// The reply holds one fence:
//
//   $level = 40
//   root = CoreCardV1("Volume", [slider, metric])
//   slider = InteractiveSliderV1("Level", $level, 0, 100, 5)
//   metric = InteractiveMetricV1("Doubled", $level * 2, "%")
//
// Steps, on one page:
// 1. The fence renders: range 40, exact field "40", Metric "80%", an empty
//    status region.
// 2. Keys on the focused range: ArrowRight gives 45 and "90%", End gives 100
//    and "200%"; after each keyup the region says "Doubled, <value>".
// 3. Exact entry: "55" then Enter gives 55 and "110%", and the region says
//    "Doubled, 110%".
// 4. Reload: the fence shows 55 and "110%" again, and the region is empty.
//
// Requests: from the fence's first appearance to the reload, any request
// fails the probe except the host daemon's status poll. Data and blob URLs
// count as requests.
//
// DOM: inside the rendered fence only div, section, header, h3, p, span, ul,
// li, label and input, with class, role, aria-*, data-*, id, for, and the
// inputs' type, min, max, step, value, inputmode and disabled.
//
// Returns { probe, path, pass, failures: [{ check, expected, actual }], steps, requests }.
// Settings are never written.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.path !== "string") throw new Error("Prefix the script with const PARAMS = { path };");
const PATH = PARAMS.path;
const TIMEOUT_MS = PARAMS.timeoutMs ?? 25000;
const SETTLE_MS = PARAMS.settleMs ?? 1000;
const STEP_MS = PARAMS.stepMs ?? 5000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");
const failures = [];
const expect = (check, ok, expected, actual) => {
  if (!ok) failures.push({ check, expected, actual });
  return ok;
};

const origin = new URL(BASE).origin;
/** server (the instance), daemon-status (its host daemon's poll), data, blob, daemon or other. */
const kindOf = (url) => {
  if (url.startsWith("data:")) return "data";
  if (url.startsWith("blob:")) return "blob";
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return "other";
  }
  if (parsed.origin === origin) return "server";
  if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") return parsed.pathname === "/status" ? "daemon-status" : "daemon";
  return "other";
};

const requests = [];
const onRequest = (request) => requests.push({ at: Date.now(), url: request.url(), type: request.resourceType() });

/** What the page shows of the reactive fence. Runs in the page: self-contained. */
const report = (messageColumn) => {
  const TAGS = new Set(["DIV", "SECTION", "HEADER", "H3", "P", "SPAN", "UL", "LI", "LABEL", "INPUT"]);
  const INPUT = new Set(["type", "min", "max", "step", "value", "inputmode", "disabled"]);
  const allowedAttribute = (element, name) =>
    name === "class" || name === "role" || name === "id" || name.startsWith("aria-") || name.startsWith("data-") || (element.tagName === "LABEL" && name === "for") || (element.tagName === "INPUT" && INPUT.has(name));
  const fence = [...document.querySelectorAll('[data-gnx-fence][data-gnx-fence-state="rendered"]')].find((f) => f.querySelector('[data-gnx-fence-view="interactive.slider"]') !== null);
  if (fence === undefined) return null;
  const outside = [];
  for (const element of [fence, ...fence.querySelectorAll("*")]) {
    if (!TAGS.has(element.tagName)) outside.push(element.tagName.toLowerCase());
    for (const name of element.getAttributeNames()) if (!allowedAttribute(element, name)) outside.push(`${element.tagName.toLowerCase()}[${name}]`);
  }
  const range = fence.querySelector('input[type="range"]');
  const field = fence.querySelector('input[type="text"]');
  const metric = fence.querySelector('[data-gnx-fence-view="interactive.metric"]');
  return {
    inMessage: fence.closest(messageColumn) !== null,
    label: range?.labels?.[0]?.textContent ?? null,
    fieldName: field?.getAttribute("aria-label") ?? null,
    range: range?.value ?? null,
    disabled: range?.disabled ?? null,
    field: field?.value ?? null,
    metric: metric?.lastElementChild?.textContent ?? null,
    announced: fence.querySelector("[data-gnx-fence-announce]")?.textContent ?? null,
    outside,
  };
};

/** Polls until the fence shows `want` (a partial match), or the deadline; the last report either way. */
async function until(want, timeoutMs = STEP_MS) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const seen = await page.evaluate(report, BB.messageColumn.css);
    if (seen !== null && Object.entries(want).every(([key, value]) => seen[key] === value)) return seen;
    if (Date.now() > deadline) return seen;
    await sleep(100);
  }
}

const steps = {};
/** Records a step's report and checks it against `want`. */
function check(name, seen, want) {
  steps[name] = seen;
  expect(`${name}: the fence shows ${JSON.stringify(want)}`, seen !== null && Object.entries(want).every(([key, value]) => seen[key] === value), want, seen);
}

let appearedAt = null;
let reloadAt = null;
const started = Date.now();
page.on("request", onRequest);
try {
  await page.goto(`${origin}${PATH}`, { waitUntil: "networkidle2" });
  const first = await until({ metric: "80%", disabled: false }, TIMEOUT_MS);
  if (first !== null) appearedAt = Date.now();
  check("rendered", first, { inMessage: true, label: "Level", fieldName: "Level, exact value", range: "40", field: "40", metric: "80%", announced: "" });
  expect("the rendered fence uses only the allowed elements and attributes", first !== null && first.outside.length === 0, [], first?.outside ?? null);

  if (first !== null) {
    await page.focus('[data-gnx-fence] input[type="range"]');
    await page.keyboard.press("ArrowRight");
    check("arrow", await until({ range: "45", announced: "Doubled, 90%" }), { range: "45", field: "45", metric: "90%", announced: "Doubled, 90%" });
    await page.keyboard.press("End");
    check("end", await until({ range: "100", announced: "Doubled, 200%" }), { range: "100", field: "100", metric: "200%", announced: "Doubled, 200%" });

    await page.click('[data-gnx-fence] input[type="text"]', { clickCount: 3 });
    await page.keyboard.type("55");
    await page.keyboard.press("Enter");
    check("exact", await until({ range: "55", announced: "Doubled, 110%" }), { range: "55", field: "55", metric: "110%", announced: "Doubled, 110%" });

    await sleep(SETTLE_MS);
    reloadAt = Date.now();
    await page.reload({ waitUntil: "networkidle2" });
    check("reloaded", await until({ metric: "110%", disabled: false }, TIMEOUT_MS), { range: "55", field: "55", metric: "110%", announced: "" });
  }
} finally {
  page.off("request", onRequest);
}

const during = appearedAt === null ? [] : requests.filter((request) => request.at >= appearedAt && (reloadAt === null || request.at < reloadAt));
const changes = during.filter((request) => kindOf(request.url) !== "daemon-status").map((request) => ({ url: request.url, type: request.type, kind: kindOf(request.url), atMs: request.at - appearedAt }));
if (appearedAt !== null) expect("no request while the slider changed, other than the daemon's status poll", changes.length === 0, [], changes);

JSON.stringify(
  {
    probe: "reactive",
    path: PATH,
    pass: failures.length === 0,
    failures,
    appearedAfterMs: appearedAt === null ? null : appearedAt - started,
    steps,
    requests: { beforeFence: appearedAt === null ? requests.length : requests.filter((r) => r.at < appearedAt).length, duringChanges: changes, realtimeDuringChanges: during.length - changes.length },
  },
  null,
  1,
);
