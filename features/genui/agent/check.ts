// `genui_check`: would a fence render this source, against the component
// list `rev` names? Server only. The steps, in order:
//
// 1. Stale: `rev` does not carry the current token's hash. Refused with the current one;
//    no diagnostics, since the source was written against another list.
// 2. Status: generative UI is off, or the list has an issue (`too_large`).
//    Refused: a fence would show the source.
// 3. The fence's own pre-pass, on the server vocabulary. Its refusals are
//    the diagnostics, placed by line and column: the scanner's carry their
//    own; a call lang-core names goes to that call; a name otherwise to its
//    first use (in its statement, when it has one); a statement's error to
//    that statement. A child in a slot that does not take it is one of them:
//    the fence refuses it too.
// 4. Beyond the fence: a call to a stand-in (the fence would show a note
//    there).
//
// A check that finds problems is an answer, not a refusal: the agent fixes
// the source.
import { scanFence, type ScannedStatement } from "../fence-scan";
import { prepass, type PrepassDiagnostic } from "../fence/prepass";
import { compileSignature } from "../signature";
import { eachElement } from "../fence/vocabulary";
import { sameRevision, type AgentContext } from "./context";
import { didYouMean, suggestionsFor, type PoolEntry } from "./pool";
import { answer, bytesOf, cutBytes, oneLine, refusal, ROW_MAX, TOOL_TEXT_MAX, type ToolAnswer } from "./text";

export const SOURCE_MAX = 32_768;
export const REV_MAX = 64;

/** One problem; line 0 is the whole block. */
export interface CheckDiagnostic {
  line: number;
  column: number;
  message: string;
  /** `stand-in`: the rule beyond the fence; `slot`: the fence's slot rule. */
  rule?: "stand-in" | "slot";
}

export type CheckResult =
  | { kind: "stale" }
  | { kind: "unavailable"; code: string; message: string }
  | { kind: "ok"; root: string; uses: string[] }
  | { kind: "diagnostics"; diagnostics: CheckDiagnostic[] };

interface Position {
  line: number;
  column: number;
}

/** Places names and statements in the scanned source. */
function placer(statements: readonly ScannedStatement[]) {
  const byName = new Map(statements.map((s) => [s.name, s]));
  return (name: string | undefined, given: string | undefined, componentId?: string): Position => {
    // lang-core names a call `statement` when it is the statement's value,
    // and `statement.k` for the k-th call inside it otherwise, in source
    // order. Statement names have no dot, so the prefix is the statement.
    const statement = componentId === undefined ? given : componentId.split(".")[0];
    if (statement !== undefined) {
      const scanned = byName.get(statement);
      if (scanned === undefined) return { line: 1, column: 1 };
      if (componentId !== undefined) {
        const k = componentId === statement ? -1 : Number(componentId.slice(statement.length + 1));
        const index = scanned.called ? k + 1 : k;
        const call = Number.isInteger(index) && index >= 0 ? scanned.calls[index] : undefined;
        if (call !== undefined && call.type === name) return call;
      }
      const call = name === undefined ? undefined : scanned.calls.find((c) => c.type === name);
      return call ?? { line: scanned.line, column: scanned.column };
    }
    if (name !== undefined) {
      let first: Position | undefined;
      for (const s of statements) {
        for (const call of s.calls) {
          if (call.type === name && (first === undefined || call.line < first.line || (call.line === first.line && call.column < first.column))) first = call;
        }
      }
      if (first !== undefined) return first;
    }
    return { line: 0, column: 0 };
  };
}

function prepassDiagnostic(d: PrepassDiagnostic, scanned: boolean, place: ReturnType<typeof placer>, pool: readonly PoolEntry[]): CheckDiagnostic {
  if (!scanned) return { line: d.line, column: d.column, message: d.message };
  const at = d.name === undefined && d.statement === undefined ? { line: 0, column: 0 } : place(d.name, d.statement, d.componentId);
  if (d.code === "slot") return { ...at, rule: "slot", message: d.message };
  const entry = d.name === undefined ? undefined : pool.find((e) => e.alias === d.name);
  let message = d.message;
  if (d.name !== undefined && (entry === undefined || entry.kind === "stand-in")) message += didYouMean(suggestionsFor(d.name, pool));
  else if (entry !== undefined) message += ` Signature: ${compileSignature(entry.descriptor).text}`;
  return { ...at, message };
}

