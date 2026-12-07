// The example writer, and what `genui_examples` answers. Server only.
//
// A pack's example is data: props, with `{ use, props }` nodes in its slots.
// The writer turns it into fence source, one statement per node:
//
//   root = CoreCardV1("Status", [n1])
//   n1 = CoreTextV1("All good.")
//
// - Arguments are positional in prop order. An omitted optional prop before
//   a given one is written `null` (lang-core reads it as absent); trailing
//   omitted ones are dropped.
// - A node's `use` becomes its callable alias. A node whose contract is not
//   callable makes the example unwritable: a slot that takes any component
//   does not make its example's children dependencies, so Card's example is
//   unwritable while Text is off.
// - Strings are written with JSON.stringify (the scanner escapes them again);
//   objects and arrays as literals. Node names are n1… in document order.
import type { Descriptor, Example, Prop } from "../schema";
import type { AgentContext } from "./context";
import { didYouMean, suggestionsFor, type PoolEntry } from "./pool";
import { answer, bytesOf, cutBytes, oneLine, refusal, ROW_MAX, shown, TOOL_TEXT_MAX, type ToolAnswer } from "./text";

/** A callable contract by ID: its alias and props. */
export type CallableLookup = (id: string) => { alias: string; props: readonly Prop[] } | undefined;

export type Written = { ok: true; source: string; nodes: number } | { ok: false; reason: string };

class Unwritable extends Error {}

function literal(value: unknown): string {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Unwritable("a number that is not finite");
    return JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(literal).join(", ")}]`;
  if (typeof value === "object") return `{${Object.entries(value).map(([key, v]) => `${JSON.stringify(key)}: ${literal(v)}`).join(", ")}}`;
  throw new Unwritable(`a ${typeof value} value`);
}

const isNode = (value: unknown): value is { use: string; props: Record<string, unknown> } =>
  typeof value === "object" && value !== null && typeof (value as { use?: unknown }).use === "string" && typeof (value as { props?: unknown }).props === "object";

/** `example` of `descriptor` as fence source, the title not included. */
export function writeExample(descriptor: Descriptor, example: Example, lookup: CallableLookup): Written {
  const statements: string[] = [];
  let counter = 0;
  const call = (alias: string, props: readonly Prop[], values: Record<string, unknown>): string => {
    const args: Array<string | undefined> = props.map((prop) => {
      if (!(prop.name in values)) return undefined;
      const value = values[prop.name];
      if (prop.type.type !== "slot") return literal(value);
      return Array.isArray(value) ? `[${value.map(node).join(", ")}]` : node(value);
    });
    while (args.length > 0 && args[args.length - 1] === undefined) args.pop();
    return `${alias}(${args.map((arg) => arg ?? "null").join(", ")})`;
  };
  const node = (value: unknown): string => {
    if (!isNode(value)) throw new Unwritable("a slot value that is not a component");
    const callee = lookup(value.use);
    if (callee === undefined) throw new Unwritable(`it uses ${value.use}, which is not callable`);
    const name = `n${++counter}`;
    const at = statements.length;
    statements.push("");
    statements[at] = `${name} = ${call(callee.alias, callee.props, value.props)}`;
    return name;
  };
  try {
    statements.push("");
    statements[0] = `root = ${call(descriptor.alias, descriptor.props, example.props)}`;
    return { ok: true, source: statements.join("\n"), nodes: statements.length };
  } catch (error) {
    if (error instanceof Unwritable) return { ok: false, reason: error.message };
    throw error;
  }
}

/** The lookup over the pool's callable entries. */
export function callableLookup(pool: readonly PoolEntry[]): CallableLookup {
  const byId = new Map(pool.filter((entry) => entry.kind === "callable").map((entry) => [entry.id, { alias: entry.alias, props: entry.descriptor.props }]));
  return (id) => byId.get(id);
}

/** An example as a block: its title as a `#` comment, then its source. */
export const exampleBlock = (example: Example, source: string): string => `# ${oneLine(example.title)}\n${source}`;

/** The shortest written example of `entry`, for describe. */
export function smallestExample(entry: PoolEntry, lookup: CallableLookup): string | null {
  let best: string | null = null;
  for (const example of entry.descriptor.examples) {
    const written = writeExample(entry.descriptor, example, lookup);
    if (!written.ok) continue;
    const block = exampleBlock(example, written.source);
    if (best === null || bytesOf(block) < bytesOf(best)) best = block;
  }
  return best;
}

