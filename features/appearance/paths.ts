// Every path an appearance revision may hold: each registered settings leaf,
// and the reference slots that name something stored in another table. The
// component catalog is not a path: each revision names its catalog revision in
// its own column (store.ts).
// Server only (slot checks query SQLite).
import { z } from "zod";
import { isContentAddress, isFailureMarker, presetMediaSchema } from "../background/content";
import { MEDIA_ID_PATTERN } from "../background/model";
import { fontsPaths } from "../fonts/paths";
import { presetSections, settingsGroups } from "../settings";
import type { PathFamily, PathSpec } from "./store";

const leafPaths: PathSpec[] = settingsGroups.flatMap((group) =>
  group.list.map((leaf) => ({ path: leaf.path, schema: leaf.schema, default: leaf.default })),
);

/**
 * The selected background media. The person's layers name a library id; a
 * theme's preset names content (features/background/content.ts), which
 * resolves to the oldest entry holding it. A missing item, and a failed
 * import, show no background.
 */
const backgroundMedia: PathSpec = {
  path: "background.media",
  schema: z.string().regex(MEDIA_ID_PATTERN).nullable(),
  presetSchema: presetMediaSchema,
  default: null,
  slot: {
    resolve(db, value) {
      if (isFailureMarker(value)) return { requested: value.source };
      if (isContentAddress(value)) {
        const id = db
          .prepare("SELECT id FROM background_media WHERE content_hash = ? ORDER BY created_at, rowid LIMIT 1")
          .pluck()
          .get(value);
        return id === undefined ? { requested: value } : { value: id };
      }
      return db.prepare("SELECT 1 FROM background_media WHERE id = ?").get(value) === undefined
        ? { requested: value }
        : { value };
    },
  },
};

export const appearancePaths: readonly PathSpec[] = [
  ...leafPaths,
  backgroundMedia,
  ...fontsPaths,
  ...presetSections.flatMap((section) => section.paths),
];

/** One path per ID under a prefix, from the preset sections: generative UI's component choices, bindings and per-component style. */
export const appearanceFamilies: readonly PathFamily[] = presetSections.flatMap((section) => section.families);
