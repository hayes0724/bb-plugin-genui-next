// Importing declarative packs from a local file or an installed provider.
// Server only.
//
// Order (fetch, preview, commit):
// 1. Fetch, outside any transaction: each source is read into packs and gets
//    a digest, the SHA-256 of its parsed packs' JSON. A file arrives as text
//    (the CLI reads it; an RPC carries it); a provider is called through
//    `packs.get`.
// 2. Preview: the catalog change at the head, written nowhere. It reports
//    the effect, the installed revision of every pack named, and the digests.
// 3. Commit: the sources are read again. A source whose digest differs from
//    the previewed one is a `source-changed` conflict with the fresh preview,
//    so a commit installs exactly what was previewed. Then the service
//    applies the change at the head, naming each pack's previewed revision
//    and the previewed effect, in one transaction, and announces it after.
//
// A provider re-import is matched by digest only: nothing records which
// provider brought a pack, so a later import of the same pack ID from
// anywhere is an ordinary revision-checked update.
import { createHash } from "node:crypto";
import { PACKS_METHOD, readPacksCall, type PacksReading } from "../contract/packs";
import type { CatalogChange, CatalogSnapshot } from "./catalog";
import { CUSTOM_PACK_ID } from "./custom";
import type { CatalogIssue, CatalogIssueCode } from "./issues";
import { jsonBytes } from "./pack";
import { GENUI_LIMITS } from "./schema";
import type { CatalogOutcome, CatalogPreview, GenuiService } from "./service";

export type ImportSource = { kind: "file"; name: string; text: string } | { kind: "provider"; pluginId: string };

/** Raw text a file may have before it is parsed: four times the pack limit, which bounds parse cost. */
export const MAX_FILE_TEXT_BYTES = 4 * GENUI_LIMITS.maxPackBytes;
/** A provider answer's packs, once parsed by the call: sixteen times the pack limit, which bounds validation cost. */
export const MAX_PROVIDER_BYTES = 16 * GENUI_LIMITS.maxPackBytes;

interface Fetched {
  packs: unknown[];
  digest: string;
}

/** Calls `packs.get` on an installed plugin; the server binds bb.sdk.plugins.callRpc. */
export type CallPacks = (pluginId: string) => Promise<unknown>;

const digestOf = (packs: unknown[]) => createHash("sha256").update(JSON.stringify(packs)).digest("hex");
const textBytes = (text: string) => Buffer.byteLength(text, "utf8");
const label = (source: ImportSource) => (source.kind === "file" ? source.name : `provider ${source.pluginId}`);

/** One file's text as one pack. Never throws. */
export function readFileText(name: string, text: string): { ok: true; pack: unknown } | { ok: false; issue: CatalogIssue } {
  const bytes = textBytes(text);
  if (bytes > MAX_FILE_TEXT_BYTES) {
    return { ok: false, issue: { code: "too-large", path: name, message: `${name} is ${bytes} bytes; a pack file may be at most ${MAX_FILE_TEXT_BYTES}` } };
  }
  try {
    return { ok: true, pack: JSON.parse(text) as unknown };
  } catch (error) {
    return { ok: false, issue: { code: "invalid-json", path: name, message: `${name} is not JSON: ${error instanceof Error ? error.message : String(error)}` } };
  }
}

const PROVIDER_ISSUE: Readonly<Record<Extract<PacksReading, { status: "unavailable" }>["reason"], CatalogIssueCode>> = {
  invalid_envelope: "invalid-provider-answer",
  unsupported_envelope_version: "invalid-provider-answer",
  no_packs_method: "no-provider-method",
  call_refused: "provider-refused",
  provider_unreachable: "provider-unreachable",
  provider: "provider-unavailable",
};

async function fetchOne(source: ImportSource, callPacks: CallPacks): Promise<{ ok: true; fetched: Fetched } | { ok: false; issues: CatalogIssue[] }> {
  if (source.kind === "file") {
    const read = readFileText(source.name, source.text);
    if (!read.ok) return { ok: false, issues: [read.issue] };
    return { ok: true, fetched: { packs: [read.pack], digest: digestOf([read.pack]) } };
  }
  const at = label(source);
  const reading = await readPacksCall(() => callPacks(source.pluginId));
  if (reading.status === "none") {
    return { ok: false, issues: [{ code: "provider-none", path: at, message: `${source.pluginId} serves no packs` }] };
  }
  if (reading.status === "unavailable") {
    const why = reading.providerReason === undefined ? reading.reason : `${reading.reason} ${reading.providerReason}`;
    return {
      ok: false,
      issues: [{ code: PROVIDER_ISSUE[reading.reason], path: reading.path === undefined ? at : `${at}: ${reading.path}`, message: `${source.pluginId}: ${reading.message} (${why})` }],
    };
  }
  const bytes = jsonBytes(reading.packs);
  if (bytes > MAX_PROVIDER_BYTES) {
    return { ok: false, issues: [{ code: "too-large", path: at, message: `${source.pluginId} answered ${bytes} bytes of packs; the most is ${MAX_PROVIDER_BYTES}` }] };
  }
  const local = reading.packs.findIndex((pack) => typeof pack === "object" && pack !== null && (pack as { id?: unknown }).id === CUSTOM_PACK_ID);
  if (local >= 0) {
    return {
      ok: false,
      issues: [{ code: "local-pack", packId: CUSTOM_PACK_ID, path: `${at}: packs[${local}]`, message: `${source.pluginId} cannot install the local ${CUSTOM_PACK_ID} pack` }],
    };
  }
  return { ok: true, fetched: { packs: reading.packs, digest: digestOf(reading.packs) } };
}

