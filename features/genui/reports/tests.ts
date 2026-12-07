// The Tests parser: a vitest or jest JSON report (`--reporter=json`) read
// into test rows. Server only, pure: no SDK, no file system.
//
// Adapted from ComicBit/bb-plugin-genui 0.3.2 (d8cac8d), core/test-results.ts,
// under the Apache License 2.0; the licence and the source are in
// features/genui/LICENSE-bb-plugin-genui. Changes from the original:
// - only the vitest/jest JSON path is kept: no plain lists, no JUnit, no
//   grouping, no renderer helpers (ANSI runs, workspace links);
// - the walk is bounded (REPORT_LIMITS): files, assertions, and each failure
//   message before its frames are read;
// - stack frames are read for JavaScript traces only;
// - input is JSON text; a refusal is a typed reason, not a sentence; a
//   boolean is not a status;
// - a case keeps no suite and no captured output.

export type TestStatus = "passed" | "failed" | "skipped";

export interface TestCase {
  readonly name: string;
  readonly status: TestStatus;
  /** The reporter's own word where it says more than the status: "error", "todo", "pending". */
  readonly detail: string | null;
  readonly file: string | null;
  readonly line: number | null;
  readonly ms: number | null;
  readonly message: string | null;
}

export interface TestRun {
  readonly tests: readonly TestCase[];
  readonly counts: Readonly<Record<TestStatus, number>>;
  /** The whole run in ms: the report's wall clock where it has one, else the files' times, else the tests' sum; null when nothing is timed. */
  readonly ms: number | null;
  /** The walk stopped at a bound: the counts are of the tests read. */
  readonly partial: boolean;
}

export type ReportProblem = "invalid-report" | "unsupported-format" | "empty-report";

export type ReportResult = { readonly ok: true; readonly run: TestRun } | { readonly ok: false; readonly reason: ReportProblem };

export const REPORT_LIMITS = Object.freeze({
  /** Files (`testResults` entries) walked. */
  files: 5_000,
  /** Assertions walked, over all files. */
  assertions: 20_000,
  /** A failure message's length, in code points, before its frames are read. */
  messageChars: 4_096,
});

type Fields = Readonly<Record<string, unknown>>;

const fieldsOf = (value: unknown): Fields | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : null);

function str(value: unknown): string | null {
  if (typeof value === "string") return value.trim() === "" ? null : value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(value)) return Number(value);
  return null;
}

function positiveInteger(value: unknown): number | null {
  const n = num(value);
  return n !== null && Number.isSafeInteger(n) && n > 0 ? n : null;
}

const STATUS_WORDS: Readonly<Record<string, readonly [TestStatus, string | null]>> = {
  pass: ["passed", null],
  passed: ["passed", null],
  passing: ["passed", null],
  ok: ["passed", null],
  success: ["passed", null],
  succeeded: ["passed", null],
  successful: ["passed", null],
  xpass: ["passed", "xpass"],
  xpassed: ["passed", "xpass"],
  // jest: a `.only` test, which ran and passed.
  focused: ["passed", null],
  fail: ["failed", null],
  failed: ["failed", null],
  failing: ["failed", null],
  failure: ["failed", null],
  error: ["failed", "error"],
  errored: ["failed", "error"],
  broken: ["failed", "broken"],
  crashed: ["failed", "crashed"],
  timedout: ["failed", "timed out"],
  timeout: ["failed", "timed out"],
  skip: ["skipped", null],
  skipped: ["skipped", null],
  pending: ["skipped", "pending"],
  todo: ["skipped", "todo"],
  disabled: ["skipped", "disabled"],
  ignored: ["skipped", "ignored"],
  excluded: ["skipped", "excluded"],
  xfail: ["skipped", "xfail"],
  xfailed: ["skipped", "xfail"],
};

/** A status word as a status, its detail kept when it says more; null when it is no test status. */
export function testStatus(value: unknown): { readonly status: TestStatus; readonly detail: string | null } | null {
  if (typeof value !== "string") return null;
  const word = value.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (!Object.hasOwn(STATUS_WORDS, word)) return null;
  const [status, detail] = STATUS_WORDS[word]!;
  return { status, detail };
}

