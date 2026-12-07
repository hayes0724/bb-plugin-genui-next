// The Tests parser: a vitest or jest JSON report read into bounded test rows.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { countsText, formatDuration, readTestReport, REPORT_LIMITS, stripAnsi, testStatus, type TestRun } from "./tests";

const FIXTURE = readFileSync(new URL("./tests.fixture.json", import.meta.url), "utf8");

const runOf = (text: string): TestRun => {
  const result = readTestReport(text);
  if (!result.ok) throw new Error(`not read: ${result.reason}`);
  return result.run;
};

const report = (files: unknown[]) => JSON.stringify({ testResults: files });
const file = (name: string, assertions: unknown[], extra: Record<string, unknown> = {}) => ({ name, assertionResults: assertions, ...extra });
const assertion = (title: string, status: string, extra: Record<string, unknown> = {}) => ({ title, status, ancestorTitles: [], ...extra });

describe("reading a vitest or jest JSON report", () => {
  it("reads the fixture: every test, a row for the file that failed to load, counts and the wall clock", () => {
    const run = runOf(FIXTURE);
    expect(run.tests).toHaveLength(38);
    expect(run.counts).toEqual({ failed: 4, passed: 32, skipped: 2 });
    expect(run.partial).toBe(false);
    const parsed = JSON.parse(FIXTURE) as { startTime: number; testResults: Array<{ endTime: number }> };
    expect(run.ms).toBe(Math.max(...parsed.testResults.map((f) => f.endTime)) - parsed.startTime);
  });

  it("joins describe blocks and the title with ›, and keeps the file and line", () => {
    const run = runOf(FIXTURE);
    const test = run.tests.find((t) => t.name.endsWith("rounds half to even at two places"))!;
    expect(test).toMatchObject({ name: "money › rounding › rounds half to even at two places", status: "passed", file: "/work/acme/src/money.test.ts", line: 22, ms: 0.6, message: null });
  });

  it("keeps the detail word where it says more than the status", () => {
    const run = runOf(FIXTURE);
    expect(run.tests.find((t) => t.name.endsWith("merges two drafts for the same customer"))).toMatchObject({ status: "skipped", detail: "todo" });
    expect(run.tests.find((t) => t.name.endsWith("follows the customer's own payment terms"))).toMatchObject({ status: "skipped", detail: null });
  });

  it("gives a file that failed to load one failed row carrying its message", () => {
    const run = runOf(FIXTURE);
    const row = run.tests.find((t) => t.file === "/work/acme/src/api/client.test.ts")!;
    expect(row).toMatchObject({ name: "(the file failed to run)", status: "failed", line: null });
    expect(row.message).toContain("Failed to load url ./retry");
  });

  it("does not add that row when a failed test already carries the file's failure", () => {
    const run = runOf(report([file("/a.test.ts", [assertion("x", "failed", { failureMessages: ["boom"] })], { status: "failed", message: "boom" })]));
    expect(run.tests.map((t) => t.name)).toEqual(["x"]);
  });

  it("locates a failure without a line from its first app frame in the test's own file, past library frames", () => {
    const run = runOf(FIXTURE);
    const test = run.tests.find((t) => t.name.endsWith("applies a credit note to the right lines"))!;
    expect(test).toMatchObject({ status: "failed", file: "/work/acme/src/invoice.test.ts", line: 33 });
    expect(test.message).toContain("\u001b[31m");
  });

  it("leaves a failure unlocated when its frames name another file", () => {
    const message = "Error: x\n    at /a/other.ts:9:1";
    const run = runOf(report([file("/a/own.test.ts", [assertion("t", "failed", { failureMessages: [message] })])]));
    expect(run.tests[0]).toMatchObject({ file: "/a/own.test.ts", line: null });
  });

  it("joins several failure messages, and reads failureDetails when there are none", () => {
    const run = runOf(report([file("/a.test.ts", [
      assertion("two", "failed", { failureMessages: ["one", "two"] }),
      assertion("details", "failed", { failureMessages: [], failureDetails: [{ message: "from details" }] }),
    ])]));
    expect(run.tests.map((t) => t.message)).toEqual(["one\n\ntwo", "from details"]);
  });

  it("cuts each failure message before reading its frames", () => {
    const long = `${"x".repeat(REPORT_LIMITS.messageChars + 50)}\n    at /a.test.ts:3:1`;
    const run = runOf(report([file("/a.test.ts", [assertion("t", "failed", { failureMessages: [long] })])]));
    expect(Array.from(run.tests[0]!.message!).length).toBeLessThanOrEqual(REPORT_LIMITS.messageChars);
    expect(run.tests[0]!.line).toBeNull();
  });

  it("skips assertions with no title or no test status", () => {
    const run = runOf(report([file("/a.test.ts", [assertion("ok", "passed"), { status: "passed" }, assertion("odd", "sideways"), "nope", null])]));
    expect(run.tests.map((t) => t.name)).toEqual(["ok"]);
  });

  it("walks at most REPORT_LIMITS.files files and says the run is partial", () => {
    const files = Array.from({ length: REPORT_LIMITS.files + 1 }, (_, i) => file(`/f${i}.test.ts`, [assertion(`t${i}`, "passed")]));
    const run = runOf(report(files));
    expect(run.tests).toHaveLength(REPORT_LIMITS.files);
    expect(run.partial).toBe(true);
    const exact = runOf(report(files.slice(0, REPORT_LIMITS.files)));
    expect(exact.partial).toBe(false);
  });

  it("walks at most REPORT_LIMITS.assertions assertions and says the run is partial", () => {
    const assertions = Array.from({ length: REPORT_LIMITS.assertions + 1 }, (_, i) => assertion(`t${i}`, "passed"));
    const run = runOf(report([file("/a.test.ts", assertions)]));
    expect(run.tests).toHaveLength(REPORT_LIMITS.assertions);
    expect(run.partial).toBe(true);
    expect(runOf(report([file("/a.test.ts", assertions.slice(0, REPORT_LIMITS.assertions))])).partial).toBe(false);
  });

  it("refuses what it cannot read, by reason", () => {
    expect(readTestReport("{not json")).toEqual({ ok: false, reason: "invalid-report" });
    expect(readTestReport("[]")).toEqual({ ok: false, reason: "unsupported-format" });
    expect(readTestReport('{"tests": []}')).toEqual({ ok: false, reason: "unsupported-format" });
    expect(readTestReport('{"testResults": {}}')).toEqual({ ok: false, reason: "unsupported-format" });
    expect(readTestReport("null")).toEqual({ ok: false, reason: "unsupported-format" });
    expect(readTestReport(report([]))).toEqual({ ok: false, reason: "empty-report" });
    expect(readTestReport(report([file("/a.test.ts", [{ status: "passed" }])]))).toEqual({ ok: false, reason: "empty-report" });
  });
});

