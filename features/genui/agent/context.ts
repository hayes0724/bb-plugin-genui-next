// What one agent tool call answers from: one genui service read, projected
// once. Server only.
//
// - `answer`: the active-set projection with no size cap, so search and
//   describe keep working when the fence's answer is too large;
// - `status`: what a fence would show besides the library: `enabled` and the
//   issues of the capped answer (`too_large` included);
// - `vocabulary`: the fence's names on the server (vocabulary.ts);
// - `rev`: the revision token `genui_check` takes. It hashes the plugin
//   version, the library key and the status key, so it moves exactly when a
//   fence could read a source differently, and not for style or for what only
//   search reads.
import { createHash } from "node:crypto";
import { version as PLUGIN_VERSION } from "../../../package.json";
import { libraryKeyOf, projectActiveSet, statusKeyOf, type ActiveSetAnswer, type AnswerSource } from "../active-answer";
import type { FenceVocabulary } from "../fence/vocabulary";
import { serverVocabulary } from "./vocabulary";

export interface AgentContext {
  source: AnswerSource;
  answer: ActiveSetAnswer;
  enabled: boolean;
  status: ReadonlyArray<{ code: string; message: string }>;
  vocabulary: FenceVocabulary;
  rev: string;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const HASH = /^\d+\.([0-9a-f]{12})$/;

/**
 * Whether `given` names the same list as `current`. The hash alone decides:
 * the catalog revision before it is for reading, and moves for catalog
 * changes (tags, purposes, an engine rebase) that leave the library alone.
 */
export function sameRevision(given: string, current: string): boolean {
  const a = HASH.exec(given)?.[1];
  return a !== undefined && a === HASH.exec(current)?.[1];
}

/** The token for `answer` (uncapped) with the fence's `status` issues. */
export function revisionOf(answer: ActiveSetAnswer, status: ReadonlyArray<{ code: string; message: string }>, version: string = PLUGIN_VERSION): string {
  const statusKey = statusKeyOf({ ...answer, issues: status.map(({ code, message }) => ({ code, message })) });
  return `${answer.catalogRev}.${sha256(`${version}\n${libraryKeyOf(answer)}\n${statusKey}`).slice(0, 12)}`;
}

export function agentContextOf(
  source: AnswerSource,
  issues: ReadonlyArray<{ code: string; message: string }>,
  options: { maxBytes?: number; hasView?: (rendererKey: string) => boolean } = {},
): AgentContext {
  const answer = projectActiveSet(source, issues, Number.POSITIVE_INFINITY);
  const capped = options.maxBytes === undefined ? projectActiveSet(source, issues) : projectActiveSet(source, issues, options.maxBytes);
  return {
    source,
    answer,
    enabled: capped.enabled,
    status: capped.issues,
    vocabulary: serverVocabulary(answer, options.hasView),
    rev: revisionOf(answer, capped.issues),
  };
}
