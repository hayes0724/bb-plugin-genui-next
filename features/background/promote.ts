// Promoting staged clips into the library. Called only as a publish's
// `beforeCommit` (features/appearance/store.ts), which runs after the claim's
// generation check and inside the publish's transaction: a library entry made
// from staged bytes exists only together with the revision that references
// its content. A superseded publish never gets here. Server only.
//
// Content already in the library is reused at any count; staged bytes become
// an entry while there is room; nothing is ever evicted or rewritten. The
// entry takes over the pieces the stage commit wrote (content-store.ts): no
// bytes are copied.
import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import type { ActivationAsset } from "../appearance/store";
import type { ContentAddress, StageSource } from "./content";
import { stageHolds, withContent } from "./content-store";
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
  // A transaction of its own when called alone; a savepoint inside a publish.
  return db.transaction(() =>
    withContent(db, (c) => {
      const outcomes: Record<string, ActivationAsset> = {};
      for (const ref of input.refs) {
        const record = (outcome: PromotionOutcome) => {
          outcomes[ref.id] = { source: ref.source, identity: ref.content, outcome };
        };
        if (db.prepare("SELECT 1 FROM background_media WHERE content_hash = ? LIMIT 1").get(ref.content) !== undefined) {
          record("reused");
          continue;
        }
        // Missing before full: with no staged bytes, a free slot would not help.
        if (!stageHolds(db, ref.content)) {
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
        record(
          c.promote({
            id: newId(),
            name: ref.name,
            content: ref.content,
            source: url === null ? "upload" : "url",
            sourceUrl: url,
            createdAt: input.now,
            origin: input.origin,
          }),
        );
      }
      return outcomes;
    }),
  )();
}
