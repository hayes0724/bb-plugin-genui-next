// The caller's side of `preset.get`: what GenUI Next accepts from a theme and
// how it reads it.
//
// - presetAnswerSchema: the outputSchema for bb.sdk.plugins.callRpc. It takes
//   a version 1 envelope (ok, none or unavailable), an envelope of a newer
//   version, or a legacy unwrapped version 1 preset, and keeps every unknown
//   JSON field at every depth, so nothing is lost before readPresetAnswer.
// - readPresetAnswer: one versioned result, ok, none or unavailable, and never
//   throws. Known values are checked strictly: a mismatched theme id, a bad
//   known type, or an unsupported envelope or preset major makes the whole
//   answer unavailable. Unknown optional paths are lenient: each is reported
//   as unsupported and the supported paths still apply.
//
// A version 1 preset is adapted to the version 2 form first (adaptV1). The
// only difference that matters is null for an asset that declares
// `v1NullMeansOmitted` (the background clip): version 1 used null for "no
// clip", so it is read as omitted, while a version 2 null clears.
//
// Shared by the server and the app bundle: no Node or SDK runtime imports.
import { z } from "zod";
import {
  ENVELOPE_VERSION,
  familyEntries,
  FamilyNode,
  isLocalThemeId,
  ownerTrees,
  PRESET_VERSION,
  type LeafValues,
  type Preset,
  type PresetAsset,
  type PresetSection,
  presetFromValues,
  registryLookup,
  type SettingsTree,
} from "./contract";
import type { AnySettingsGroup } from "./descriptor";

/** The settings groups, sections and asset declarations a reader checks a preset against. */
export interface PresetContract {
  groups: readonly AnySettingsGroup[];
  assets: readonly PresetAsset[];
  sections?: readonly PresetSection[];
}

const LEGACY_VERSION = 1;
const REASON = /^[a-z][a-z0-9_]*$/;

// ---- Transport -------------------------------------------------------------------

const jsonObject = z.record(z.string(), z.json());
const envelopeBase = { envelopeVersion: z.literal(ENVELOPE_VERSION), themeId: z.string() };

/**
 * The outputSchema for `preset.get`. Shapes are checked only as far as telling
 * the variants apart; every field, known or not, passes through unchanged.
 */
export const presetAnswerSchema = z.union([
  z.discriminatedUnion("status", [
    z.looseObject({ ...envelopeBase, status: z.literal("ok"), preset: jsonObject }).catchall(z.json()),
    z.looseObject({ ...envelopeBase, status: z.literal("none") }).catchall(z.json()),
    z.looseObject({ ...envelopeBase, status: z.literal("unavailable"), reason: z.string() }).catchall(z.json()),
  ]),
  z
    .looseObject({ envelopeVersion: z.number().int().refine((version) => version !== ENVELOPE_VERSION) })
    .catchall(z.json()),
  z.looseObject({ version: z.literal(LEGACY_VERSION), themeId: z.string() }).catchall(z.json()),
]);

export type PresetAnswer = z.infer<typeof presetAnswerSchema>;

// ---- Results ---------------------------------------------------------------------

export type UnavailableReason =
  /** The requested id is not a local manifest theme id. */
  | "invalid_theme_id"
  /** The answer is not an envelope or a legacy preset, or an envelope field is wrong. */
  | "invalid_envelope"
  | "unsupported_envelope_version"
  /** The envelope or the preset names another theme than the one requested. */
  | "theme_mismatch"
  | "unsupported_version"
  /** A known path holds a value its schema refuses. */
  | "invalid_preset"
  /** The theme answered unavailable itself; see supplierReason. */
  | "supplier";

export type PresetReading =
  | {
      status: "ok";
      themeId: string;
      source: "v1" | "v2";
      /** The validated, supported preset: sparse, in registry order. What the digest hashes. */
      preset: Preset;
      /** The leaves the preset sets, by leaf path. */
      values: LeafValues;
      /** The asset declarations the preset sets, by key; null clears. An omitted key inherits. */
      assets: Readonly<Record<string, unknown>>;
      /** Preset paths no registered leaf or declaration knows, dotted; sorted. */
      unsupported: Array<{ path: string }>;
      /** The preset as received in its version 2 form, unknown fields kept. */
      document: Readonly<Record<string, unknown>>;
    }
  | { status: "none"; themeId: string }
  | {
      status: "unavailable";
      themeId: string;
      reason: UnavailableReason;
      /** Where in the answer, dotted; for `supplier`, the theme's own path. */
      path?: string;
      message: string;
      supplierReason?: string;
    };

type Unavailable = Extract<PresetReading, { status: "unavailable" }>;

class Refusal extends Error {
  constructor(
    readonly reason: UnavailableReason,
    readonly path: string | undefined,
    message: string,
    readonly supplierReason?: string,
  ) {
    super(message);
  }
}

