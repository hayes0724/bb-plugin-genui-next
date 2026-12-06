// The assets step of a run (design §3 step 5, 29.3): stages every asset a
// preset names under the run's claim and turns each outcome into its preset
// layer entry, its digest identity and, for a failure, its recorded outcome.
// Staged content is promoted by the publish's beforeCommit. Server only.
import type Database from "better-sqlite3";
import type { ActivationAsset, Layer } from "../appearance/store";
import type { PresetReading } from "../contract/envelope";
import type { PresetClip } from "../background/preset";
import { promoteStaged, type PromotionRef } from "../background/promote";
import { presetEntry, type StageOutcome, type StageRequest } from "../background/stage";

/**
 * Each preset asset key and the appearance path its entry is written to.
 * assets.test.ts fails when the preset contract declares an asset this lacks,
 * and `prepare` refuses one, so a new asset cannot vanish from the preset
 * layer and the digest.
 */
export const ASSET_PATHS: Readonly<Record<string, string>> = { clip: "background.media" };

export interface AssetInput {
  reading: Extract<PresetReading, { status: "ok" }>;
  generation: number;
  identity: string;
  supplier: { pluginId: string; version: string; rootDir: string };
  /** Whether this asset key is read again instead of answered from the memo. */
  refetch: (key: string) => boolean;
  signal: AbortSignal;
}

export type AssetResult =
  | {
      ok: true;
      layer: Layer;
      /** Digest identity per asset reference id. */
      identities: Record<string, string>;
      /** Recorded outcomes for assets that failed before there were bytes. */
      assets: Record<string, ActivationAsset>;
      beforeCommit?: (db: Database.Database) => Record<string, ActivationAsset>;
    }
  | { ok: false; code: "superseded" };

export interface AssetStep {
  prepare(input: AssetInput): Promise<AssetResult>;
}

export function createAssetStep(deps: { stageClip(request: StageRequest): Promise<StageOutcome>; now?: () => number }): AssetStep {
  const now = deps.now ?? Date.now;
  return {
    async prepare(input) {
      const layer: Layer = {};
      const identities: Record<string, string> = {};
      const assets: Record<string, ActivationAsset> = {};
      const refs: PromotionRef[] = [];
      for (const [key, value] of Object.entries(input.reading.assets)) {
        const path = Object.hasOwn(ASSET_PATHS, key) ? ASSET_PATHS[key] : undefined;
        if (path === undefined) throw new Error(`The preset asset "${key}" has no appearance path; add it to ASSET_PATHS.`);
        if (value === null) {
          layer[path] = null;
          continue;
        }
        const clip = value as PresetClip;
        const outcome = await deps.stageClip({
          generation: input.generation,
          supplier: input.supplier,
          clip,
          refetch: input.refetch(key),
          signal: input.signal,
        });
        if (!outcome.ok && outcome.code === "superseded") return { ok: false, code: "superseded" };
        const entry = presetEntry(outcome as Exclude<StageOutcome, { code: "superseded" }>);
        layer[path] = entry.value;
        identities[key] = entry.identity;
        if (entry.asset !== undefined) assets[key] = entry.asset;
        if (outcome.ok) refs.push({ id: key, content: outcome.content, name: clip.name, source: outcome.source });
      }
      const result: AssetResult = { ok: true, layer, identities, assets };
      if (refs.length > 0) result.beforeCommit = (db) => promoteStaged(db, { refs, origin: input.identity, now: now() });
      return result;
    },
  };
}
