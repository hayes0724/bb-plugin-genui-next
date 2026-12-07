// What a fence's names mean, decided once from one active-set answer and
// shared by the app's OpenUI library (library.tsx) and the server's checker
// (../agent/vocabulary.ts), so the two read every fence the same way. Pure:
// no React, no OpenUI runtime.
//
// - A callable alias whose native view exists becomes a component with its
//   real signature (props in call order, so positional arguments map).
// - A callable alias whose view is missing, and every unavailable alias, is a
//   stand-in with the same signature and a note saying why it is not shown.
// - Anything else is unknown; the pre-pass refuses it.
import type { LibraryJSONSchema } from "@openuidev/lang-core";
import { z } from "zod";
import type { ActiveSetAnswer, AnswerSignature, UnavailableReason } from "../active-answer";

/** What the pre-pass reads: the library's JSON schema and how each name is treated. */
export interface FenceVocabulary {
  schema: LibraryJSONSchema;
  /** Aliases that render. */
  callable: ReadonlySet<string>;
  /** Aliases that stand in, with the note they show. */
  unavailable: ReadonlyMap<string, string>;
}

type ParamType = Record<string, unknown> & { type?: unknown };

/** The zod schema of a prop type as packs declare it (schema.ts). */
export function zodOf(type: ParamType): z.ZodType {
  switch (type.type) {
    case "string":
      return typeof type.maxLength === "number" ? z.string().max(type.maxLength) : z.string();
    case "number": {
      let schema = z.number();
      if (type.integer === true) schema = schema.int();
      if (typeof type.min === "number") schema = schema.min(type.min);
      if (typeof type.max === "number") schema = schema.max(type.max);
      return schema;
    }
    case "boolean":
      return z.boolean();
    case "enum":
      return Array.isArray(type.values) && type.values.length > 0 ? z.enum(type.values as [string, ...string[]]) : z.string();
    case "array": {
      const items = z.array(zodOf((type.items ?? {}) as ParamType));
      return typeof type.maxItems === "number" ? items.max(type.maxItems) : items;
    }
    case "object": {
      const fields = Array.isArray(type.fields) ? (type.fields as Array<{ name: string; type: ParamType; optional: boolean }>) : [];
      return z.object(Object.fromEntries(fields.map((f) => [f.name, f.optional ? zodOf(f.type).optional() : zodOf(f.type)])));
    }
    case "slot":
      return type.multiple === true ? z.array(z.any()) : z.any();
    default:
      return z.any();
  }
}

export const propsOf = (signature: AnswerSignature) =>
  z.object(
    Object.fromEntries(
      [...signature.params]
        .sort((a, b) => a.position - b.position)
        .map((param) => [param.name, param.optional ? zodOf(param.type).optional() : zodOf(param.type)]),
    ),
  );

export const NOTES: Readonly<Record<UnavailableReason, (alias: string) => string>> = {
  "component-off": (alias) => `${alias} is turned off.`,
  "pack-off": (alias) => `${alias} is turned off.`,
  "dependency-off": (alias) => `${alias} needs a component that is turned off.`,
  "renderer-missing": (alias) => `${alias} cannot be shown by this version.`,
  recipe: (alias) => `${alias} is a custom component; those do not render in fences yet.`,
  removed: (alias) => `${alias} is no longer installed.`,
};

/** One name a fence may use, in the order the library defines it. */
export type VocabularyEntry =
  | { kind: "callable"; alias: string; id: string; rendererKey: string; props: z.ZodObject; description: string }
  | { kind: "stand-in"; alias: string; id: string; props: z.ZodObject; description: string; note: string };

export interface Vocabulary extends Pick<FenceVocabulary, "callable" | "unavailable"> {
  /** The library's components, in definition order. */
  entries: VocabularyEntry[];
}

/**
 * Every name a fence may use under `answer`, and how: callable only when
 * `hasView(rendererKey)`.
 */
export function vocabularyOf(answer: ActiveSetAnswer, hasView: (rendererKey: string) => boolean): Vocabulary {
  const entries: VocabularyEntry[] = [];
  const callable = new Set<string>();
  const unavailable = new Map<string, string>();
  for (const entry of answer.callable) {
    if (!hasView(entry.rendererKey)) {
      unavailable.set(entry.alias, NOTES["renderer-missing"](entry.alias));
      continue;
    }
    callable.add(entry.alias);
    entries.push({ kind: "callable", alias: entry.alias, id: entry.id, rendererKey: entry.rendererKey, props: propsOf(entry.signature), description: entry.signature.text });
  }
  for (const entry of answer.unavailable) {
    if (callable.has(entry.alias) || unavailable.has(entry.alias)) continue;
    const note = NOTES[entry.reason](entry.alias);
    unavailable.set(entry.alias, note);
    entries.push({ kind: "stand-in", alias: entry.alias, id: entry.id, props: propsOf(entry.signature), description: entry.signature.text, note });
  }
  // Callable entries whose view is missing still need a stand-in component.
  for (const entry of answer.callable) {
    if (callable.has(entry.alias)) continue;
    entries.push({ kind: "stand-in", alias: entry.alias, id: entry.id, props: propsOf(entry.signature), description: entry.signature.text, note: unavailable.get(entry.alias)! });
  }
  return { entries, callable, unavailable };
}