function refuse(reason: UnavailableReason, path: string | undefined, message: string, supplierReason?: string): never {
  throw new Refusal(reason, path, message, supplierReason);
}

type JsonRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const join = (prefix: string, key: string) => (prefix === "" ? key : `${prefix}.${key}`);

// ---- Reading -----------------------------------------------------------------------

/**
 * Reads a theme's answer to `preset.get({themeId: requested})`. Never throws:
 * anything that cannot be applied is `unavailable` with a stable reason.
 */
export function readPresetAnswer(contract: PresetContract, requested: string, answer: unknown): PresetReading {
  try {
    if (!isLocalThemeId(requested)) {
      refuse("invalid_theme_id", undefined, `${JSON.stringify(requested)} is not a local theme id.`);
    }
    return readAnswer(contract, requested, answer);
  } catch (error) {
    if (!(error instanceof Refusal)) {
      // Not reachable with JSON input; kept so the reader never throws.
      return { status: "unavailable", themeId: requested, reason: "invalid_envelope", message: String(error) };
    }
    const unavailable: Unavailable = { status: "unavailable", themeId: requested, reason: error.reason, message: error.message };
    if (error.path !== undefined) unavailable.path = error.path;
    if (error.supplierReason !== undefined) unavailable.supplierReason = error.supplierReason;
    return unavailable;
  }
}

function readAnswer(contract: PresetContract, requested: string, answer: unknown): PresetReading {
  if (!isRecord(answer)) return refuse("invalid_envelope", undefined, "The answer is not a JSON object.");
  if (!Object.hasOwn(answer, "envelopeVersion")) {
    if (Object.hasOwn(answer, "version") && answer.version === LEGACY_VERSION) {
      return readPreset(contract, requested, adaptV1(contract, answer), "v1", "");
    }
    return refuse(
      "invalid_envelope",
      Object.hasOwn(answer, "version") ? "envelopeVersion" : undefined,
      "The answer is neither an envelope nor an unwrapped version 1 preset.",
    );
  }

  const version = answer.envelopeVersion;
  if (typeof version !== "number" || !Number.isInteger(version)) {
    refuse("invalid_envelope", "envelopeVersion", "The envelope version is not an integer.");
  }
  if (version !== ENVELOPE_VERSION) {
    refuse("unsupported_envelope_version", "envelopeVersion", `Envelope version ${version} is not supported.`);
  }
  if (typeof answer.themeId !== "string") refuse("invalid_envelope", "themeId", "The envelope names no theme.");
  if (answer.themeId !== requested) {
    refuse("theme_mismatch", "themeId", `The envelope is for ${JSON.stringify(answer.themeId)}, not ${JSON.stringify(requested)}.`);
  }

  switch (answer.status) {
    case "none":
      return { status: "none", themeId: requested };
    case "unavailable": {
      if (typeof answer.reason !== "string" || !REASON.test(answer.reason)) {
        refuse("invalid_envelope", "reason", "An unavailable answer needs a stable, lower snake case reason.");
      }
      const reason = answer.reason as string;
      const message = typeof answer.message === "string" && answer.message !== "" ? answer.message : `The theme reports ${reason}.`;
      return refuse("supplier", typeof answer.path === "string" && answer.path !== "" ? answer.path : undefined, message, reason);
    }
    case "ok":
      if (!isRecord(answer.preset)) return refuse("invalid_envelope", "preset", "An ok answer needs a preset object.");
      return readPreset(contract, requested, answer.preset, "v2", "preset");
    default:
      return refuse("invalid_envelope", "status", `Status ${JSON.stringify(answer.status)} is not ok, none or unavailable.`);
  }
}

/** A version 1 preset in its version 2 form: a null for a `v1NullMeansOmitted` asset is dropped. */
function adaptV1(contract: PresetContract, legacy: JsonRecord): JsonRecord {
  const adapted: JsonRecord = { ...legacy, version: PRESET_VERSION };
  for (const asset of contract.assets) {
    if (asset.v1NullMeansOmitted === true && Object.hasOwn(adapted, asset.key) && adapted[asset.key] === null) {
      delete adapted[asset.key];
    }
  }
  return adapted;
}

/** Most levels an unknown subtree is walked; deeper, the rest is one path. */
const MAX_UNKNOWN_DEPTH = 32;

/** Leaves of an unknown subtree: objects are walked, anything else (lists included) is one path. Empty objects set nothing. */
function unknownPaths(value: unknown, path: string, out: string[], depth = 0): void {
  if (!isRecord(value) || depth >= MAX_UNKNOWN_DEPTH) {
    out.push(path);
    return;
  }
  for (const [key, child] of Object.entries(value)) unknownPaths(child, join(path, key), out, depth + 1);
}

