// Every path an appearance revision may hold: each registered settings leaf,
// and the reference slots that name something stored in another table.
// Server only (slot checks query SQLite).
import { z } from "zod";
import { MEDIA_ID_PATTERN } from "../background/model";
import { settingsGroups } from "../settings";
import type { PathSpec } from "./store";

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

/**
 * The component catalog revision in use. No catalog is stored by this build,
 * so any non-null reference is missing and resolves to the plain fallback.
 */
const catalog: PathSpec = {
  path: "genui.catalog",
  schema: z.number().int().min(0).nullable(),
  default: null,
  slot: { exists: () => false },
};

export const appearancePaths: readonly PathSpec[] = [...leafPaths, backgroundMedia, catalog];
