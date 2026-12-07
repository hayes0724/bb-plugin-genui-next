// What `genui_prepare` answers: a block written in Core's components with the
// rows inline, fitted to the answer's size, and checked as `genui_check`
// would; or a block that says why the report is not shown.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { componentPath, DEFAULT_LIBRARIES } from "../paths";
import { readTestReport, type TestCase, type TestRun } from "../reports/tests";
import { checkAnswer } from "./check";
import { agentContextOf } from "./context";
import { poolOf } from "./pool";
import { missingVocabulary, prepareAnswer, PREPARE_IDS } from "./prepare";
import { viewOf, withBuiltins } from "./scenarios.fixture";
import { bytesOf, TOOL_TEXT_MAX } from "./text";

const FIXTURE = readFileSync(new URL("../reports/tests.fixture.json", import.meta.url), "utf8");
const fixtureRun = (): TestRun => {
  const result = readTestReport(FIXTURE);
  if (!result.ok) throw new Error(result.reason);
  return result.run;
};

const contextOf = (values: Record<string, unknown> = {}) => {
  const context = agentContextOf(viewOf(withBuiltins(), DEFAULT_LIBRARIES, values).source, []);
  return { context, pool: poolOf(context) };
};

const paths = { rootPath: "/work/acme", reportDir: "/work/acme/out" };
const source = { root: "workspace" as const, path: "out/report.json" };

const test = (overrides: Partial<TestCase>): TestCase => ({ name: "t", status: "passed", detail: null, file: null, line: null, ms: null, message: null, ...overrides });
const runOf = (tests: TestCase[]): TestRun => {
  const counts = { passed: 0, failed: 0, skipped: 0 };
  for (const t of tests) counts[t.status]++;
  return { tests, counts, ms: null, partial: false };
};

/** The block an answer carries: every line after the paste instruction. */
const blockOf = (text: string) => text.slice(text.indexOf("\nroot = ") + 1);
/** The rows statement: the block's last line, `rows = [...]`, which is JSON after its prefix. */
const rowsOf = (block: string) => {
  const last = block.split("\n").at(-1)!;
  expect(last.startsWith("rows = ")).toBe(true);
  return JSON.parse(last.slice("rows = ".length)) as string[][];
};
const rowCount = (block: string) => rowsOf(block).length;