describe("the parser's pieces", () => {
  it.each([
    ["passed", "passed", null],
    ["pass", "passed", null],
    ["failed", "failed", null],
    ["error", "failed", "error"],
    ["timed_out", "failed", "timed out"],
    ["skipped", "skipped", null],
    ["pending", "skipped", "pending"],
    ["todo", "skipped", "todo"],
    ["disabled", "skipped", "disabled"],
    ["focused", "passed", null],
    [" Failed ", "failed", null],
  ])("reads the status word %j", (word, status, detail) => {
    expect(testStatus(word)).toEqual({ status, detail });
  });

  it("reads no status from other words, or from a word Object has", () => {
    for (const word of ["sideways", "constructor", "toString", "", 3]) expect(testStatus(word)).toBeNull();
  });

  it("strips colour, cursor and title escapes", () => {
    expect(stripAnsi("\u001b[31mred\u001b[39m \u001b[2Kline \u001b]0;title\u0007end")).toBe("red line end");
    expect(stripAnsi("plain")).toBe("plain");
  });

  it("writes counts failures first, leaving out zeros", () => {
    expect(countsText({ failed: 3, passed: 34, skipped: 2 })).toBe("3 failed, 34 passed, 2 skipped");
    expect(countsText({ failed: 0, passed: 5, skipped: 0 })).toBe("5 passed");
    expect(countsText({ failed: 0, passed: 0, skipped: 0 })).toBe("no tests");
  });

  it.each([
    [0, "0 ms"],
    [0.44, "0.4 ms"],
    [12.4, "12 ms"],
    [1_240, "1.24 s"],
    [14_210, "14.2 s"],
    [125_000, "2m 05s"],
    [3_725_000, "1h 02m"],
  ])("writes %d ms as %s", (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});
