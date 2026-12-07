// A test run as the Table's rows and the card's texts: failures first, every
// cell cut to fit the Core Table contract, paths shown inside their root.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CORE_PACK } from "../engine";
import type { Prop } from "../schema";
import { validateProps } from "../signature";
import { captionText, COLUMNS, cutUnits, reasonText, ROW_LIMITS, summaryText, tableRows, wherePath } from "./rows";
import { readTestReport, type TestCase, type TestRun } from "./tests";

const FIXTURE = readFileSync(new URL("./tests.fixture.json", import.meta.url), "utf8");
const run = (): TestRun => {
  const result = readTestReport(FIXTURE);
  if (!result.ok) throw new Error(result.reason);
  return result.run;
};
const paths = { rootPath: "/work/acme", reportDir: "/work/acme/out" };

const test = (overrides: Partial<TestCase>): TestCase => ({ name: "t", status: "passed", detail: null, file: null, line: null, ms: null, message: null, ...overrides });
const runOf = (tests: TestCase[], partial = false): TestRun => {
  const counts = { passed: 0, failed: 0, skipped: 0 };
  for (const t of tests) counts[t.status]++;
  return { tests, counts, ms: null, partial };
};

const tableProps = CORE_PACK.components!.find((c) => c.id === "core/table@1")!.props as readonly Prop[];
const checkProps = (values: Record<string, unknown>) => validateProps(tableProps, values, "");

describe("the Tests table's rows", () => {
  it("puts failures first, then skipped, then passed, each in report order", () => {
    const rows = tableRows(run(), paths);
    expect(rows).toHaveLength(38);
    expect(rows.map((r) => r[0]!.split(" ")[0])).toEqual([...Array(4).fill("failed"), ...Array(2).fill("skipped"), ...Array(32).fill("passed")]);
    expect(rows[0]![1]).toBe("invoice › applies a credit note to the right lines");
    expect(rows[3]![1]).toBe("(the file failed to run)");
  });

  it("shows where a test is, relative to the root, else to the report's folder, else by its last two parts", () => {
    expect(wherePath("/work/acme/src/a.test.ts", 12, paths)).toBe("src/a.test.ts:12");
    expect(wherePath("/elsewhere/out/b.test.ts", null, { rootPath: "/srv/w", reportDir: "/elsewhere/out" })).toBe("b.test.ts");
    expect(wherePath("/very/deep/tree/of/c.test.ts", 3, paths)).toBe("of/c.test.ts:3");
    expect(wherePath("file:///work/acme/src/d.test.ts", null, paths)).toBe("src/d.test.ts");
    expect(wherePath("src\\e.test.ts", 4, paths)).toBe("src/e.test.ts:4");
    expect(wherePath(null, null, paths)).toBe("");
  });

  it("writes the status with its detail word, and the first line of the message, colours stripped", () => {
    const rows = tableRows(run(), paths);
    const credit = rows.find((r) => r[1]!.endsWith("credit note to the right lines"))!;
    expect(credit).toEqual(["failed", "invoice › applies a credit note to the right lines", "src/invoice.test.ts:33", "AssertionError: expected 120.5 to equal 118"]);
    expect(rows.find((r) => r[1]!.endsWith("merges two drafts for the same customer"))![0]).toBe("skipped (todo)");
    expect(rows.find((r) => r[0] === "passed")![3]).toBe("");
    const quoted = rows.find((r) => r[1]!.includes("reverse charge"))!;
    expect(quoted[1]).toBe('tax › reverse charge › names "reverse charge" on the line, not C:\\notes');
    expect(quoted[3]).toBe('Error: expected the line note to be "Reverse charge"');
  });

  it("cuts every cell to its column's length, with an ellipsis", () => {
    const long = tableRows(run(), paths).find((r) => r[1]!.startsWith("csv export › a very long"))!;
    expect(Array.from(long[1]!)).toHaveLength(ROW_LIMITS.test);
    expect(long[1]!.endsWith("…")).toBe(true);
    const rows = tableRows(runOf([test({ status: "failed", detail: "x".repeat(40), name: "n".repeat(300), file: `/work/acme/${"d/".repeat(80)}f.ts`, message: "m".repeat(400) })]), paths);
    expect(rows[0]!.map((cell) => Array.from(cell).length)).toEqual([ROW_LIMITS.status, ROW_LIMITS.test, ROW_LIMITS.where, ROW_LIMITS.message]);
    // A long Where keeps its end (the file and line), a long Test or Message its start.
    expect(rows[0]![2]).toBe(`…${"/d".repeat(37)}/f.ts`);
    expect(rows[0]![1]).toBe(`${"n".repeat(ROW_LIMITS.test - 1)}…`);
    expect(rows[0]![3]!.startsWith("m") && rows[0]![3]!.endsWith("…")).toBe(true);
  });

  it("keeps every cell within the contract's limit in UTF-16 units, astral characters included", () => {
    const astral = "😀".repeat(300);
    const rows = tableRows(runOf([test({ status: "failed", name: astral, message: astral, file: `/work/acme/${astral}.ts` })]), paths);
    for (const cell of rows[0]!) expect(cell.length).toBeLessThanOrEqual(200);
    expect(cutUnits("😀😀😀", 5)).toBe("😀😀…");
    expect(cutUnits("abc", 3)).toBe("abc");
  });

  it("are rows the Core Table contract accepts, with its columns", () => {
    const rows = tableRows(run(), paths);
    expect(checkProps({ columns: [...COLUMNS], rows, caption: captionText(rows.length, run()) })).toEqual([]);
    const astral = "😀".repeat(300);
    const hostile = tableRows(runOf([test({ status: "failed", detail: astral, name: astral, message: `${astral}\n${astral}`, file: astral })]), paths);
    expect(checkProps({ columns: [...COLUMNS], rows: hostile, caption: captionText(1, runOf([test({})], true)) })).toEqual([]);
  });
});

