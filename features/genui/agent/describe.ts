// `genui_catalog` exact describe: everything an agent needs to call one
// alias, in at most TOOL_TEXT_MAX bytes. Server only.
//
// When the whole text would pass the bound, the example goes first, then the
// param descriptions, each with a line saying so. A text still over the bound
// gives up the signature line (the params repeat it), keeps its lines while
// they fit, and ends with a line saying the rest was cut.
import { typeText } from "../signature";
import type { Field, Prop } from "../schema";
import type { AgentContext } from "./context";
import { callableLookup, findEntry, smallestExample } from "./examples";
import { didYouMean, suggestionsFor, type PoolEntry } from "./pool";
import { answer, bytesOf, fitLines, oneLine, refusal, shown as quoted, TOOL_TEXT_MAX, type ToolAnswer } from "./text";

const CUT = "… not shown (size): the rest of this description.";

const fieldsText = (fields: readonly Field[]) => fields.map((f) => `${f.name}${f.optional ? "?" : ""}: ${typeText(f.type)}`).join(", ");

function paramLine(prop: Prop, aliasOf: (id: string) => string, withDescription: boolean): string {
  let line = `- ${prop.name}: ${typeText(prop.type)}, ${prop.optional ? "optional" : "required"}`;
  if (prop.type.type === "slot") {
    if (prop.type.multiple) line += `, at most ${prop.type.maxItems}`;
    line += prop.type.accepts === undefined ? ", takes any component" : `, takes ${prop.type.accepts.map(aliasOf).join(", ")}`;
  }
  if (withDescription && prop.description !== undefined) line += `. ${oneLine(prop.description)}`;
  return line;
}

interface Shown {
  example: boolean;
  descriptions: boolean;
  signature: boolean;
}

function linesOf(context: AgentContext, pool: readonly PoolEntry[], entry: PoolEntry, shown: Shown): string[] {
  const { example: withExample, descriptions: withDescriptions } = shown;
  const { descriptor } = entry;
  const aliasOf = (id: string) => pool.find((e) => e.id === id)?.alias ?? id;
  const lines = [`ok ${context.rev}`];
  lines.push(entry.kind === "callable" ? `${entry.alias} (${entry.id}): callable` : `${entry.alias} (${entry.id}): unavailable: ${entry.note}${didYouMean(suggestionsFor(entry.alias, pool))}`);
  if (context.status.length > 0) lines.push(`Fences cannot render right now (${context.status.map((issue) => issue.code).join(", ")}).`);
  lines.push(`purpose: ${oneLine(descriptor.purpose)}`);
  lines.push(
    shown.signature
      ? `signature: ${descriptor.alias}(${descriptor.props.map((p) => `${p.name}${p.optional ? "?" : ""}: ${typeText(p.type)}`).join(", ")})`
      : "signature: not shown (size); the params give it in call order.",
  );
  if (descriptor.props.length > 0) lines.push("params, in call order:", ...descriptor.props.map((prop) => paramLine(prop, aliasOf, withDescriptions)));
  if (!withDescriptions) lines.push("param descriptions: not shown (size).");
  if (descriptor.actions.length > 0) {
    lines.push("actions (not usable in fences yet):");
    for (const action of descriptor.actions) lines.push(`- ${action.name}(${fieldsText(action.payload)})${action.description === undefined ? "" : `. ${oneLine(action.description)}`}`);
  }
  if (descriptor.stateBindings.length > 0) lines.push(`state-bound props: ${descriptor.stateBindings.join(", ")} (pass a $variable declared as \`$name = number\` to share its value)`);
  if (descriptor.dependencies.length > 0) lines.push(`depends on: ${descriptor.dependencies.map(aliasOf).join(", ")}`);
  lines.push(`style: ${descriptor.style.length > 0 ? descriptor.style.join(", ") : "none"}`);
  if (entry.kind === "callable") {
    const example = withExample ? smallestExample(entry, callableLookup(pool)) : null;
    if (example !== null) lines.push("example:", ...example.split("\n"));
    else lines.push(withExample ? "example: none can be written with the components on now." : "example: not shown (size); use genui_examples.");
  }
  return lines;
}

/** What `genui_catalog` answers for `exact`, an alias or a contract ID. */
export function describeAnswer(context: AgentContext, pool: readonly PoolEntry[], name: string): ToolAnswer {
  const entry = findEntry(pool, name);
  if (entry === undefined) return refusal(`unknown ${quoted(name)}\n${quoted(name)}: unknown.${didYouMean(suggestionsFor(name, pool))}`);
  for (const stage of [
    { example: true, descriptions: true, signature: true },
    { example: false, descriptions: true, signature: true },
    { example: false, descriptions: false, signature: true },
  ]) {
    const text = linesOf(context, pool, entry, stage).join("\n");
    if (bytesOf(text) <= TOOL_TEXT_MAX) return answer(text);
  }
  const lines = linesOf(context, pool, entry, { example: false, descriptions: false, signature: false });
  const { taken, left } = fitLines(lines, TOOL_TEXT_MAX - bytesOf(CUT));
  return answer((left > 0 ? [...taken, CUT] : taken).join("\n"));
}
