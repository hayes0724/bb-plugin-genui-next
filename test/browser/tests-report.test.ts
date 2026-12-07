// @vitest-environment jsdom
// The tests-report probe against a stub page: the DOM is jsdom and request
// events are scripted. It checks the probe's own logic (which cards count, a
// table's columns, rows, first row and caption, a reason card, and a request
// after the blocks showed), not BB, Chromium or the fence itself.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const BASE = "http://127.0.0.1:41000";
const DAEMON = "http://127.0.0.1:41001";

type Result = { pass: boolean; failures: Array<{ check: string }>; requests: { afterBlocks: Array<{ kind: string }>; realtimeAfterBlocks: number } };

/** Compiles the probe like the runner does, with its waits shortened 50 times. */
function loadProbe(): (browser: unknown, base: string, params: unknown) => Promise<string> {
  let source = readFileSync(join(__dirname, "tests-report.js"), "utf8");
  const sleep = "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));";
  if (!source.includes(sleep)) throw new Error("the probe's sleep helper changed; update this test");
  source = source.replace(sleep, "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms / 50));");
  const at = source.lastIndexOf("\nJSON.stringify(");
  const body = `${source.slice(0, at)}\nreturn JSON.stringify(${source.slice(at + "\nJSON.stringify(".length)}`;
  return new Function("browser", "BASE", "PARAMS", `return (async () => {${body}\n})();`) as never;
}

const FIRST = ["failed", "invoice › applies a credit note to the right lines", "src/invoice.test.ts:33", "AssertionError: expected 120.5 to equal 118"];
const STORAGE = "Source: thread storage reports/vitest.json";
const WORKSPACE = "Source: workspace out/vitest.json";
const ESCAPE = "Source: thread storage reports/escape.json";
const OUTSIDE = "The report isn't shown: this path is outside the thread's storage and workspace.";

const text = (value: string) => `<p data-gnx-fence-view="core.text">${value}</p>`;
const card = (body: string) => `<div data-gnx-fence="" data-gnx-fence-state="rendered"><section data-gnx-fence-view="core.card"><header><h3>Tests</h3></header>${body}</section></div>`;
function tableCard(source: string, { rows = 38, first = FIRST, caption = "Showing 38 of 38, failures first.", summary = "4 failed, 32 passed, 2 skipped of 38, in 325 ms." } = {}) {
  const row = (cells: string[]) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`;
  const body = [first, ...Array.from({ length: rows - 1 }, () => ["passed", "t", "a.ts:1", ""])].map(row).join("");
  const table = `<div data-gnx-fence-view="core.table"><table><caption>${caption}</caption><thead><tr><th>Status</th><th>Test</th><th>Where</th><th>Message</th></tr></thead><tbody>${body}</tbody></table>${text(source)}</div>`;
  return card(`${text(summary)}${table}`);
}
const reasonCard = (source: string, reason = OUTSIDE) => card(`${text(reason)}${text(source)}`);
const thread = (...cards: string[]) => `<div data-message-column="">${cards.join("")}</div>`;
const ALL = thread(tableCard(STORAGE), tableCard(WORKSPACE), reasonCard(ESCAPE));

function stubBrowser(html: string, after: string[]) {
  const listeners = new Set<(request: unknown) => void>();
  const emit = (url: string) => {
    for (const listener of listeners) listener({ url: () => url, resourceType: () => "fetch" });
  };
  let seen = false;
  const page = {
    on: (event: string, listener: (request: unknown) => void) => event === "request" && listeners.add(listener),
    off: (event: string, listener: (request: unknown) => void) => event === "request" && listeners.delete(listener),
    goto: async () => {
      document.body.innerHTML = html;
      await new Promise((resolve) => setTimeout(resolve, 5));
    },
    evaluate: async (fn: () => { blocks: unknown[] }) => {
      const result = fn();
      if (!seen && result.blocks.length >= 3) {
        seen = true;
        setTimeout(() => after.forEach(emit), 0);
      }
      return result;
    },
  };
  return { getPage: async () => page };
}

async function run(html: string, after: string[] = []) {
  const params = { path: "/projects/p/threads/t", tables: [STORAGE, WORKSPACE], reasons: [{ source: ESCAPE, text: OUTSIDE }], quietMs: 500, timeoutMs: 300 };
  return JSON.parse(await loadProbe()(stubBrowser(html, after), BASE, params)) as Result;
}
const checks = (result: Result) => result.failures.map((f) => f.check);

afterEach(() => {
  document.body.innerHTML = "";
});

describe("tests-report probe", () => {
  it("passes on both tables, the reason card and only the daemon's status poll after them", async () => {
    const result = await run(ALL, [`${DAEMON}/status`]);
    expect(checks(result)).toEqual([]);
    expect(result.requests.realtimeAfterBlocks).toBe(1);
  });

  it("fails on any other request after the blocks showed", async () => {
    const result = await run(ALL, [`${BASE}/api/v1/plugins/genui-next/rpc/genui.activeSet`]);
    expect(checks(result)).toEqual(["no request after the blocks showed, other than the daemon's status poll"]);
  });

  it("fails when a block is missing or fell back to its source", async () => {
    expect(checks(await run(thread(tableCard(STORAGE), reasonCard(ESCAPE))))).toEqual(["every expected Tests card rendered", `a Tests table for ${WORKSPACE}`]);
    const source = '<div data-gnx-fence="" data-gnx-fence-state="source"><pre><code>root = …</code></pre></div>';
    expect(checks(await run(thread(tableCard(STORAGE), tableCard(WORKSPACE), reasonCard(ESCAPE), source)))).toEqual(["no block fell back to its source"]);
  });

  it("fails on a table's rows, order, caption or summary", async () => {
    expect(checks(await run(thread(tableCard(STORAGE, { rows: 37 }), tableCard(WORKSPACE), reasonCard(ESCAPE))))).toEqual([`${STORAGE}: every row inline`]);
    expect(checks(await run(thread(tableCard(STORAGE, { first: ["passed", "x", "y", ""] }), tableCard(WORKSPACE), reasonCard(ESCAPE))))).toEqual([`${STORAGE}: failures first`]);
    expect(checks(await run(thread(tableCard(STORAGE), tableCard(WORKSPACE, { caption: "Showing 3 of 38" }), reasonCard(ESCAPE))))).toEqual([`${WORKSPACE}: the caption`]);
    expect(checks(await run(thread(tableCard(STORAGE, { summary: "x" }), tableCard(WORKSPACE), reasonCard(ESCAPE))))).toEqual([`${STORAGE}: the summary`]);
  });

  it("fails when the escaping link was read: a table, or another reason, where the refusal should be", async () => {
    expect(checks(await run(thread(tableCard(STORAGE), tableCard(WORKSPACE), tableCard(ESCAPE))))).toEqual([`${ESCAPE}: no table`, `${ESCAPE}: the reason`]);
    expect(checks(await run(thread(tableCard(STORAGE), tableCard(WORKSPACE), reasonCard(ESCAPE, "The report isn't shown: there's no report at this path."))))).toEqual([`${ESCAPE}: the reason`]);
  });
});
