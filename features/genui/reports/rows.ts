// A test run as what the Tests card shows: the Table's rows, failures first,
// each cell cut to fit the Core Table contract (core/table@1: cells of at
// most 200 UTF-16 units), and the texts around them. Server only, pure.
import {
  experimental_getRelativeHostPath as getRelativeHostPath,
  experimental_normalizeHostPath as normalizeHostPath,
} from "@get-bb/plugin-sdk";
import { REPORT_MAX_BYTES, type ReadReason } from "./source";
import { countsText, formatDuration, stripAnsi, type ReportProblem, type TestCase, type TestRun, type TestStatus } from "./tests";

export const COLUMNS = Object.freeze(["Status", "Test", "Where", "Message"] as const);

/** Rows at most, and each column's length in code points. */
export const ROW_LIMITS = Object.freeze({ rows: 50, status: 20, test: 100, where: 80, message: 140 });

/** The Core Table's cell limit, which counts UTF-16 units. */
const CELL_UNITS = 200;

const ELLIPSIS = "…";

/** `text` cut to at most `max` UTF-16 units on a code point, ending with an ellipsis when cut. */
export function cutUnits(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = "";
  for (const char of text) {
    if (out.length + char.length > max - ELLIPSIS.length) break;
    out += char;
  }
  return out + ELLIPSIS;
}

/** `text` cut to `max` code points from the end (`left` keeps the end), then to the cell limit. */
function cell(text: string, max: number, left = false): string {
  const chars = Array.from(text);
  let cut = text;
  if (chars.length > max) cut = left ? ELLIPSIS + chars.slice(chars.length - max + 1).join("") : chars.slice(0, max - 1).join("") + ELLIPSIS;
  return cutUnits(cut, CELL_UNITS);
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Where a test is: its file relative to the root, else to the report's folder, else its last two parts; then `:line`. */
export function wherePath(file: string | null, line: number | null, at: { rootPath: string; reportDir: string }): string {
  if (file === null) return "";
  const plain = file.startsWith("file://") ? decoded(file.slice("file://".length)) : file;
  let shown: string;
  if (normalizeHostPath(plain) === null) shown = plain.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  else {
    const relative = getRelativeHostPath({ rootPath: at.rootPath, candidatePath: plain }) ?? getRelativeHostPath({ rootPath: at.reportDir, candidatePath: plain });
    shown = relative !== null && relative !== "" ? relative.replace(/\\/g, "/") : plain.split(/[\\/]/).filter((part) => part !== "").slice(-2).join("/");
  }
  return line === null ? shown : `${shown}:${line}`;
}

const ORDER: readonly TestStatus[] = ["failed", "skipped", "passed"];

const firstLine = (message: string | null): string =>
  message === null ? "" : (stripAnsi(message).split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "");

/** Every test as a row, failures first, then skipped, then passed, each group in report order. */
export function tableRows(run: TestRun, at: { rootPath: string; reportDir: string }): string[][] {
  const row = (test: TestCase): string[] => [
    cell(test.detail === null ? test.status : `${test.status} (${test.detail})`, ROW_LIMITS.status),
    cell(test.name, ROW_LIMITS.test),
    cell(wherePath(test.file, test.line, at), ROW_LIMITS.where, true),
    cell(firstLine(test.message), ROW_LIMITS.message),
  ];
  return ORDER.flatMap((status) => run.tests.filter((test) => test.status === status).map(row));
}

/** "3 failed, 34 passed, 2 skipped of 39, in 4.20 s." */
export function summaryText(run: TestRun): string {
  const time = run.ms === null ? "" : `, in ${formatDuration(run.ms)}`;
  const counts = `${countsText(run.counts)} of ${run.tests.length}${time}`;
  return run.partial ? `At least ${counts}: the report was longer than was read.` : `${counts}.`;
}

/** The Table's caption for `shown` of the run's rows. */
export function captionText(shown: number, run: TestRun): string {
  const failed = run.counts.failed;
  if (shown < failed) return `Showing ${shown} of ${failed} failures (${run.tests.length} tests).`;
  return `Showing ${shown} of ${run.tests.length}${run.partial ? " read" : ""}, failures first.`;
}

export type ReportReason = ReadReason | ReportProblem;

const WHY: Readonly<Record<Exclude<ReportReason, "too-large">, string>> = {
  "not-found": "there's no report at this path",
  "not-a-file": "this path isn't a file",
  "outside-root": "this path is outside the thread's storage and workspace",
  "unknown-environment": "this thread has no workspace that can be read now",
  "root-unavailable": "the thread's storage can't be read now",
  "host-unavailable": "the machine that holds this file can't be reached",
  "not-text": "it isn't a text file",
  "invalid-report": "it isn't valid JSON",
  "unsupported-format": "it isn't a vitest or jest JSON report",
  "empty-report": "it has no tests",
  "read-failed": "it couldn't be read",
};

const MIB = 1024 * 1024;

/** What the reader is told when the report is not shown. */
export function reasonText(reason: ReportReason, size?: number): string {
  const limit = `${REPORT_MAX_BYTES / MIB} MiB`;
  const why = reason !== "too-large" ? WHY[reason] : size === undefined ? `it is over the ${limit} limit` : `it is ${(size / MIB).toFixed(1)} MiB, over the ${limit} limit`;
  return `The report isn't shown: ${why}.`;
}
