// A preset's canonical identity: one SHA-256 over the validated, normalized
// preset (readPresetAnswer's `preset`), the supplier's plugin id and version,
// and the identity of every file or URL the preset names. A theme update that
// changes its preset, its version or the bytes behind an asset changes the
// digest; reordered keys or a version 1 preset read as its version 2
// equivalent do not.
//
// The digest is stored with an activation, so its canonical form is pinned by
// a test: changing it makes every installed theme look changed once.
//
// Server only (node:crypto).
import { createHash } from "node:crypto";
import { presetValidator, type Preset } from "./contract";
import type { PresetContract } from "./envelope";

/** Bumped only on a deliberate change to the canonical form. */
const DIGEST_FORM = 1;

export interface DigestInput {
  supplier: { pluginId: string; version: string };
  /** A validated, normalized preset. */
  preset: Preset;
  /**
   * Identity per asset reference id (AssetReference.id), as `<kind>:<value>`:
   * assetIdentity of the bytes, or for a mutable remote asset a revision or
   * content digest (`etag:…`, `revision:…`). A URL is not an identity: the
   * bytes behind it can change while it stays the same, so it is refused.
   */
  assets: Readonly<Record<string, string>>;
}

/** JSON with object keys sorted at every depth and no whitespace. Throws on what JSON cannot hold. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${value} is not a JSON number.`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  throw new Error(`A ${typeof value} is not JSON.`);
}

/** `<kind>:<value>`, where kind is a short lowercase word and not a URL scheme. */
const IDENTITY = /^[a-z][a-z0-9-]*:\S+$/;
const isIdentity = (value: unknown): value is string =>
  typeof value === "string" && IDENTITY.test(value) && !/^https?:/i.test(value);

const sha256 = (data: string | Uint8Array) => `sha256:${createHash("sha256").update(data).digest("hex")}`;

/** An asset's identity from its bytes. */
export function assetIdentity(bytes: Uint8Array): string {
  return sha256(bytes);
}

/**
 * The identity of an asset whose import failed before there were bytes: the
 * failure code and a SHA-256 of where it came from. A refresh that fails the
 * same way keeps the preset's digest; a success, or another failure, changes it.
 */
export function failureIdentity(code: string, source: unknown): string {
  return `failed:${code}:${sha256(canonicalJson(source))}`;
}

/** The preset's canonical digest. Throws when the preset is not valid or an asset identity is missing or extra. */
export function presetDigest(contract: PresetContract, input: DigestInput): string {
  const preset = presetValidator(contract.groups, contract.assets, contract.sections).parse(input.preset);
  const named = contract.assets.flatMap((asset) =>
    Object.hasOwn(preset, asset.key) ? asset.references(preset[asset.key]).map((reference) => reference.id) : [],
  );
  const given = Object.keys(input.assets);
  const missing = named.filter((id) => !isIdentity(input.assets[id]));
  const extra = given.filter((id) => !named.includes(id));
  if (missing.length > 0) throw new Error(`No identity (a content digest or revision, not a URL) for the preset's asset ${missing.join(", ")}.`);
  if (extra.length > 0) throw new Error(`An identity was given for ${extra.join(", ")}, which the preset does not name.`);
  return sha256(
    canonicalJson({
      form: DIGEST_FORM,
      supplier: { pluginId: input.supplier.pluginId, version: input.supplier.version },
      preset,
      assets: Object.fromEntries(named.map((id) => [id, input.assets[id]!])),
    }),
  );
}
