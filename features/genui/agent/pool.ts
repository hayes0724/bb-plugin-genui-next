// The names an agent can look up: every alias a fence knows, callable or a
// stand-in, with the descriptor the catalog keeps for it, and the
// suggestions for a name that is not callable. Server only.
import type { UnavailableReason } from "../active-answer";
import { HINTS, withHint } from "../fence/vocabulary";
import type { Descriptor } from "../schema";
import type { AgentContext } from "./context";

export interface PoolEntry {
  alias: string;
  id: string;
  kind: "callable" | "stand-in";
  /** Why a stand-in is not callable; a callable alias whose view is missing is `renderer-missing`. */
  reason?: UnavailableReason;
  /** The note a fence shows in a stand-in's place. */
  note?: string;
  descriptor: Descriptor;
}

/** The pool, in the vocabulary's order. */
export function poolOf(context: AgentContext): PoolEntry[] {
  const { answer, source, vocabulary } = context;
  const reasons = new Map(answer.unavailable.map((u) => [u.alias, u.reason]));
  const libraries = new Map(answer.unavailable.map((u) => [u.alias, u.reason === "removed" ? undefined : u.library]));
  const entries: PoolEntry[] = [];
  const seen = new Set<string>();
  const add = (alias: string, id: string) => {
    if (seen.has(alias)) return;
    const descriptor = source.catalog.contracts.get(id)?.descriptor ?? source.catalog.ledger.get(id)?.descriptor;
    if (descriptor === undefined) return;
    seen.add(alias);
    if (vocabulary.callable.has(alias)) entries.push({ alias, id, kind: "callable", descriptor });
    else {
      const reason = reasons.get(alias) ?? "renderer-missing";
      // The note with the agent's hint (the command, for a library that is off).
      entries.push({ alias, id, kind: "stand-in", reason, note: withHint(vocabulary.unavailable.get(alias)!, HINTS.agent(reason, libraries.get(alias))), descriptor });
    }
  };
  for (const entry of answer.callable) add(entry.alias, entry.id);
  for (const entry of answer.recipes) add(entry.alias, entry.id);
  for (const entry of answer.unavailable) add(entry.alias, entry.id);
  return entries;
}

/** Edit distance between `a` and `b`, or `limit + 1` once it passes `limit`. */
export function editDistance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + cost);
      best = Math.min(best, current[j]!);
    }
    if (best > limit) return limit + 1;
    previous = current;
  }
  return Math.min(previous[b.length]!, limit + 1);
}

/** Lower-case words of a name (`CoreTextV1` → core, text; versions dropped) or of prose. */
export function wordsOf(text: string): Set<string> {
  const spaced = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return new Set(
    spaced
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length > 1 && !/^v\d+$/.test(word)),
  );
}

const MAX_DISTANCE = 3;

/**
 * Up to three callable aliases for `name`, which is unknown or a stand-in:
 * first those within edit distance 3 of it (case-insensitive), nearest
 * first; then those whose tags and purpose share the most words with it (its own
 * descriptor's tags and purpose, for a stand-in; its name's words otherwise).
 * Ties go by alias.
 */
export function suggestionsFor(name: string, pool: readonly PoolEntry[]): string[] {
  const self = pool.find((entry) => entry.alias === name || entry.id === name);
  const words = self === undefined ? wordsOf(name) : new Set([...self.descriptor.tags, ...wordsOf(self.descriptor.purpose)]);
  const lower = name.toLowerCase();
  const ranked = pool
    .filter((entry) => entry.kind === "callable" && entry.alias !== name)
    .map((entry) => {
      const distance = editDistance(lower, entry.alias.toLowerCase(), MAX_DISTANCE);
      const theirs = new Set([...entry.descriptor.tags, ...wordsOf(entry.descriptor.purpose)]);
      const shared = [...words].filter((word) => theirs.has(word)).length;
      return { alias: entry.alias, near: distance <= MAX_DISTANCE ? distance : Infinity, shared };
    })
    .filter((entry) => entry.near !== Infinity || entry.shared > 0)
    .sort((a, b) => a.near - b.near || b.shared - a.shared || (a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0));
  return ranked.slice(0, 3).map((entry) => entry.alias);
}

/** ` Did you mean A, B or C?`, or nothing. */
export function didYouMean(suggestions: readonly string[]): string {
  if (suggestions.length === 0) return "";
  const list = suggestions.length === 1 ? suggestions[0] : `${suggestions.slice(0, -1).join(", ")} or ${suggestions[suggestions.length - 1]}`;
  return ` Did you mean ${list}?`;
}