describe("the Tests card's texts", () => {
  it("sums the run up, failures first, with its time", () => {
    expect(summaryText(run())).toBe("4 failed, 32 passed, 2 skipped of 38, in 325 ms.");
    expect(summaryText(runOf([test({})]))).toBe("1 passed of 1.");
    expect(summaryText(runOf([test({})], true))).toBe("At least 1 passed of 1: the report was longer than was read.");
  });

  it("says how many rows are shown, and when failures alone overflow", () => {
    expect(captionText(38, run())).toBe("Showing 38 of 38, failures first.");
    expect(captionText(3, run())).toBe("Showing 3 of 4 failures (38 tests).");
    expect(captionText(4, run())).toBe("Showing 4 of 38, failures first.");
    expect(captionText(1, runOf([test({})], true))).toBe("Showing 1 of 1 read, failures first.");
  });

  it.each([
    ["not-found", undefined, "The report isn't shown: there's no report at this path."],
    ["not-a-file", undefined, "The report isn't shown: this path isn't a file."],
    ["outside-root", undefined, "The report isn't shown: this path is outside the thread's storage and workspace."],
    ["unknown-environment", undefined, "The report isn't shown: this thread has no workspace that can be read now."],
    ["root-unavailable", undefined, "The report isn't shown: the thread's storage can't be read now."],
    ["host-unavailable", undefined, "The report isn't shown: the machine that holds this file can't be reached."],
    ["too-large", 3.1 * 1024 * 1024, "The report isn't shown: it is 3.1 MiB, over the 2 MiB limit."],
    ["too-large", undefined, "The report isn't shown: it is over the 2 MiB limit."],
    ["not-text", undefined, "The report isn't shown: it isn't a text file."],
    ["invalid-report", undefined, "The report isn't shown: it isn't valid JSON."],
    ["unsupported-format", undefined, "The report isn't shown: it isn't a vitest or jest JSON report."],
    ["empty-report", undefined, "The report isn't shown: it has no tests."],
    ["read-failed", undefined, "The report isn't shown: it couldn't be read."],
  ] as const)("says why for %s", (reason, size, text) => {
    expect(reasonText(reason, size)).toBe(text);
  });
});