/** `text` cut to `max` code points. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

/** An error value as text: a string, a list of them, or `{stack|message}`; cut to REPORT_LIMITS.messageChars. */
function errorText(value: unknown): string | null {
  const text = errorWhole(value);
  return text === null ? null : cut(text, REPORT_LIMITS.messageChars);
}

function errorWhole(value: unknown, depth = 0): string | null {
  if (typeof value === "string") return str(value);
  if (Array.isArray(value) && depth === 0) {
    const parts: string[] = [];
    let length = 0;
    for (const item of value) {
      if (length > REPORT_LIMITS.messageChars) break;
      const part = errorWhole(item, 1);
      if (part === null) continue;
      parts.push(part);
      length += part.length + 2;
    }
    return parts.length === 0 ? null : parts.join("\n\n");
  }
  const error = fieldsOf(value);
  return error === null ? null : (str(error.stack) ?? str(error.message));
}

/** vitest's and jest's JSON reporter: `testResults[]` per file, each with `assertionResults[]`. */
function fromJestReport(report: Fields, testResults: readonly unknown[]): { tests: TestCase[]; ms: number | null; partial: boolean } {
  const tests: TestCase[] = [];
  let earliest = num(report.startTime);
  let latest: number | null = null;
  let fileTime = 0;
  let walked = 0;
  let full = false;
  for (const entry of testResults.slice(0, REPORT_LIMITS.files)) {
    const result = fieldsOf(entry);
    if (result === null) continue;
    const file = str(result.name) ?? str(result.testFilePath);
    const start = num(result.startTime);
    const end = num(result.endTime);
    if (start !== null && end !== null && end >= start) {
      fileTime += end - start;
      earliest = earliest === null ? start : Math.min(earliest, start);
      latest = latest === null ? end : Math.max(latest, end);
    }
    const assertions = Array.isArray(result.assertionResults) ? result.assertionResults : [];
    let failed = false;
    for (const entry of assertions) {
      if (walked === REPORT_LIMITS.assertions) {
        full = true;
        break;
      }
      walked++;
      const assertion = fieldsOf(entry);
      if (assertion === null) continue;
      const status = testStatus(assertion.status);
      const title = str(assertion.title);
      const ancestors = Array.isArray(assertion.ancestorTitles) ? assertion.ancestorTitles.map(str).filter((t) => t !== null) : [];
      const name = title !== null && ancestors.length > 0 ? [...ancestors, title].join(" › ") : (title ?? str(assertion.fullName));
      if (status === null || name === null) continue;
      failed ||= status.status === "failed";
      tests.push({
        name,
        status: status.status,
        detail: status.detail,
        file,
        line: positiveInteger(fieldsOf(assertion.location)?.line),
        ms: num(assertion.duration),
        message: errorText(assertion.failureMessages) ?? errorText(assertion.failureDetails),
      });
    }
    // A file that failed to load (syntax error, failing hook) has a message and no failed test to carry it.
    const message = str(result.message) ?? str(result.failureMessage);
    if (!failed && message !== null && (result.status === "failed" || assertions.length === 0)) {
      tests.push({ name: "(the file failed to run)", status: "failed", detail: null, file, line: null, ms: null, message: cut(message, REPORT_LIMITS.messageChars) });
    }
    if (full) break;
  }
  const wall = earliest !== null && latest !== null && latest >= earliest ? latest - earliest : null;
  return { tests, ms: wall ?? (fileTime > 0 ? fileTime : null), partial: full || testResults.length > REPORT_LIMITS.files };
}

/** The run a report's JSON text describes, failures located by their stack where the report gives no line. */
export function readTestReport(text: string): ReportResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: "invalid-report" };
  }
  const report = fieldsOf(value);
  if (report === null || !Array.isArray(report.testResults)) return { ok: false, reason: "unsupported-format" };
  const { tests, ms, partial } = fromJestReport(report, report.testResults);
  if (tests.length === 0) return { ok: false, reason: "empty-report" };
  const located = tests.map(locate);
  const counts = { passed: 0, failed: 0, skipped: 0 };
  let sum = 0;
  let timed = false;
  for (const test of located) {
    counts[test.status]++;
    if (test.ms !== null) {
      sum += test.ms;
      timed = true;
    }
  }
  return { ok: true, run: { tests: located, counts, ms: ms ?? (timed ? sum : null), partial } };
}