/** The check itself, before it is written as text. */
export function check(context: AgentContext, pool: readonly PoolEntry[], source: string, rev: string): CheckResult {
  if (!sameRevision(rev, context.rev)) return { kind: "stale" };
  if (!context.enabled) return { kind: "unavailable", code: "disabled", message: "Generative UI is off." };
  const issue = context.status[0];
  if (issue !== undefined) return { kind: "unavailable", code: issue.code, message: oneLine(issue.message) };

  const decision = prepass(source, "closed", context.vocabulary);
  const scan = scanFence(source, { complete: true });
  const place = placer(scan.ok ? scan.statements : []);
  if (decision.kind === "refused") return { kind: "diagnostics", diagnostics: decision.diagnostics.map((d) => prepassDiagnostic(d, scan.ok, place, pool)) };
  if (decision.kind === "waiting") return { kind: "diagnostics", diagnostics: [{ line: 0, column: 0, message: "The block has nothing a fence would render." }] };

  const byAlias = new Map(pool.map((entry) => [entry.alias, entry]));
  const diagnostics: CheckDiagnostic[] = [];
  eachElement(decision.root, (element, statement) => {
    const entry = byAlias.get(element.typeName);
    if (entry?.kind !== "stand-in") return;
    const at = place(element.typeName, statement, element.componentId);
    diagnostics.push({ ...at, rule: "stand-in", message: `${entry.note} The reply would show a note there instead.${didYouMean(suggestionsFor(entry.alias, pool))}` });
  });
  if (diagnostics.length > 0) return { kind: "diagnostics", diagnostics };
  return { kind: "ok", root: decision.root.typeName, uses: scan.ok ? scan.types : [] };
}

const order = (a: CheckDiagnostic, b: CheckDiagnostic) => a.line - b.line || a.column - b.column || (a.message < b.message ? -1 : a.message > b.message ? 1 : 0);
const lineOf = (d: CheckDiagnostic) => cutBytes(`${d.line === 0 ? "block" : `line ${d.line}, column ${d.column}`}: ${d.message}`, ROW_MAX);

/** The diagnostics as every answer lists them: by line, column and message, each distinct one once. */
export function orderedDiagnostics(diagnostics: readonly CheckDiagnostic[]): CheckDiagnostic[] {
  const unique = new Map<string, CheckDiagnostic>();
  for (const d of [...diagnostics].sort(order)) unique.set(`${d.line}:${d.column}:${d.message}`, d);
  return [...unique.values()];
}

/** What `genui_check` answers. */
export function checkAnswer(context: AgentContext, pool: readonly PoolEntry[], source: string, rev: string): ToolAnswer {
  return checkAnswerOf(context, check(context, pool, source, rev));
}

/** A check's result as `genui_check` writes it; `genui check` prints the same text. */
export function checkAnswerOf(context: AgentContext, result: CheckResult): ToolAnswer {
  switch (result.kind) {
    case "stale":
      return refusal(`stale ${context.rev}\n${STALE_MESSAGE}`);
    case "unavailable":
      return refusal(`unavailable ${result.code}\n${unavailableMessage(result)}`);
    case "ok":
      return answer(`ok ${context.rev}\nroot: ${result.root}\nuses: ${result.uses.join(", ")}`);
    case "diagnostics": {
      const all = orderedDiagnostics(result.diagnostics);
      const head = `diagnostics ${context.rev} ${all.length}`;
      const more = (n: number) => `and ${n} more (not shown).`;
      let budget = TOOL_TEXT_MAX - bytesOf(head) - 1 - bytesOf(more(all.length));
      const lines: string[] = [];
      for (const d of all) {
        const line = lineOf(d);
        if (bytesOf(line) + 1 > budget) break;
        lines.push(line);
        budget -= bytesOf(line) + 1;
      }
      if (lines.length < all.length) lines.push(more(all.length - lines.length));
      return answer([head, ...lines].join("\n"));
    }
  }
}

/** The refusal texts, shared with `genui check`. */
export const STALE_MESSAGE = "The component list changed since that rev. Look up again, or check again with this rev.";
export const unavailableMessage = (result: Extract<CheckResult, { kind: "unavailable" }>): string => `${result.message} A fence would show its source instead.`;
