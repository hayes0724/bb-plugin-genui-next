// background_state as a copy of the resolved background appearance. Builds
// that predate the appearance store read and write this row directly; this
// build rewrites it on every commit and imports what an older build changed
// in it (see features/appearance/store.ts). Server only.
import type Database from "better-sqlite3";
import type { LegacyCopy } from "../appearance/store";
import { DEFAULT_SETTINGS, SETTING_KEYS } from "./model";

const MEDIA_PATH = "background.media";

export const backgroundCopy: LegacyCopy = {
  read(db) {
    const row = db.prepare("SELECT settings, active_id FROM background_state WHERE id = 1").get() as
      | { settings: string; active_id: string | null }
      | undefined;
    return row === undefined ? null : JSON.stringify([row.settings, row.active_id]);
  },

  parse(text) {
    const values: Record<string, unknown> = {};
    let pair: unknown;
    try {
      pair = JSON.parse(text);
    } catch {
      return values;
    }
    if (!Array.isArray(pair)) return values;
    const [settingsText, activeId] = pair as [unknown, unknown];
    let settings: unknown = {};
    if (typeof settingsText === "string") {
      try {
        settings = JSON.parse(settingsText);
      } catch {
        settings = {};
      }
    }
    if (typeof settings === "object" && settings !== null && !Array.isArray(settings)) {
      for (const key of SETTING_KEYS) {
        if (Object.hasOwn(settings, key)) values[`background.${key}`] = (settings as Record<string, unknown>)[key];
      }
    }
    values[MEDIA_PATH] = activeId ?? null;
    return values;
  },

  write(db: Database.Database, values) {
    const settings = Object.fromEntries(
      SETTING_KEYS.map((key) => [key, values[`background.${key}`] ?? DEFAULT_SETTINGS[key]]),
    );
    const settingsText = JSON.stringify(settings);
    const activeId = (values[MEDIA_PATH] as string | null | undefined) ?? null;
    db.prepare(
      `INSERT INTO background_state (id, settings, active_id) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET settings = excluded.settings, active_id = excluded.active_id`,
    ).run(settingsText, activeId);
    return JSON.stringify([settingsText, activeId]);
  },
};