describe("the prepared answer", () => {
  it("carries the run as a Card with a summary and a Table, the rows inline and the Source in its footer", () => {
    const { context, pool } = contextOf();
    const { text, refused } = prepareAnswer(context, pool, { kind: "run", run: fixtureRun(), source, paths });
    expect(refused).toBe(false);
    const lines = text.split("\n");
    expect(lines.slice(0, 4)).toEqual([
      `ok ${context.rev}`,
      "tests 4 failed, 32 passed, 2 skipped (38); 38 rows inline",
      "Source: workspace out/report.json",
      "Paste this as an openui-lang block, editing only the text:",
    ]);
    const block = blockOf(text);
    expect(block.split("\n")).toEqual([
      "root = CoreCardV1(\"Tests\", [n1, n2])",
      "n1 = CoreTextV1(\"4 failed, 32 passed, 2 skipped of 38, in 325 ms.\")",
      'n2 = CoreTableV1(["Status", "Test", "Where", "Message"], rows, "Showing 38 of 38, failures first.", n3)',
      "n3 = CoreTextV1(\"Source: workspace out/report.json\")",
      expect.stringMatching(/^rows = \[\["failed", "invoice › applies a credit note to the right lines", "src\/invoice.test.ts:33", .*\]\]$/),
    ]);
    expect(rowsOf(block)[0]).toEqual(["failed", "invoice › applies a credit note to the right lines", "src/invoice.test.ts:33", "AssertionError: expected 120.5 to equal 118"]);
    expect(rowCount(block)).toBe(38);
    expect(checkAnswer(context, pool, block, context.rev).text).toBe(`ok ${context.rev}\nroot: CoreCardV1\nuses: CoreCardV1, CoreTableV1, CoreTextV1`);
  });

  it("states the counts in a fixed head line: tests <counts> (<total>)[, at least]; <shown> rows inline", () => {
    const { context, pool } = contextOf();
    const line = (run: TestRun) => prepareAnswer(context, pool, { kind: "run", run, source, paths }).text.split("\n")[1];
    expect(line(runOf([test({ status: "failed" }), test({}), test({ status: "skipped" })]))).toBe("tests 1 failed, 1 passed, 1 skipped (3); 3 rows inline");
    expect(line(runOf([test({})]))).toBe("tests 1 passed (1); 1 rows inline");
    expect(line({ ...runOf([test({ status: "failed" })]), partial: true })).toBe("tests 1 failed (1), at least; 1 rows inline");
  });

  it("shows at most 50 rows", () => {
    const { context, pool } = contextOf();
    const run = runOf(Array.from({ length: 120 }, (_, i) => test({ name: `t${i}` })));
    const { text } = prepareAnswer(context, pool, { kind: "run", run, source, paths });
    expect(rowCount(blockOf(text))).toBe(50);
    expect(text).toContain('"Showing 50 of 120, failures first."');
    expect(text.split("\n")[1]).toBe("tests 120 passed (120); 50 rows inline");
  });

  it("fits as many rows as the answer's size allows, failures first, and says so", () => {
    const { context, pool } = contextOf();
    const wide = (i: number) => test({ status: "failed", name: `${i} ${"n".repeat(120)}`, file: `/work/acme/${"w".repeat(100)}.ts`, line: 1, message: "m".repeat(200) });
    const run = runOf(Array.from({ length: 60 }, (_, i) => wide(i)));
    const { text } = prepareAnswer(context, pool, { kind: "run", run, source, paths });
    expect(bytesOf(text)).toBeLessThanOrEqual(TOOL_TEXT_MAX);
    const shown = rowCount(blockOf(text));
    expect(shown).toBeGreaterThanOrEqual(15);
    expect(shown).toBeLessThan(50);
    expect(text).toContain(`"Showing ${shown} of 60 failures (60 tests)."`);
    // One more row would not have fitted.
    const row = `, ${JSON.stringify(["failed", "x".repeat(100), "y".repeat(80), "z".repeat(140)])}`;
    expect(bytesOf(text) + bytesOf(row)).toBeGreaterThan(TOOL_TEXT_MAX);
    expect(checkAnswer(context, pool, blockOf(text), context.rev).text.startsWith(`ok ${context.rev}`)).toBe(true);
  });

  it("stays within the answer's size and passes the check with hostile text in every cell", () => {
    const { context, pool } = contextOf();
    const hostile = 'q"uo\\te ] ) ( ,   \u0000 \u001b[31m😀 = root\nsecond';
    const run = runOf(Array.from({ length: 80 }, () => test({ status: "failed", detail: hostile, name: hostile, file: hostile, line: 2, message: hostile.repeat(10) })));
    const { text } = prepareAnswer(context, pool, { kind: "run", run, source: { root: null, path: hostile }, paths });
    expect(bytesOf(text)).toBeLessThanOrEqual(TOOL_TEXT_MAX);
    expect(checkAnswer(context, pool, blockOf(text), context.rev).text.startsWith(`ok ${context.rev}`)).toBe(true);
  });
});

describe("the answer when the report is not shown", () => {
  it("is not an error, and carries a block that says why and names the Source", () => {
    const { context, pool } = contextOf();
    const { text, refused } = prepareAnswer(context, pool, { kind: "reason", reason: "too-large", size: 3.1 * 1024 * 1024, source: { root: "thread storage", path: "reports/huge.json" } });
    expect(refused).toBe(false);
    expect(text).toBe(
      [
        `unavailable ${context.rev} too-large`,
        "Source: thread storage reports/huge.json",
        "Paste this as an openui-lang block so the person sees why:",
        'root = CoreCardV1("Tests", [n1, n2])',
        'n1 = CoreTextV1("The report isn\'t shown: it is 3.1 MiB, over the 2 MiB limit.")',
        'n2 = CoreTextV1("Source: thread storage reports/huge.json")',
      ].join("\n"),
    );
    expect(checkAnswer(context, pool, blockOf(text), context.rev).refused).toBe(false);
  });

  it("names the path as given when it has no root", () => {
    const { context, pool } = contextOf();
    const { text } = prepareAnswer(context, pool, { kind: "reason", reason: "outside-root", source: { root: null, path: "../x.json" } });
    expect(text.split("\n").slice(0, 2)).toEqual([`unavailable ${context.rev} outside-root`, "Source: ../x.json"]);
    expect(text).toContain('n2 = CoreTextV1("Source: ../x.json")');
  });
});

describe("the vocabulary a prepared block needs", () => {
  it("is Card, Text and Table", () => {
    expect([...PREPARE_IDS]).toEqual(["core/card@1", "core/text@1", "core/table@1"]);
    const { pool } = contextOf();
    expect(missingVocabulary(pool)).toEqual([]);
  });

  it("names what is off", () => {
    const { pool } = contextOf({ [componentPath("core/table@1")]: false });
    expect(missingVocabulary(pool)).toEqual(["CoreTableV1 (core/table@1)"]);
  });
});
