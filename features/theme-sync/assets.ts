// The assets step of a run (design §3 step 5, 29.3): stages every asset a
// preset names under the run's claim and turns each outcome into its preset
// layer entry, its digest identity and, for a failure, its recorded outcome.
// Staged content is promoted by the publish's beforeCommit. Server only.
//
// One handler per asset key: the clip, and the fonts (a theme's font
// families, each file staged on its own). The step builds one beforeCommit
// from the handlers' promotions, the clip's first and then the fonts', and
// merges their outcomes by reference id. Both run in the publish's
// transaction, so a throw from either rolls back the whole publish.
import type Database from "better-sqlite3";
import type { ActivationAsset, Layer } from "../appearance/store";
import type { PresetReading } from "../contract/envelope";
import type { PresetClip } from "../background/preset";
import { promoteStaged, type PromotionRef } from "../background/promote";
import type { FailureCode, StageSource } from "../background/content";
import { presetEntry, type StageOutcome, type StageRequest } from "../background/stage";
import { canonicalWeight, type FontStyle } from "../fonts/format";
import { LIBRARY_PATH, type LibraryDeclaration } from "../fonts/model";
import type { PresetFontFamily } from "../fonts/preset";
import { promoteFonts, type FontRef } from "../fonts/promote";
import type { FontStageOutcome, FontStageRequest } from "../fonts/stage";

/**
 * Each preset asset key and the appearance path its entry is written to.
 * assets.test.ts fails when the preset contract declares an asset this lacks,
 * and `prepare` refuses one, so a new asset cannot vanish from the preset
 * layer and the digest.
 */
export const ASSET_PATHS: Readonly<Record<string, string>> = { clip: "background.media", fonts: LIBRARY_PATH };

/** Font files staged at once. 24 files of 8 MiB is eight rounds; the memo keeps a re-run cheap. */
export const FONT_STAGE_CONCURRENCY = 3;

