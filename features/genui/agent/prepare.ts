// What `genui_prepare` answers. Server only.
//
// A run becomes a Card holding a summary Text and a Table with the rows
// inline (failures first) and the Source in its footer. The rows are their
// own statement, last, which the Table takes by name:
//
//   n2 = CoreTableV1(["Status", "Test", "Where", "Message"], rows, "Showing …", n3)
//   rows = [["failed", …], …]
//
// so a reply that composes other components lifts that one line unchanged; a report that is not
// shown becomes a Card holding the reason and the Source. Both are written by
// the example writer with Core's callable aliases, so strings are escaped as
// every other written block is, and the fence they make has nothing to
// request. The rows are as many as fit: at most ROW_LIMITS.rows, and no more
// than keep the whole answer within TOOL_TEXT_MAX. The block is checked as
// `genui_check` would before it is given.
import { captionText, COLUMNS, reasonText, ROW_LIMITS, summaryText, tableRows, type ReportReason } from "../reports/rows";
import { sourceText, type ReportSource } from "../reports/source";
import { countsText, type TestRun } from "../reports/tests";
import type { Example } from "../schema";
import { check } from "./check";
import type { AgentContext } from "./context";
import { callableLookup, findEntry, writeExample } from "./examples";
import type { PoolEntry } from "./pool";
import { answer, bytesOf, refusal, TOOL_TEXT_MAX, type ToolAnswer } from "./text";

/** The components a prepared block is written with. */
export const PREPARE_IDS = Object.freeze(["core/card@1", "core/text@1", "core/table@1"] as const);

const TITLE = "Tests";

export type PrepareOutcome =
  | { kind: "run"; run: TestRun; source: ReportSource; paths: { rootPath: string; reportDir: string } }
  | { kind: "reason"; reason: ReportReason; source: ReportSource; size?: number };

/** The components a prepared block needs that are not callable now, as `Alias (id)`. */
export function missingVocabulary(pool: readonly PoolEntry[]): string[] {
  return PREPARE_IDS.flatMap((id) => {
    const entry = findEntry(pool, id);
    if (entry?.kind === "callable") return [];
    return [entry === undefined ? id : `${entry.alias} (${entry.id})`];
  });
}

const text = (value: string) => ({ use: "core/text@1", props: { value } });

/** The block for `props` of a Card, or null when it cannot be written. */
function write(pool: readonly PoolEntry[], props: Record<string, unknown>): string | null {
  const card = findEntry(pool, "core/card@1");
  if (card?.kind !== "callable") return null;
  const written = writeExample(card.descriptor, { title: TITLE, props } as Example, callableLookup(pool));
  return written.ok ? written.source : null;
}

/** Stands for the rows while the block is written; the Table's call names `rows` in its place. */
const ROWS_MARK = "\u0000rows\u0000";

/** The written block with the Table taking `rows` by name, and `rows = [...]` as its last statement. */
function withRows(block: string | null, rows: readonly (readonly string[])[]): string | null {
  if (block === null) return null;
  const mark = JSON.stringify(ROWS_MARK);
  const lines = block.split("\n");
  // The mark is the Table's rows argument: in the one line that calls the Table, before any cell is written.
  const at = lines.findIndex((line) => line.includes(mark));
  if (at < 0) return null;
  lines[at] = lines[at]!.replace(mark, "rows");
  lines.push(`rows = [${rows.map((row) => `[${row.map((cell) => JSON.stringify(cell)).join(", ")}]`).join(", ")}]`);
  return lines.join("\n");
}

const VOCABULARY_NOTE = "A prepared block is written with these components; turn them on to prepare one.";

/** The check `genui_check` makes, on a block this tool wrote: anything but ok is a refusal. */
function checked(context: AgentContext, pool: readonly PoolEntry[], head: string[], block: string | null): ToolAnswer {
  if (block === null) return refusal(`vocabulary-missing\n${missingVocabulary(pool).join(", ")}\n${VOCABULARY_NOTE}`);
  const result = check(context, pool, block, context.rev);
  if (result.kind === "unavailable") return refusal(`unavailable ${result.code}\n${result.message} A fence would show its source instead.`);
  if (result.kind !== "ok") return refusal("internal-check\nThe prepared block did not pass the check. This is a bug in genui_prepare; nothing was shown.");
  return answer([...head, block].join("\n"));
}

/** What `genui_prepare` answers for `outcome`. */
export function prepareAnswer(context: AgentContext, pool: readonly PoolEntry[], outcome: PrepareOutcome): ToolAnswer {
  const sourceLine = `Source: ${sourceText(outcome.source)}`;
  if (outcome.kind === "reason") {
    const head = [`unavailable ${context.rev} ${outcome.reason}`, sourceLine, "Paste this as an openui-lang block so the person sees why:"];
    return checked(context, pool, head, write(pool, { title: TITLE, children: [text(reasonText(outcome.reason, outcome.size)), text(sourceLine)] }));
  }

  const { run } = outcome;
  const rows = tableRows(run, outcome.paths);
  const compose = (shown: number) => {
    const head = [
      `ok ${context.rev}`,
      `tests ${countsText(run.counts)} (${run.tests.length})${run.partial ? ", at least" : ""}; ${shown} rows inline`,
      sourceLine,
      "Paste this as an openui-lang block, editing only the text:",
    ];
    const table = { use: "core/table@1", props: { columns: [...COLUMNS], rows: ROWS_MARK, caption: captionText(shown, run), footer: text(sourceLine) } };
    const block = withRows(write(pool, { title: TITLE, children: [text(summaryText(run)), table] }), rows.slice(0, shown));
    return { head, block, bytes: block === null ? 0 : bytesOf([...head, block].join("\n")) };
  };

  // The rows that fit: an estimate from each row's written size, then fewer until the answer does.
  const empty = compose(0);
  if (empty.block === null) return checked(context, pool, empty.head, null);
  let budget = TOOL_TEXT_MAX - empty.bytes - 16;
  let shown = 0;
  for (const row of rows.slice(0, ROW_LIMITS.rows)) {
    const size = bytesOf(`[${row.map((cell) => JSON.stringify(cell)).join(", ")}]`) + 2;
    if (size > budget) break;
    budget -= size;
    shown++;
  }
  let composed = compose(shown);
  // A guard, not reached today: past the rows' own bytes (each counted with a separator, so over by 2),
  // the answer grows by at most 6 from `shown = 0`: 2 digits in the head's count, 2 in the caption's,
  // and 2 when the caption switches from "of f failures (t tests)" to "of t read, failures first".
  // The 16 reserved above cover that; the guard keeps the answer within TOOL_TEXT_MAX if a caption grows.
  while (composed.bytes > TOOL_TEXT_MAX && shown > 0) composed = compose(--shown);
  // And more while they still fit (the estimate reserves room for the caption's digits).
  while (shown < Math.min(rows.length, ROW_LIMITS.rows)) {
    const next = compose(shown + 1);
    if (next.bytes > TOOL_TEXT_MAX) break;
    composed = next;
    shown++;
  }
  return checked(context, pool, composed.head, composed.block);
}
