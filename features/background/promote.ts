// Promoting staged clips into the library. Called only as a publish's
// `beforeCommit` (features/appearance/store.ts), which runs after the claim's
// generation check and inside the publish's transaction: a library entry made
// from staged bytes exists only together with the revision that references
// its content. A superseded publish never gets here. Server only.
//
// Content already in the library is reused at any count; staged bytes become
// an entry while there is room; nothing is ever evicted or rewritten.
import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import type { ActivationAsset } from "../appearance/store";
import type { ContentAddress, StageSource } from "./content";
import { MAX_LIBRARY_ENTRIES } from "./model";

/** One content address the preset layer names. */
export interface PromotionRef {
  /** The asset reference id, e.g. `clip`. */
  id: string;
  content: ContentAddress;
  /** The library name for a new entry: the clip's name. */
  name: string;
  source: StageSource;
}

export type PromotionOutcome = "promoted" | "reused" | "full" | "missing";

export function promoteStaged(
  db: Database.Database,
  input: { refs: readonly PromotionRef[]; origin: string; now: number; newId?: () => string },
): Record<string, ActivationAsset> {
  const newId = input.newId ?? (() => randomBytes(12).toString("hex"));
  const outcomes: Record<string, ActivationAsset> = {};
  for (const ref of input.refs) {
    const record = (outcome: PromotionOutcome) => {
      outcomes[ref.id] = { source: ref.source, identity: ref.content, outcome };
    };
    if (db.prepare("SELECT 1 FROM background_media WHERE content_hash = ? LIMIT 1").get(ref.content) !== undefined) {
      record("reused");
      continue;
    }
    const staged = db
      .prepare("SELECT source_key FROM background_stage WHERE content_hash = ? AND bytes IS NOT NULL ORDER BY staged_at DESC LIMIT 1")
      .pluck()
      .get(ref.content) as string | undefined;
    if (staged === undefined) {
      record("missing");
      continue;
    }
    const count = db.prepare("SELECT count(*) FROM background_media").pluck().get() as number;
    if (count >= MAX_LIBRARY_ENTRIES) {
      record("full");
      continue;
    }
    // `source` stays in the older builds' enum: a packaged file reads as an upload.
    const url = "url" in ref.source ? ref.source.url : null;
    db.prepare(
      `INSERT INTO background_media
         (id, name, kind, mime, size, bytes, source, source_url, created_at, content_hash, origin)
       SELECT ?, ?, media_kind, mime, size, bytes, ?, ?, ?, content_hash, ?
       FROM background_stage WHERE source_key = ?`,
    ).run(newId(), ref.name, url === null ? "upload" : "url", url, input.now, input.origin, staged);
    db.prepare("UPDATE background_stage SET bytes = NULL WHERE content_hash = ?").run(ref.content);
    record("promoted");
  }
  return outcomes;
}