export interface AssetInput {
  reading: Extract<PresetReading, { status: "ok" }>;
  generation: number;
  identity: string;
  supplier: { pluginId: string; version: string; rootDir: string };
  /** Whether the asset with this reference id (`clip`, `fonts/<i>/<j>`) is read again instead of answered from the memo. */
  refetch: (id: string) => boolean;
  /**
   * An earlier staging failure to keep as it is, without reading the asset:
   * a retry scoped to other assets (`theme retry PATH`). Its entry, digest
   * identity and recorded outcome come out the same as the head's. Null
   * reads the asset as usual.
   */
  held?: (id: string, source: StageSource) => FailureCode | null;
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

export interface AssetDeps {
  stageClip(request: StageRequest): Promise<StageOutcome>;
  stageFont(request: FontStageRequest): Promise<FontStageOutcome>;
  now?: () => number;
}

/** One asset key's part of the layer, the digest and the promotion. */
interface Handled {
  value: unknown;
  identities: Record<string, string>;
  assets: Record<string, ActivationAsset>;
  promote?: (db: Database.Database, now: number) => Record<string, ActivationAsset>;
}

type Handler = (value: unknown, input: AssetInput, deps: AssetDeps) => Promise<Handled | "superseded">;

const SUPERSEDED = { ok: false, code: "superseded" } as const;

/** A held failure as a stage outcome: the same code and source, so presetEntry gives the head's entry. */
const heldOutcome = (code: FailureCode, source: StageSource) =>
  ({ ok: false, code, source, message: "Kept from the last run; not read again." }) as const;

async function handleClip(value: unknown, input: AssetInput, deps: AssetDeps): Promise<Handled | "superseded"> {
  const clip = value as PresetClip;
  const source: StageSource = "file" in clip ? { file: clip.file } : { url: clip.url };
  const kept = input.held?.("clip", source) ?? null;
  const outcome: StageOutcome = kept !== null ? heldOutcome(kept, source) : await deps.stageClip({
    generation: input.generation,
    supplier: input.supplier,
    clip,
    refetch: input.refetch("clip"),
    signal: input.signal,
  });
  if (!outcome.ok && outcome.code === "superseded") return "superseded";
  const entry = presetEntry(outcome as Exclude<StageOutcome, { code: "superseded" }>);
  const handled: Handled = {
    value: entry.value,
    identities: { clip: entry.identity },
    assets: entry.asset === undefined ? {} : { clip: entry.asset },
  };
  if (outcome.ok) {
    const refs: PromotionRef[] = [{ id: "clip", content: outcome.content, name: clip.name, source: outcome.source }];
    handled.promote = (db, now) => promoteStaged(db, { refs, origin: input.identity, now });
  }
  return handled;
}

/** Runs `task` over `items` with at most `limit` at once, keeping the results in order. */
async function inOrder<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (let index = next++; index < items.length; index = next++) results[index] = await task(items[index]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function handleFonts(value: unknown, input: AssetInput, deps: AssetDeps): Promise<Handled | "superseded"> {
  const families = value as PresetFontFamily[];
  const files = families.flatMap((family, i) =>
    "files" in family ? family.files.map((file, j) => ({ id: `fonts/${i}/${j}`, family: family.family, file })) : [],
  );
  const outcomes = await inOrder(files, FONT_STAGE_CONCURRENCY, async ({ id, file }): Promise<FontStageOutcome> => {
    const source: StageSource = "file" in file ? { file: file.file } : { url: file.url };
    const kept = input.held?.(id, source) ?? null;
    if (kept !== null) return heldOutcome(kept, source);
    return deps.stageFont({ generation: input.generation, supplier: input.supplier, source, refetch: input.refetch(id), signal: input.signal });
  });
  if (outcomes.some((outcome) => !outcome.ok && outcome.code === "superseded")) return "superseded";

  const identities: Record<string, string> = {};
  const assets: Record<string, ActivationAsset> = {};
  const refs: FontRef[] = [];
  // `files` lists every family's files in declaration order, as `outcomes` answers them.
  let next = 0;
  const declaration: NonNullable<LibraryDeclaration> = families.map((family, i) => {
    if (!("files" in family)) return { family: family.family, system: true as const };
    return {
      family: family.family,
      files: family.files.map((file, j) => {
        const id = `fonts/${i}/${j}`;
        const outcome = outcomes[next++] as Exclude<FontStageOutcome, { code: "superseded" }>;
        const entry = presetEntry(outcome);
        // The preset schema accepted the weight, so it has a canonical form.
        const weight = canonicalWeight(file.weight)!;
        identities[id] = entry.identity;
        if (entry.asset !== undefined) assets[id] = entry.asset;
        if (outcome.ok) refs.push({ id, family: family.family, weight, style: file.style as FontStyle, content: outcome.content, source: outcome.source });
        return { weight, style: file.style, content: entry.value };
      }),
    };
  });
  const handled: Handled = { value: declaration, identities, assets };
  if (refs.length > 0) handled.promote = (db, now) => promoteFonts(db, { refs, origin: input.identity, now });
  return handled;
}

/** The handlers, in the order their promotions run. */
const HANDLERS: ReadonlyArray<readonly [string, Handler]> = [
  ["clip", handleClip],
  ["fonts", handleFonts],
];

export function createAssetStep(deps: AssetDeps): AssetStep {
  const now = deps.now ?? Date.now;
  return {
    async prepare(input) {
      for (const key of Object.keys(input.reading.assets)) {
        if (!Object.hasOwn(ASSET_PATHS, key) || !HANDLERS.some(([handled]) => handled === key)) {
          throw new Error(`The preset asset "${key}" has no appearance path; add it to ASSET_PATHS.`);
        }
      }
      const layer: Layer = {};
      const identities: Record<string, string> = {};
      const assets: Record<string, ActivationAsset> = {};
      const promotions: Array<NonNullable<Handled["promote"]>> = [];
      for (const [key, handle] of HANDLERS) {
        if (!Object.hasOwn(input.reading.assets, key)) continue;
        const value = input.reading.assets[key];
        const path = ASSET_PATHS[key]!;
        if (value === null) {
          layer[path] = null;
          continue;
        }
        const handled = await handle(value, input, deps);
        if (handled === "superseded") return SUPERSEDED;
        layer[path] = handled.value;
        Object.assign(identities, handled.identities);
        Object.assign(assets, handled.assets);
        if (handled.promote !== undefined) promotions.push(handled.promote);
      }
      const result: AssetResult = { ok: true, layer, identities, assets };
      if (promotions.length > 0) {
        result.beforeCommit = (db) => {
          const at = now();
          const merged: Record<string, ActivationAsset> = {};
          for (const promote of promotions) {
            for (const [id, outcome] of Object.entries(promote(db, at))) {
              if (Object.hasOwn(merged, id)) throw new Error(`Two asset promotions recorded the reference "${id}".`);
              merged[id] = outcome;
            }
          }
          return merged;
        };
      }
      return result;
    },
  };
}
