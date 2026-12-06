// Every path an appearance revision may hold: each registered settings leaf,
// and the reference slots that name something stored in another table. The
// component catalog is not a path: each revision names its catalog revision in
// its own column (store.ts).
// Server only (slot checks query SQLite).
import { z } from "zod";
import { MEDIA_ID_PATTERN } from "../background/model";
import { presetSections, settingsGroups } from "../settings";
import type { PathFamily, PathSpec } from "./store";

const leafPaths: PathSpec[] = settingsGroups.flatMap((group) =>
  group.list.map((leaf) => ({ path: leaf.path, schema: leaf.schema, default: leaf.default })),
);

/** The selected background media. A missing item shows no background. */
const backgroundMedia: PathSpec = {
  path: "background.media",
  schema: z.string().regex(MEDIA_ID_PATTERN).nullable(),
  default: null,
  slot: {
    exists: (db, value) => db.prepare("SELECT 1 FROM background_media WHERE id = ?").get(value) !== undefined,
  },
};

export const appearancePaths: readonly PathSpec[] = [
  ...leafPaths,
  backgroundMedia,
  ...presetSections.flatMap((section) => section.paths),
];

/** One path per ID under a prefix, from the preset sections: generative UI's component choices, bindings and per-component style. */
export const appearanceFamilies: readonly PathFamily[] = presetSections.flatMap((section) => section.families);