/** A failure without a line takes it from its first app frame in the test's file (or any app frame when the test names no file). */
function locate(test: TestCase): TestCase {
  if (test.status !== "failed" || test.line !== null || test.message === null) return test;
  const frame = firstAppFrame(stripAnsi(test.message).split("\n"));
  if (frame === null) return test;
  if (test.file === null) return { ...test, file: frame.path, line: frame.line };
  return samePath(test.file, frame.path) ? { ...test, line: frame.line } : test;
}

function samePath(a: string, b: string): boolean {
  const x = a.replace(/^file:\/\//, "").replace(/^\.\//, "");
  const y = b.replace(/^file:\/\//, "").replace(/^\.\//, "");
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

/** "3 failed, 45 passed, 2 skipped": failures first, zero counts left out, "no tests" when empty. */
export function countsText(counts: Readonly<Record<TestStatus, number>>): string {
  const parts = (["failed", "passed", "skipped"] as const).filter((status) => counts[status] > 0).map((status) => `${counts[status]} ${status}`);
  return parts.length === 0 ? "no tests" : parts.join(", ");
}

/** `0.4 ms`, `12 ms`, `1.24 s`, `14.2 s`, `2m 05s`, `1h 02m`. */
export function formatDuration(ms: number): string {
  if (ms < 1) return ms <= 0 ? "0 ms" : `${Math.round(ms * 10) / 10} ms`;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(2)} s`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = String(seconds % 60).padStart(2, "0");
  return hours > 0 ? `${hours}h ${String(minutes).padStart(2, "0")}m` : `${minutes}m ${rest}s`;
}

// ---------------------------------------------------------------------------
// ANSI escapes and stack frames

/** CSI sequences (colours, cursor moves, erases), OSC sequences (titles, links) and lone two-byte escapes. */
const ESCAPE = /(?:\x1b\[|\x9b)([0-?]*)[ -/]*([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-Z\\-_]?/g;

export function stripAnsi(text: string): string {
  return text.includes("\x1b") || text.includes("\x9b") ? text.replace(ESCAPE, "") : text;
}

interface StackFrame {
  /** As the trace wrote it (absolute, relative or `file://`). */
  readonly path: string;
  readonly line: number;
  /** Not a dependency, the runtime or the test runner: the code under test or the test itself. */
  readonly app: boolean;
}

const JS_EXTENSIONS = "[cm]?[jt]sx?|vue|svelte|astro";

const FRAME_PATTERNS: readonly RegExp[] = [
  // V8 `at fn (path:1:2)` / `at path:1:2`; vitest's ` ❯ path:1:2`
  new RegExp(`^\\s*(?:at|❯)\\s+(?:.*?\\s\\(|.*?\\s)?((?:file:\\/\\/)?[^\\s()]+?\\.(?:${JS_EXTENSIONS})):(\\d+)(?::(\\d+))?\\)?\\s*$`),
  // Firefox and Safari `fn@/abs/a.js:1:2` / `fn@file:///abs/a.js:1:2`
  new RegExp(`^\\s*[^\\s@]*@((?:file:\\/\\/)?\\/[^\\s@]*?\\.(?:${JS_EXTENSIONS})):(\\d+)(?::(\\d+))?\\s*$`),
];

const LIBRARY_PATH = /node_modules\/|^node:|^internal\/|\(internal\/|<anonymous>/;

/** The frame a line of a trace names, or null. */
function stackFrame(line: string): StackFrame | null {
  const match = FRAME_PATTERNS.reduce<RegExpExecArray | null>((found, pattern) => found ?? pattern.exec(line), null);
  if (match === null) return null;
  const lineNumber = Number(match[2]);
  if (!Number.isSafeInteger(lineNumber) || lineNumber < 1) return null;
  const path = match[1]!;
  return { path, line: lineNumber, app: !LIBRARY_PATH.test(path) };
}

/** The first frame in `lines` that is the code under test (not a dependency or the runner). */
function firstAppFrame(lines: readonly string[]): StackFrame | null {
  for (const line of lines) {
    const frame = stackFrame(line);
    if (frame?.app) return frame;
  }
  return null;
}
