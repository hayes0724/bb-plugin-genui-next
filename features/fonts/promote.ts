// Promoting staged font files into the library. Called as (part of) a
// publish's `beforeCommit` (features/appearance/store.ts), after the claim's
// generation check and inside the publish's transaction, as the clip's
// promoteStaged is: a face made from staged bytes exists only together with
// the revision that declares it. A superseded publish never gets here.
// Server only.
//
// Per declared file, in this order: a face or file the library already has is
// reused (a new declaration over a stored file becomes a face, taking no file
// slot); with nothing staged it is missing; at 24 files or 256 faces it is
// full and the staged hold stays for a retry; otherwise a face is added over
// the staged file, which takes over from the stage hold. No bytes are copied
// and nothing is evicted.
import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import type { ActivationAsset } from "../appearance/store";
import type { StageSource } from "../background/content";
import type { FontStyle } from "./format";
import { admitFace, stageHolds, writeFonts, type ContentAddress } from "./store";

/** One declared font file whose content the preset layer names. */
export interface FontRef {
  /** The asset reference id, e.g. `fonts/0/1`. */
  id: string;
  family: string;
  /** Canonical weight (format.ts `canonicalWeight`). */
  weight: string;
  style: FontStyle;
  content: ContentAddress;
  source: StageSource;
}

export type FontPromotionOutcome = "promoted" | "reused" | "full" | "missing";

export function promoteFonts(
  db: Database.Database,
  input: { refs: readonly FontRef[]; origin: string; now: number; newId?: () => string },
): Record<string, ActivationAsset> {
  const newId = input.newId ?? (() => randomBytes(12).toString("hex"));
  return writeFonts(db, (f) => {
    const outcomes: Record<string, ActivationAsset> = {};
    for (const ref of input.refs) {
      const record = (outcome: FontPromotionOutcome) => {
        outcomes[ref.id] = { source: ref.source, identity: ref.content, outcome };
      };
      const admission = admitFace(db, ref);
      if (admission.admit === "exists") {
        record("reused");
        continue;
      }
      if (admission.admit === "full") {
        // Missing before full: with no staged bytes, room would not help.
        record(admission.what === "files" && !stageHolds(db, ref.content) ? "missing" : "full");
        continue;
      }
      const face = {
        id: newId(),
        family: ref.family,
        weight: ref.weight,
        style: ref.style,
        content: ref.content,
        source: "url" in ref.source ? ("url" as const) : ("file" as const),
        sourceUrl: "url" in ref.source ? ref.source.url : null,
        origin: input.origin,
        createdAt: input.now,
      };
      if (admission.admit === "file") {
        f.addFace(face);
        record("reused");
        continue;
      }
      if (!stageHolds(db, ref.content)) {
        record("missing");
        continue;
      }
      f.addFace(face);
      f.unholdContent(ref.content);
      record("promoted");
    }
    return outcomes;
  });
}
