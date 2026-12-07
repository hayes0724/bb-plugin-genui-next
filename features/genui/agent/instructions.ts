// What an allowed agent session is told, in four sections of at most
// SECTION_MAX characters each. Server only.
//
// - The primer, configure's instructions: fixed text with the fence
//   spelling, the root and composition rules, one tiny example, and when to
//   look up and check.
// - The library list, contributeInstructions: the libraries on now with how
//   many components each can call. No signatures and no rev: a live session
//   keeps this text, and a rev in it would go stale. Its length grows with
//   the catalog, so it is capped at run time.
// - The check and examples tools' own instructions, which BB appends only
//   while the tool is in the session.
import { z } from "zod";
import type { AgentContext } from "./context";
import type { PoolEntry } from "./pool";
import { oneLine } from "./text";

/** Product policy for each section; BB's own caps are higher. */
export const SECTION_MAX = 4_096;

export const PRIMER_EXAMPLE = 'root = CoreCardV1("Status", [CoreTextV1("All checks pass.")])';

export const PRIMER = [
  "Generative UI: a reply can show components the person sees in place of a code block. Write them as a fenced block whose language is openui-lang:",
  "",
  "```openui-lang",
  PRIMER_EXAMPLE,
  "```",
  "",
  "Rules:",
  "- One statement per line: `name = Component(arguments)`. The statement named `root` is what shows. Other statements are used by name, e.g. `root = CoreStackV1([intro, details])`.",
  "- Arguments are positional, in the order genui_catalog gives. Strings are double-quoted. Trailing optional arguments may be left out.",
  "- A slot takes only the components genui_catalog lists for it.",
  "- Use only components genui_catalog lists as callable: the person chooses which are on, and the list changes.",
  "",
  "Before sending a block: look components up with genui_catalog (`query` to search, `exact` for one component's signature), adapt an example from genui_examples, then pass the block and the rev from your lookup to genui_check and fix what it lists. A block that does not check shows its source instead.",
].join("\n");

export const CHECK_INSTRUCTIONS = [
  "Check every openui-lang block with genui_check before sending it: pass the block body without the backtick lines, and the rev from your latest genui_catalog or genui_examples answer.",
  "Fix each problem at the line and column it gives and check again until it answers ok.",
  "A stale rev means the components changed: look them up again before rewriting.",
].join(" ");

export const EXAMPLES_INSTRUCTIONS = [
  "genui_examples returns complete blocks written with the components on now.",
  "Adapt one rather than writing a block from memory, and ask only for the components you will use.",
].join(" ");

export interface LibraryLine {
  id: string;
  name: string;
  /** Components of this library an agent can call now. */
  callable: number;
}

const HEAD = "Generative UI libraries on now, with how many components each can call. Use genui_catalog to see the components:";

const lineOf = (library: LibraryLine) => `- ${JSON.stringify(oneLine(library.name))} (${library.id}): ${library.callable} callable`;
const tailOf = (left: number) => `and ${left} more libraries; use genui_catalog to list them.`;

/**
 * The library list, whole lines in catalog order up to SECTION_MAX. The tail
 * is reserved at its widest, so adding it never passes the bound. It stops
 * at the first line that does not fit and counts that and every later one.
 */
export function librariesSection(libraries: readonly LibraryLine[], status: readonly string[]): string {
  const lines = [HEAD];
  if (status.length > 0) lines.push(`Fences cannot render right now (${status.join(", ")}).`);
  if (libraries.length === 0) {
    lines.push("No component is callable now: fences show their source.");
    return lines.join("\n");
  }
  const widestTail = tailOf(Number("9".repeat(String(libraries.length).length))).length + 1;
  let length = lines.join("\n").length;
  let shown = 0;
  for (const library of libraries) {
    const line = lineOf(library);
    const last = shown === libraries.length - 1;
    if (length + 1 + line.length + (last ? 0 : widestTail) > SECTION_MAX) break;
    lines.push(line);
    length += 1 + line.length;
    shown++;
  }
  if (shown < libraries.length) lines.push(tailOf(libraries.length - shown));
  return lines.join("\n");
}

/** The libraries with a callable component, in catalog order. */
export function librariesOf(context: AgentContext, pool: readonly PoolEntry[]): LibraryLine[] {
  const counts = new Map<string, number>();
  for (const entry of pool) {
    if (entry.kind !== "callable") continue;
    const id = entry.id.split("/")[0]!;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const packs = context.source.catalog.packs;
  const order = [...packs.keys(), ...[...counts.keys()].filter((id) => !packs.has(id))];
  return order.flatMap((id) => {
    const callable = counts.get(id);
    return callable === undefined ? [] : [{ id, name: packs.get(id)?.name ?? id, callable }];
  });
}

/** What contributeInstructions returns for an allowed session. */
export function contributedSection(context: AgentContext, pool: readonly PoolEntry[]): string {
  return librariesSection(librariesOf(context, pool), context.status.map((issue) => issue.code));
}

interface ToolText {
  name: string;
  description: string;
  instructions?: string;
  parameters: z.ZodType;
}

/**
 * What an allowed session carries before it calls anything: the primer, the
 * library list, and each tool's name, description, instructions and schema.
 * Tokens are estimated at 4 characters each, and pessimistically at 3.
 */
export function standingCost(tools: Readonly<Record<string, ToolText>>, contributed: string): { chars: number; tokens: number; pessimistic: number } {
  let chars = PRIMER.length + contributed.length;
  for (const tool of Object.values(tools)) {
    chars += tool.name.length + tool.description.length + (tool.instructions?.length ?? 0) + JSON.stringify(z.toJSONSchema(tool.parameters)).length;
  }
  return { chars, tokens: Math.ceil(chars / 4), pessimistic: Math.ceil(chars / 3) };
}