function readPreset(
  contract: PresetContract,
  requested: string,
  document: JsonRecord,
  source: "v1" | "v2",
  at: string,
): PresetReading {
  const where = (path: string) => join(at, path);
  const version = document.version;
  if (typeof version !== "number" || !Number.isInteger(version)) {
    refuse("invalid_preset", where("version"), "The preset version is not an integer.");
  }
  if (version !== PRESET_VERSION) refuse("unsupported_version", where("version"), `Preset version ${version} is not supported.`);
  if (typeof document.themeId !== "string") refuse("invalid_preset", where("themeId"), "The preset names no theme.");
  if (document.themeId !== requested) {
    refuse("theme_mismatch", where("themeId"), `The preset is for ${JSON.stringify(document.themeId)}, not ${JSON.stringify(requested)}.`);
  }

  const values: Record<string, unknown> = {};
  const assets: Record<string, unknown> = {};
  const unsupported: string[] = [];
  const sections = contract.sections ?? [];
  const lookup = registryLookup(contract.groups, sections);
  const trees = new Map(ownerTrees(contract.groups, sections).map(({ owner, tree }) => [owner, tree]));
  const declared = new Map(contract.assets.map((asset) => [asset.key, asset]));

  /** A known path's value, checked strictly through the registry lookup. */
  const take = (settingPath: string, child: unknown, at: string): void => {
    const parsed = lookup.specFor(settingPath)!.schema.safeParse(child);
    if (!parsed.success) refuse("invalid_preset", where(at), `${at}: ${parsed.error.issues[0]?.message ?? "not allowed"}.`);
    values[settingPath] = parsed.data;
  };

  const readTree = (tree: SettingsTree, value: unknown, path: string): void => {
    if (!isRecord(value)) refuse("invalid_preset", where(path), `${path} is not an object.`);
    for (const [key, child] of Object.entries(value as JsonRecord)) {
      const node = tree.get(key);
      const childPath = join(path, key);
      if (node === undefined) unknownPaths(child, childPath, unsupported);
      else if (node instanceof Map) readTree(node, child, childPath);
      else if (node instanceof FamilyNode) readFamily(node, child, childPath);
      else take(node.path, child, childPath);
    }
  };

  /** A family's record node: each key whole; one the family does not accept is unsupported. */
  const readFamily = (node: FamilyNode, value: unknown, path: string): void => {
    if (!isRecord(value)) refuse("invalid_preset", where(path), `${path} is not an object.`);
    for (const entry of familyEntries(node.family, value as JsonRecord)) {
      const entryPath = entry.segments.reduce(join, path);
      if ("notObject" in entry) refuse("invalid_preset", where(entryPath), `${entryPath} is not an object.`);
      const settingPath = `${node.family.prefix}${entry.key}`;
      if (lookup.specFor(settingPath) === undefined) unknownPaths(entry.value, entryPath, unsupported);
      else take(settingPath, entry.value, entryPath);
    }
  };

  for (const [key, value] of Object.entries(document)) {
    if (key === "version" || key === "themeId") continue;
    if (key === "settings") {
      if (!isRecord(value)) refuse("invalid_preset", where("settings"), "settings is not an object.");
      for (const [owner, leaves] of Object.entries(value as JsonRecord)) {
        const tree = trees.get(owner);
        if (tree === undefined) unknownPaths(leaves, `settings.${owner}`, unsupported);
        else readTree(tree, leaves, `settings.${owner}`);
      }
      continue;
    }
    const asset = declared.get(key);
    if (asset === undefined) {
      unknownPaths(value, key, unsupported);
      continue;
    }
    assets[key] = readAsset(asset, value, unsupported, where);
  }

  const preset: Preset = {
    ...presetFromValues(contract.groups, requested, values, sections),
    ...Object.fromEntries(contract.assets.filter((asset) => Object.hasOwn(assets, asset.key)).map((asset) => [asset.key, assets[asset.key]])),
  };
  return {
    status: "ok",
    themeId: requested,
    source,
    preset,
    values,
    assets,
    unsupported: unsupported.sort().map((path) => ({ path })),
    document,
  };
}

/** An asset's value with keys outside its objectKeys reported and dropped, then checked strictly. */
function readAsset(asset: PresetAsset, value: unknown, unsupported: string[], where: (path: string) => string): unknown {
  let candidate = value;
  if (isRecord(value)) {
    const known = Object.entries(value).filter(([key]) => asset.objectKeys.includes(key));
    for (const [key, child] of Object.entries(value)) {
      if (!asset.objectKeys.includes(key)) unknownPaths(child, `${asset.key}.${key}`, unsupported);
    }
    candidate = Object.fromEntries(known);
  }
  const parsed = asset.schema.safeParse(candidate);
  if (!parsed.success) {
    // Zod reports a union failure inside the one branch whose shape matched,
    // and at the value itself when none or several did.
    const issue = parsed.error.issues[0];
    const path = issue === undefined || issue.path.length === 0 ? asset.key : `${asset.key}.${issue.path.join(".")}`;
    refuse("invalid_preset", where(path), `${path}: ${issue?.message ?? "not allowed"}.`);
  }
  return parsed.data;
}
