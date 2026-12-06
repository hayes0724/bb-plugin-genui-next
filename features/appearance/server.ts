// The appearance store on the plugin's database. Server only.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { backgroundCopy } from "../background/legacy-copy";
import { appearancePaths } from "./paths";
import { createAppearanceStore, type AppearanceStore } from "./store";

/**
 * The store over `bb`'s database. It holds no state of its own (every read and
 * write goes to the head row), so each feature may open its own.
 */
export function openAppearanceStore(bb: BbPluginApi): AppearanceStore {
  return createAppearanceStore(bb.storage.database(), { paths: appearancePaths, copy: backgroundCopy });
}

/**
 * Seeds the head on the first start, writes a fresh epoch and imports what an
 * older build changed in background_state. `server.ts` calls it on every
 * start, after the migrations and before any feature registers.
 */
export function ensureAppearanceHead(bb: BbPluginApi): void {
  openAppearanceStore(bb).start();
}
