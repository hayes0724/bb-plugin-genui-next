// Live check of blocks genui_prepare wrote, for the live runner on a
// disposable BB instance (the runner passes `browser`, BASE and PARAMS).
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     path: "/projects/<p>/threads/<t>",  // the thread whose replies hold the blocks
//     tables: ["Source: thread storage reports/vitest.json", …],  // a Tests table for each, by its Source line
//     reasons: [{ source: "Source: …", text: "The report isn't shown: …" }],  // a reason card for each
//     quietMs: 5000,                       // how long to watch requests once every block shows, optional
//     timeoutMs: 25000,                    // how long to wait for the blocks, optional
//   };
//
// Each reply holds one block genui_prepare answered: for the Tests fixture
// (features/genui/reports/tests.fixture.json), a Core card titled "Tests"
// with a summary text and a grid of 38 rows, failures first, and the Source
// in the grid's footer; for a report it would not show, a card with the
// reason and the Source.
//
// Requests: as in fence.js, every request the page makes is recorded from
// before it navigates; once every expected block shows, any request for
// `quietMs` fails the probe except the host daemon's status poll.
//
// Returns { probe, path, pass, failures: [{ check, expected, actual }], blocks, requests }.
// Settings are never written.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.path !== "string" || !Array.isArray(PARAMS.tables) || !Array.isArray(PARAMS.reasons)) {
  throw new Error("Prefix the script with const PARAMS = { path, tables, reasons };");
}
const PATH = PARAMS.path;
const QUIET_MS = PARAMS.quietMs ?? 5000;
const TIMEOUT_MS = PARAMS.timeoutMs ?? 25000;
const COLUMNS = ["Status", "Test", "Where", "Message"];
const ROWS = 38;
const FIRST_ROW = ["failed", "invoice › applies a credit note to the right lines", "src/invoice.test.ts:33", "AssertionError: expected 120.5 to equal 118"];
const CAPTION = "Showing 38 of 38, failures first.";
const SUMMARY = "4 failed, 32 passed, 2 skipped of 38, in 325 ms.";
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

/** The rendered Tests cards. Runs in the page: self-contained. */
const report = (messageColumn) => {
  const fences = [...document.querySelectorAll('[data-gnx-fence][data-gnx-fence-state="rendered"]')];
  return {
    blocks: fences
      .filter((fence) => fence.querySelector('[data-gnx-fence-view="core.card"] h3')?.textContent === "Tests")
      .map((fence) => {
        const table = fence.querySelector('[data-gnx-fence-view="core.table"] table');
        return {
          inMessage: fence.closest(messageColumn) !== null,
          texts: [...fence.querySelectorAll('[data-gnx-fence-view="core.text"]')].map((text) => text.textContent),
          table:
            table === null
              ? null
              : {
                  columns: [...table.querySelectorAll("thead th")].map((th) => th.textContent),
                  rows: [...table.querySelectorAll("tbody tr")].length,
                  firstRow: [...(table.querySelector("tbody tr")?.querySelectorAll("td, th") ?? [])].map((cell) => cell.textContent),
                  caption: table.querySelector("caption")?.textContent ?? null,
                },
        };
      }),
    sources: document.querySelectorAll('[data-gnx-fence][data-gnx-fence-state="source"]').length,
  };
};

const wanted = PARAMS.tables.length + PARAMS.reasons.length;
let appearedAt = null;
let final = null;
const started = Date.now();
page.on("request", onRequest);
try {
  await page.goto(`${origin}${PATH}`, { waitUntil: "networkidle2" });
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const before = Date.now();
    const seen = await page.evaluate(report, BB.messageColumn.css);
    if (seen.blocks.length >= wanted) {
      appearedAt = before;
      break;
    }
    if (Date.now() > deadline) {
      final = seen;
      break;
    }
    await sleep(250);
  }
  if (appearedAt !== null) {
    await sleep(QUIET_MS);
    final = await page.evaluate(report, BB.messageColumn.css);
  }
} finally {
  page.off("request", onRequest);
}

// ---- Assertions -------------------------------------------------------------------
expect("every expected Tests card rendered", final.blocks.length === wanted, wanted, final.blocks.length);
expect("no block fell back to its source", final.sources === 0, 0, final.sources);
const bySource = (source) => final.blocks.find((block) => block.texts.includes(source));
for (const source of PARAMS.tables) {
  const block = bySource(source);
  if (!expect(`a Tests table for ${source}`, block !== undefined && block.table !== null, { source, table: true }, block ?? null)) continue;
  expect(`${source}: inside a message`, block.inMessage, true, block.inMessage);
  expect(`${source}: the summary`, block.texts[0] === SUMMARY, SUMMARY, block.texts[0]);
  expect(`${source}: the columns`, JSON.stringify(block.table.columns) === JSON.stringify(COLUMNS), COLUMNS, block.table.columns);
  expect(`${source}: every row inline`, block.table.rows === ROWS, ROWS, block.table.rows);
  expect(`${source}: failures first`, JSON.stringify(block.table.firstRow) === JSON.stringify(FIRST_ROW), FIRST_ROW, block.table.firstRow);
  expect(`${source}: the caption`, block.table.caption === CAPTION, CAPTION, block.table.caption);
}
for (const { source, text } of PARAMS.reasons) {
  const block = bySource(source);
  if (!expect(`a reason card for ${source}`, block !== undefined, { source }, null)) continue;
  expect(`${source}: no table`, block.table === null, null, block.table);
  expect(`${source}: the reason`, block.texts[0] === text, text, block.texts[0]);
}

const after = appearedAt === null ? [] : requests.filter((request) => request.at >= appearedAt);
const afterBlocks = after.filter((request) => kindOf(request.url) !== "daemon-status").map((request) => ({ url: request.url, type: request.type, kind: kindOf(request.url), atMs: request.at - appearedAt }));
if (appearedAt !== null) expect("no request after the blocks showed, other than the daemon's status poll", afterBlocks.length === 0, [], afterBlocks);

JSON.stringify(
  {
    probe: "tests-report",
    path: PATH,
    pass: failures.length === 0,
    failures,
    blocks: { appearedAfterMs: appearedAt === null ? null : appearedAt - started, quietMs: QUIET_MS, ...final },
    requests: {
      beforeBlocks: appearedAt === null ? requests.length : requests.length - after.length,
      afterBlocks,
      realtimeAfterBlocks: after.length - afterBlocks.length,
    },
  },
  null,
  1,
);