/** Every source, in order; any failure fails the whole import with every source's issues. */
async function fetchAll(sources: readonly ImportSource[], callPacks: CallPacks): Promise<{ ok: true; fetched: Fetched[] } | { ok: false; issues: CatalogIssue[] }> {
  if (sources.length === 0) return { ok: false, issues: [{ code: "invalid-pack", message: "Name at least one file or provider to import" }] };
  const results = await Promise.all(sources.map((source) => fetchOne(source, callPacks)));
  const issues = results.flatMap((result) => (result.ok ? [] : result.issues));
  if (issues.length) return { ok: false, issues };
  return { ok: true, fetched: results.map((result) => (result as { ok: true; fetched: Fetched }).fetched) };
}

const packIdOf = (pack: unknown) => {
  const id = typeof pack === "object" && pack !== null ? (pack as { id?: unknown }).id : undefined;
  return typeof id === "string" ? id : undefined;
};

/** Each pack as an install; with `expected`, naming the previewed revision of each pack it knows. */
const installs = (fetched: readonly Fetched[], expected?: Readonly<Record<string, number | null>>): CatalogChange[] =>
  fetched.flatMap(({ packs }) =>
    packs.map((pack): CatalogChange => {
      const id = packIdOf(pack);
      return expected !== undefined && id !== undefined && Object.hasOwn(expected, id) ? { op: "install", pack, expected: expected[id]! } : { op: "install", pack };
    }),
  );

/**
 * An installed pack as JSON text, exactly as stored: importing it back
 * changes nothing. A custom recipe keeps its version, so its definition
 * revision survives the trip. `null` when the pack is not installed.
 */
export function exportPack(catalog: CatalogSnapshot, packId: string): string | null {
  const pack = catalog.packs.get(packId);
  return pack === undefined ? null : `${JSON.stringify(pack, null, 2)}\n`;
}

/** An installed plugin that offers packs: its ID and the name BB gives it. */
export interface PackProvider {
  pluginId: string;
  name: string;
}

export type ProvidersAnswer = { ok: true; plugins: PackProvider[] } | { ok: false; message: string };

/** One published RPC method, as BB's discovery lists it; only these fields are read. */
export interface PublishedMethod {
  pluginId: string;
  displayName: string;
  method: string;
}

/**
 * The plugins Settings may import from: every plugin that publishes
 * `packs.get` (registered discoverable), except `selfId`, once each, by name
 * then ID. Discovery lists only what is loaded now; the CLI's --provider
 * calls any plugin ID. A failed discovery is an answer, never a throw.
 */
export async function listProviders(discover: (method: string) => Promise<readonly PublishedMethod[]>, selfId: string): Promise<ProvidersAnswer> {
  let published: readonly PublishedMethod[];
  try {
    published = await discover(PACKS_METHOD);
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  const byId = new Map<string, PackProvider>();
  for (const entry of published) {
    if (entry.method !== PACKS_METHOD || entry.pluginId === selfId || byId.has(entry.pluginId)) continue;
    byId.set(entry.pluginId, { pluginId: entry.pluginId, name: entry.displayName });
  }
  const plugins = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name) || (a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0));
  return { ok: true, plugins };
}

export type ImportOutcome =
  | (Extract<CatalogOutcome, { ok: true }> & { digests: string[] })
  | Exclude<CatalogOutcome, { ok: true }>
  | {
      ok: false;
      code: "conflict";
      reason: "source-changed";
      /** Indexes of the sources whose content differs from the preview. */
      sources: number[];
      preview: CatalogPreview;
      revision: number;
    };

export interface ImportCommit {
  sources: readonly ImportSource[];
  /** The installed revision of each pack, as the preview reported it. */
  expected: Readonly<Record<string, number | null>>;
  preview: CatalogPreview;
  /** The digest of each source, as the preview reported them. */
  digests: readonly string[];
}

export interface Importer {
  preview(sources: readonly ImportSource[]): Promise<ImportOutcome>;
  commit(commit: ImportCommit): Promise<ImportOutcome>;
}

export function createImporter(genui: GenuiService, callPacks: CallPacks): Importer {
  return {
    async preview(sources) {
      const read = await fetchAll(sources, callPacks);
      if (!read.ok) return { ok: false, code: "invalid", issues: read.issues };
      const outcome = genui.previewCatalog(installs(read.fetched));
      return outcome.ok ? { ...outcome, digests: read.fetched.map((f) => f.digest) } : outcome;
    },

    async commit({ sources, expected, preview, digests }) {
      const read = await fetchAll(sources, callPacks);
      if (!read.ok) return { ok: false, code: "invalid", issues: read.issues };
      // A changed source first: what the person reviewed is not what would be installed.
      const moved = read.fetched.flatMap((f, k) => (f.digest === digests[k] ? [] : [k]));
      if (moved.length || digests.length !== read.fetched.length) {
        const fresh = genui.previewCatalog(installs(read.fetched));
        if (!fresh.ok) return fresh;
        return { ok: false, code: "conflict", reason: "source-changed", sources: moved, preview: fresh.preview, revision: fresh.revision };
      }
      const changes = installs(read.fetched, expected);
      // A pack the preview never named has no revision to commit against. One without an ID is the catalog's to refuse.
      const unnamed = changes.flatMap((change, k) => (change.op === "install" && change.expected === undefined && packIdOf(change.pack) !== undefined ? [k] : []));
      if (unnamed.length) {
        return {
          ok: false,
          code: "invalid",
          issues: unnamed.map((k) => ({ code: "invalid-pack" as const, path: `changes[${k}].expected`, message: "The commit names no previewed revision for this pack; preview it first" })),
        };
      }
      const outcome = genui.changeCatalog(changes, preview);
      return outcome.ok ? { ...outcome, digests: read.fetched.map((f) => f.digest) } : outcome;
    },
  };
}