/** Finds a pool entry by alias or contract ID, case-sensitive. */
export const findEntry = (pool: readonly PoolEntry[], name: string): PoolEntry | undefined => pool.find((entry) => entry.alias === name || entry.id === name);

/** One written example, or why it could not be written. Titles are on one line. */
export type ExampleOf = { title: string; source: string } | { title: string; unwritten: string };

/** One name asked for, as `genui_examples` finds it. */
export type ExampleItem =
  | { given: string; status: "unknown"; suggestions: string[] }
  | { given: string; status: "unavailable"; alias: string; id: string; note: string; suggestions: string[] }
  | { given: string; status: "ok"; alias: string; id: string; total: number; examples: ExampleOf[] };

/** The examples for `ids` (1..5), up to `max` (1..4) each, every one written: what `genui_examples` and `genui examples` answer from. */
export function examplesOf(pool: readonly PoolEntry[], ids: readonly string[], max: number): ExampleItem[] {
  const lookup = callableLookup(pool);
  return ids.map((given): ExampleItem => {
    const entry = findEntry(pool, given);
    if (entry === undefined) return { given, status: "unknown", suggestions: suggestionsFor(given, pool) };
    if (entry.kind === "stand-in") return { given, status: "unavailable", alias: entry.alias, id: entry.id, note: entry.note ?? "", suggestions: suggestionsFor(entry.alias, pool) };
    const examples = entry.descriptor.examples.slice(0, max).map((example): ExampleOf => {
      const written = writeExample(entry.descriptor, example, lookup);
      const title = oneLine(example.title);
      return written.ok ? { title, source: written.source } : { title, unwritten: written.reason };
    });
    return { given, status: "ok", alias: entry.alias, id: entry.id, total: entry.descriptor.examples.length, examples };
  });
}

/** Whether every name was unknown: `genui_examples` refuses then. */
export const allUnknown = (items: readonly ExampleItem[]): boolean => items.every((item) => item.status === "unknown");

/** The refusal's lines when every name was unknown, shared with `genui examples`. */
export const unknownLines = (items: readonly ExampleItem[]): string[] =>
  items.flatMap((item) => (item.status === "unknown" ? [cutBytes(`${shown(item.given)}: unknown.${didYouMean(item.suggestions)}`, ROW_MAX)] : []));

/** What `genui_examples` answers for `ids` (1..5), up to `max` (1..4) examples each. */
export function examplesAnswer(context: AgentContext, pool: readonly PoolEntry[], ids: readonly string[], max: number): ToolAnswer {
  return examplesAnswerOf(context, examplesOf(pool, ids, max));
}

/** The items as `genui_examples` writes them; `genui examples` prints the same text. */
export function examplesAnswerOf(context: AgentContext, items: readonly ExampleItem[]): ToolAnswer {
  if (allUnknown(items)) return refusal(`unknown ${shown(items[0]!.given)}\n${unknownLines(items).join("\n")}`);
  // Every part, then the parts that fit: the header and notes first, examples while room is left.
  const reserve = ROW_MAX + 1;
  const parts: string[] = [`ok ${context.rev}`];
  const notShown: string[] = [];
  let used = bytesOf(parts[0]!) + 1;
  const push = (text: string, onFull: string): void => {
    const size = bytesOf(text) + 1;
    if (notShown.length === 0 && used + size <= TOOL_TEXT_MAX - reserve) {
      parts.push(text);
      used += size;
    } else notShown.push(onFull);
  };
  for (const item of items) {
    if (item.status === "unknown") {
      push(cutBytes(`\n${shown(item.given)}: unknown.${didYouMean(item.suggestions)}`, ROW_MAX), shown(item.given));
      continue;
    }
    const head = `\n${item.alias} (${item.id})`;
    if (item.status === "unavailable") {
      push(cutBytes(`${head}: unavailable: ${item.note}${didYouMean(item.suggestions)}`, ROW_MAX), item.alias);
      continue;
    }
    push(`${head}: ${item.examples.length} of ${item.total} example${item.total === 1 ? "" : "s"}`, item.alias);
    item.examples.forEach((example, i) => {
      const label = `${item.alias} #${i + 1}`;
      if ("unwritten" in example) push(cutBytes(`# ${example.title}: not written (${example.unwritten})`, ROW_MAX), label);
      else push(`# ${example.title}\n${example.source}`, label);
    });
  }
  if (notShown.length > 0) parts.push(cutBytes(`\nnot shown (size): ${notShown.join(", ")}`, ROW_MAX));
  return answer(parts.join("\n"));
}
