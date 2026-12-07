// The revisioned catalog of installed packs. Shared by the server and the app
// bundle: pure data and logic, no storage and no UI language.
//
// A snapshot is immutable. A change is a batch of pack installs and removals
// prepared against an expected revision. The whole batch is validated against
// the resulting catalog; if anything fails, nothing changes and the caller
// keeps the last good snapshot. Activation (which installed contracts are
// enabled) is resolved elsewhere on top of a snapshot.
//
// The ledger remembers every contract ever committed, with its alias and its
// last committed descriptor, after its pack is removed too. It keeps an alias
// from ever naming a different contract and checks a reinstall against what
// old replies were written for.
import { checkCompatibility } from "./compat";
import type { CatalogIssue } from "./issues";
import { canonicalJson, packByteIssues, validatePack } from "./pack";
import {
  GENUI_LIMITS,
  compareVersions,
  descriptorSchema,
  parseContractId,
  type Descriptor,
  type Pack,
  type PackInput,
  type RecipeNode,
} from "./schema";
import { flowIssue } from "./flow";
import { compileSignature, validateProps, validateValue, type CallNode, type ContractSignature } from "./signature";
import { z } from "zod";

export interface CatalogEnvironment {
  /** This engine's version, compared with each pack's `minEngineVersion`. */
  engineVersion: string;
  /** Native renderer keys compiled into this engine. */
  nativeRenderers: ReadonlySet<string>;
}

/** What the ledger keeps for each contract ever committed. */
export interface LedgerRecord {
  contractId: string;
  alias: string;
  packId: string;
  descriptor: Descriptor;
}

/** Plain, JSON-safe catalog contents. */
export interface CatalogState {
  revision: number;
  /** Sorted by pack ID. */
  packs: Pack[];
  /** Sorted by contract ID. */
  ledger: LedgerRecord[];
}

export interface LedgerEntry extends Readonly<LedgerRecord> {
  /** Whether an installed pack currently declares the contract. */
  readonly installed: boolean;
}

export interface ImplementationEntry {
  readonly contractId: string;
  readonly implementationId: string;
  /** The pack that declares this implementation. */
  readonly packId: string;
  readonly kind: "native" | "recipe";
  readonly rendererKey?: string;
  readonly version: string;
  /** The descriptor's own implementation, as opposed to a binding. */
  readonly canonical: boolean;
  /** Whether this engine can render it: its contract is available and, for a binding, its renderer ships. */
  readonly available: boolean;
}

export interface ContractEntry {
  readonly id: string;
  readonly alias: string;
  readonly packId: string;
  readonly descriptor: Descriptor;
  readonly signature: ContractSignature;
  /** The canonical implementation first, then bindings in pack order. */
  readonly implementations: readonly ImplementationEntry[];
  /**
   * Whether this engine can serve the contract: its pack is available and so is
   * every contract it depends on. An unavailable contract stays installed (its
   * ID and alias stay reserved) but cannot be called.
   */
  readonly available: boolean;
  readonly unavailableReason?: string;
}

/**
 * An immutable snapshot. Its lookups are read-only at runtime (no `set`,
 * `delete` or `clear`) and every entry in them is frozen.
 */
export interface CatalogSnapshot {
  readonly revision: number;
  readonly state: Readonly<CatalogState>;
  readonly packs: ReadonlyMap<string, Pack>;
  /** Installed contracts in pack order, then declaration order. */
  readonly contracts: ReadonlyMap<string, ContractEntry>;
  /** Alias → contract ID for installed contracts. */
  readonly aliases: ReadonlyMap<string, string>;
  readonly ledger: ReadonlyMap<string, LedgerEntry>;
  /**
   * Installed packs this engine cannot serve, with the reason: a canonical
   * renderer it does not ship, or a newer engine version required.
   */
  readonly unavailablePacks: ReadonlyMap<string, string>;
}

/** A frozen map view with no way to change it. */
class ReadonlyIndex<K, V> implements ReadonlyMap<K, V> {
  readonly #map: Map<K, V>;

  constructor(entries: Iterable<readonly [K, V]>) {
    this.#map = new Map(entries);
    Object.freeze(this);
  }

  get size(): number {
    return this.#map.size;
  }
  get(key: K): V | undefined {
    return this.#map.get(key);
  }
  has(key: K): boolean {
    return this.#map.has(key);
  }
  keys(): MapIterator<K> {
    return this.#map.keys();
  }
  values(): MapIterator<V> {
    return this.#map.values();
  }
  entries(): MapIterator<[K, V]> {
    return this.#map.entries();
  }
  forEach(callback: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown): void {
    this.#map.forEach((value, key) => callback.call(thisArg, value, key, this));
  }
  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.#map.entries();
  }
}
Object.freeze(ReadonlyIndex.prototype);

/**
 * One pack install or removal. `expected` is the pack's installed revision the
 * change was prepared against (`null`: not installed). It is checked before
 * anything else, so a change from a revision that is gone is stale even if
 * its pack is identical to the installed one. Without it nothing is checked
 * (the built-in path). Every change in a batch that touches one pack must
 * name the same `expected`, or none.
 */
export type CatalogChange =
  | { op: "install"; pack: unknown; expected?: number | null }
  | { op: "remove"; packId: string; expected?: number };

export type CatalogResult =
  | { ok: true; snapshot: CatalogSnapshot; changed: boolean }
  /** `snapshot` is the unchanged last good snapshot. */
  | { ok: false; snapshot: CatalogSnapshot; issues: CatalogIssue[] };

export interface ApplyOptions {
  expectedRevision: number;
  env: CatalogEnvironment;
  /**
   * The packs the engine ships. A change may not remove one, may install one
   * only exactly as shipped, and no other pack may claim an alias one ships.
   * Omitted, every pack is ordinary (the tests' fixtures).
   */
  builtins?: readonly PackInput[];
}

interface Reserved {
  packs: ReadonlyMap<string, Pack>;
  /** Alias → the built-in pack that ships it. */
  aliases: ReadonlyMap<string, string>;
}

/** The built-ins as validated packs, cached per list. A built-in that does not validate reserves nothing. */
const reservedCache = new WeakMap<readonly PackInput[], Reserved>();
function reservedBy(builtins: readonly PackInput[] | undefined): Reserved | null {
  if (builtins === undefined) return null;
  let reserved = reservedCache.get(builtins);
  if (reserved === undefined) {
    const packs = new Map<string, Pack>();
    const aliases = new Map<string, string>();
    for (const input of builtins) {
      const result = validatePack(input);
      if (!result.ok) continue;
      packs.set(result.pack.id, result.pack);
      for (const descriptor of result.pack.components) aliases.set(descriptor.alias, result.pack.id);
    }
    reserved = { packs, aliases };
    reservedCache.set(builtins, reserved);
  }
  return reserved;
}

const EMPTY = buildSnapshot(0, [], new Map(), { engineVersion: "0.0.0", nativeRenderers: new Set() });

export function emptyCatalog(): CatalogSnapshot {
  return EMPTY;
}

export function applyCatalogChanges(
  current: CatalogSnapshot,
  changes: readonly CatalogChange[],
  { expectedRevision, env, builtins }: ApplyOptions,
): CatalogResult {
  const reserved = reservedBy(builtins);
  const fail = (issues: CatalogIssue[]): CatalogResult => ({ ok: false, snapshot: current, issues });
  if (expectedRevision !== current.revision) {
    return fail([
      {
        code: "stale-revision",
        message: `The change was prepared against revision ${expectedRevision}; the catalog is at ${current.revision}`,
      },
    ]);
  }

  const draft = new Map(current.packs);
  const touched = new Set<string>();
  const installedAt = new Map<string, string>();
  const issues: CatalogIssue[] = [];
  const named = new Map<string, number | null | undefined>();
  const checkExpected = (packId: string, expected: number | null | undefined, at: string) => {
    if (named.has(packId)) {
      if (named.get(packId) !== expected) {
        issues.push({ code: "invalid-pack", packId, path: `${at}.expected`, message: `Changes to ${packId} in one batch name different revisions` });
      }
      return;
    }
    named.set(packId, expected);
    if (expected === undefined) return;
    const actual = current.packs.get(packId)?.revision ?? null;
    if (actual !== expected) {
      issues.push({
        code: "stale-pack",
        packId,
        path: `${at}.expected`,
        message: `The change was prepared against ${packId} ${expected === null ? "not installed" : `revision ${expected}`}; it is ${actual === null ? "not installed" : `at revision ${actual}`}`,
      });
    }
  };
  changes.forEach((change, k) => {
    const at = `changes[${k}]`;
    if (change.op === "remove") {
      checkExpected(change.packId, change.expected, at);
      if (reserved?.packs.has(change.packId)) {
        issues.push({ code: "builtin-pack", packId: change.packId, path: at, message: `${change.packId} ships with the engine and cannot be removed; turn it off instead` });
      } else if (!draft.delete(change.packId)) {
        issues.push({ code: "unknown-pack", packId: change.packId, path: at, message: `${change.packId} is not installed` });
      } else {
        touched.add(change.packId);
      }
      return;
    }
    const result = validatePack(change.pack);
    if (!result.ok) {
      for (const issue of result.issues) issues.push({ ...issue, path: issue.path ? `${at}.pack.${issue.path}` : `${at}.pack` });
      return;
    }
    const pack = result.pack;
    checkExpected(pack.id, change.expected, at);
    if (reserved !== null) {
      const shipped = reserved.packs.get(pack.id);
      if (shipped !== undefined && !deepEqual(shipped, pack)) {
        return void issues.push({ code: "builtin-pack", packId: pack.id, path: `${at}.pack`, message: `${pack.id} ships with the engine and cannot be replaced` });
      }
      if (shipped === undefined) {
        const claimed = pack.components.findIndex((descriptor) => reserved.aliases.has(descriptor.alias));
        if (claimed >= 0) {
          const alias = pack.components[claimed]!.alias;
          return void issues.push({
            code: "reserved-alias",
            packId: pack.id,
            contractId: pack.components[claimed]!.id,
            path: `${at}.pack.components[${claimed}].alias`,
            message: `${alias} is reserved by the built-in ${reserved.aliases.get(alias)} pack`,
          });
        }
      }
    }
    const engineIssue = checkEngine(pack, env, `${at}.pack.minEngineVersion`);
    if (engineIssue) return void issues.push(engineIssue);
    draft.set(pack.id, pack);
    touched.add(pack.id);
    installedAt.set(pack.id, `${at}.pack`);
  });
  if (issues.length) return fail(issues);

  // Judge each pack by where the batch leaves it, however the batch spells it:
  // a removal and reinstall is an update like any other.
  for (const id of touched) {
    const committed = current.packs.get(id);
    const next = draft.get(id);
    if (!committed || !next) continue;
    if (deepEqual(committed, next)) {
      draft.set(id, committed);
      touched.delete(id);
    } else if (next.revision <= committed.revision) {
      issues.push({
        code: "invalid-revision",
        packId: id,
        path: `${installedAt.get(id)!}.revision`,
        message:
          next.revision < committed.revision
            ? `${id} revision ${next.revision} is older than installed revision ${committed.revision}`
            : `${id} changed without raising its revision from ${committed.revision}`,
      });
    }
  }
  if (issues.length) return fail(issues);

  // Byte limits hold for what this change brings in; restore never applies them.
  for (const id of touched) {
    const next = draft.get(id);
    if (!next) continue;
    const base = installedAt.get(id)!;
    for (const issue of packByteIssues(next)) issues.push({ ...issue, path: issue.path ? `${base}.${issue.path}` : base });
  }
  if (issues.length) return fail(issues);

  const packs = [...draft.values()].sort((a, b) => compare(a.id, b.id));
  if (packs.length === current.packs.size && packs.every((p) => current.packs.get(p.id) === p)) {
    return { ok: true, snapshot: current, changed: false };
  }

  const ledger = new Map(current.state.ledger.map((r) => [r.contractId, r]));
  const catalogIssues = validateCatalog(packs, ledger, touched);
  if (catalogIssues.length) return fail(catalogIssues);
  // The engine's limits refuse only what this change brings in; packs already
  // installed that it cannot serve become unavailable instead.
  const engineIssues = environmentIssues(packs, env).filter((issue) => touched.has(issue.packId!));
  if (engineIssues.length) return fail(engineIssues);
  return { ok: true, snapshot: buildSnapshot(current.revision + 1, packs, ledger, env), changed: true };
}

const stateSchema = z.strictObject({
  revision: z.number().int().min(0),
  packs: z.array(z.unknown()),
  ledger: z.array(
    z.strictObject({
      contractId: z.string(),
      alias: z.string(),
      packId: z.string(),
      descriptor: descriptorSchema,
    }),
  ),
});

/**
 * Rebuilds a snapshot from saved state and validates its structure in full.
 * What this engine cannot serve (a renderer it does not ship, a newer engine
 * required) does not fail the restore: those packs are marked unavailable,
 * stay installed and become available again under an engine that serves them.
 * A structural failure carries the empty catalog; the caller decides how to
 * recover.
 */
export function restoreCatalog(input: unknown, env: CatalogEnvironment): CatalogResult {
  const fail = (issues: CatalogIssue[]): CatalogResult => ({ ok: false, snapshot: EMPTY, issues });
  const parsed = stateSchema.safeParse(input);
  if (!parsed.success) {
    return fail(parsed.error.issues.map((i) => ({ code: "invalid-state", message: i.message, path: i.path.join(".") })));
  }
  const issues: CatalogIssue[] = [];
  // Ledger records are the only memory of removed contracts, so check each
  // one's identity against its own descriptor and against the others first.
  const ledgerIds = new Set<string>();
  const ledgerAliases = new Map<string, string>();
  parsed.data.ledger.forEach((record, i) => {
    const path = `ledger[${i}]`;
    const { descriptor } = record;
    if (
      record.contractId !== descriptor.id ||
      record.alias !== descriptor.alias ||
      record.packId !== parseContractId(descriptor.id)?.packId
    ) {
      issues.push({
        code: "invalid-state",
        contractId: record.contractId,
        path,
        message: `Ledger record ${record.contractId} (${record.alias}, pack ${record.packId}) disagrees with its descriptor ${descriptor.id} (${descriptor.alias})`,
      });
    }
    if (ledgerIds.has(record.contractId)) {
      issues.push({ code: "invalid-state", contractId: record.contractId, path, message: `Ledger lists ${record.contractId} twice` });
    }
    ledgerIds.add(record.contractId);
    const owner = ledgerAliases.get(record.alias);
    if (owner !== undefined && owner !== record.contractId) {
      issues.push({
        code: "invalid-state",
        contractId: record.contractId,
        path,
        message: `Ledger gives alias ${record.alias} to both ${owner} and ${record.contractId}`,
      });
    }
    ledgerAliases.set(record.alias, record.contractId);
  });
  if (issues.length) return fail(issues);

  const packs: Pack[] = [];
  parsed.data.packs.forEach((raw, i) => {
    const result = validatePack(raw);
    if (!result.ok) {
      for (const issue of result.issues) issues.push({ ...issue, path: `packs[${i}]${issue.path ? `.${issue.path}` : ""}` });
      return;
    }
    if (packs.some((p) => p.id === result.pack.id)) {
      issues.push({ code: "invalid-state", packId: result.pack.id, message: `${result.pack.id} appears twice` });
    }
    packs.push(result.pack);
  });
  if (issues.length) return fail(issues);
  packs.sort((a, b) => compare(a.id, b.id));
  const ledger = new Map(parsed.data.ledger.map((r) => [r.contractId, canonicalJson(r)]));
  const catalogIssues = validateCatalog(packs, ledger, new Set(packs.map((p) => p.id)));
  if (catalogIssues.length) return fail(catalogIssues);
  return { ok: true, snapshot: buildSnapshot(parsed.data.revision, packs, ledger, env), changed: false };
}

export interface CatalogStore {
  current(): CatalogSnapshot;
  /** Applies a batch; the current snapshot changes only on success. */
  apply(changes: readonly CatalogChange[], expectedRevision: number): CatalogResult;
}

export function createCatalogStore(env: CatalogEnvironment, initial: CatalogSnapshot = EMPTY): CatalogStore {
  let current = initial;
  return {
    current: () => current,
    apply(changes, expectedRevision) {
      const result = applyCatalogChanges(current, changes, { expectedRevision, env });
      if (result.ok) current = result.snapshot;
      return result;
    },
  };
}

// --- Validation across packs --------------------------------------------------

/** The first engine that honours `stateBindings` (reactive props bound to a reply's `$variables`). */
export const STATE_ENGINE_VERSION = "1.1.0";

/** The first engine that honours declared `actions` (a view raising a typed event, such as a Button's answer). */
export const ACTIONS_ENGINE_VERSION = "1.2.0";

/**
 * The engine a pack needs and why: its `minEngineVersion`, raised to the
 * newest capability it uses, since an older engine would render it without
 * that capability. Binding state needs STATE_ENGINE_VERSION, and declaring
 * an action needs ACTIONS_ENGINE_VERSION; `actions` was accepted and
 * ignored before that. The one rule for installing a pack and for judging
 * one already installed.
 */
export function requiredEngine(pack: Pack): { version: string; because: string } {
  const capabilities: Array<[boolean, string, string]> = [
    [pack.components.some((d) => d.actions.length > 0), ACTIONS_ENGINE_VERSION, "declares actions"],
    [pack.components.some((d) => d.stateBindings.length > 0), STATE_ENGINE_VERSION, "binds state"],
  ];
  for (const [uses, version, what] of capabilities) {
    if (uses && compareVersions(pack.minEngineVersion, version) < 0) {
      return { version, because: `${what}, which needs engine ${version} or later; it asks for ${pack.minEngineVersion}` };
    }
  }
  return { version: pack.minEngineVersion, because: `needs engine ${pack.minEngineVersion} or later` };
}

/** Why this engine cannot serve `pack`, or null when it can. */
function engineProblem(pack: Pack, env: CatalogEnvironment): string | null {
  const needed = requiredEngine(pack);
  if (needed.version !== pack.minEngineVersion) return needed.because;
  return compareVersions(needed.version, env.engineVersion) <= 0 ? null : `${needed.because}; this is ${env.engineVersion}`;
}

function checkEngine(pack: Pack, env: CatalogEnvironment, path: string): CatalogIssue | null {
  const problem = engineProblem(pack, env);
  return problem === null ? null : { code: "engine-too-old", packId: pack.id, path, message: `${pack.id} ${problem}` };
}

/**
 * What this engine cannot serve: a pack that needs a newer engine, a canonical
 * renderer or a binding's renderer it does not ship. Each issue names the pack
 * that declares the problem.
 */
function environmentIssues(packs: readonly Pack[], env: CatalogEnvironment): CatalogIssue[] {
  const issues: CatalogIssue[] = [];
  for (const pack of packs) {
    const engine = checkEngine(pack, env, `${pack.id}.minEngineVersion`);
    if (engine) issues.push(engine);
    pack.components.forEach((descriptor, i) => {
      const impl = descriptor.implementation;
      if (impl.kind === "native" && !env.nativeRenderers.has(impl.rendererKey)) {
        issues.push({
          code: "unknown-native-key",
          packId: pack.id,
          contractId: descriptor.id,
          path: `${pack.id}.components[${i}].implementation.rendererKey`,
          message: `Renderer ${impl.rendererKey} is not part of this engine`,
        });
      }
    });
    pack.bindings.forEach((binding, j) => {
      if (!env.nativeRenderers.has(binding.rendererKey)) {
        issues.push({
          code: "unknown-native-key",
          packId: pack.id,
          contractId: binding.contractId,
          path: `${pack.id}.bindings[${j}]`,
          message: `Renderer ${binding.rendererKey} is not part of this engine`,
        });
      }
    });
  }
  return issues;
}

interface Located {
  descriptor: Descriptor;
  packId: string;
  path: string;
}

/**
 * Structural checks across packs. They hold under any engine; what an engine
 * can serve is `environmentIssues`.
 */
function validateCatalog(
  packs: readonly Pack[],
  ledger: ReadonlyMap<string, LedgerRecord>,
  touched: ReadonlySet<string>,
): CatalogIssue[] {
  const issues: CatalogIssue[] = [];
  // Committed packs first, so a clash is reported against the pack being changed.
  const ordered = [...packs].sort((a, b) => Number(touched.has(a.id)) - Number(touched.has(b.id)));

  const contracts = new Map<string, Located>();
  const aliases = new Map<string, string>();
  const ledgerAliases = new Map([...ledger.values()].map((r) => [r.alias, r.contractId]));
  const implementations = new Map<string, Set<string>>();

  for (const pack of ordered) {
    pack.components.forEach((descriptor, i) => {
      const path = `${pack.id}.components[${i}]`;
      const add = (code: CatalogIssue["code"], message: string, sub = "") =>
        issues.push({ code, packId: pack.id, contractId: descriptor.id, path: path + sub, message });

      if (contracts.has(descriptor.id)) add("duplicate-id", `${descriptor.id} is already installed`, ".id");
      contracts.set(descriptor.id, { descriptor, packId: pack.id, path });

      const owner = aliases.get(descriptor.alias);
      const formerOwner = ledgerAliases.get(descriptor.alias);
      if (owner && owner !== descriptor.id) {
        add("duplicate-alias", `Alias ${descriptor.alias} already names ${owner}`, ".alias");
      } else if (formerOwner && formerOwner !== descriptor.id) {
        add("alias-rebound", `Alias ${descriptor.alias} has named ${formerOwner}; it cannot name another contract`, ".alias");
      }
      aliases.set(descriptor.alias, descriptor.id);
      const record = ledger.get(descriptor.id);
      if (record && !deepEqual(record.descriptor, descriptor)) {
        for (const issue of checkCompatibility(record.descriptor, descriptor)) {
          issues.push({ ...issue, packId: pack.id, path: `${path}.${issue.path ?? ""}`.replace(/\.$/, "") });
        }
      }

      const impl = descriptor.implementation;
      implementations.set(descriptor.id, new Set([impl.implementationId]));
    });
  }

  for (const pack of ordered) {
    pack.bindings.forEach((binding, j) => {
      const path = `${pack.id}.bindings[${j}]`;
      const add = (code: CatalogIssue["code"], message: string) =>
        issues.push({ code, packId: pack.id, contractId: binding.contractId, path, message });
      const ids = implementations.get(binding.contractId);
      if (!ids) return add("missing-dependency", `${binding.contractId} is not installed, so it cannot be bound`);
      if (ids.has(binding.implementationId)) {
        add("duplicate-implementation", `${binding.contractId} already has an implementation ${binding.implementationId}`);
      }
      ids.add(binding.implementationId);
    });
  }

  for (const [id, { descriptor, packId, path }] of contracts) {
    descriptor.dependencies.forEach((dep, k) => {
      if (!contracts.has(dep)) {
        issues.push({
          code: "missing-dependency",
          packId,
          contractId: id,
          path: `${path}.dependencies[${k}]`,
          message: `${id} needs ${dep}, which is not installed`,
        });
      }
    });
  }

  const cycles = findCycles(contracts);
  issues.push(...cycles);
  // Expansion follows dependencies, so it is only defined without loops.
  if (!cycles.length) issues.push(...checkExpandedRecipes(contracts));

  const lookup = (id: string) => contracts.get(id)?.descriptor;
  for (const [id, { descriptor, packId, path }] of contracts) {
    const allowed = new Set([...descriptor.dependencies, ...packs.find((p) => p.id === packId)!.components.map((c) => c.id)]);
    descriptor.examples.forEach((example, k) => {
      for (const message of validateExample(descriptor, example.props, allowed, lookup)) {
        issues.push({ code: "invalid-example", packId, contractId: id, path: `${path}.examples[${k}]`, message });
      }
    });
    if (descriptor.implementation.kind === "recipe") {
      for (const message of checkRecipe(descriptor, descriptor.implementation.template, lookup)) {
        issues.push({ code: "invalid-recipe", packId, contractId: id, path: `${path}.implementation.template`, message });
      }
    }
  }

  return issues;
}

function findCycles(contracts: ReadonlyMap<string, Located>): CatalogIssue[] {
  const issues: CatalogIssue[] = [];
  const state = new Map<string, "open" | "done">();
  const stack: string[] = [];

  const visit = (id: string) => {
    state.set(id, "open");
    stack.push(id);
    for (const dep of contracts.get(id)!.descriptor.dependencies) {
      if (!contracts.has(dep) || dep === id) continue; // missing, or reported by the pack check
      const seen = state.get(dep);
      if (seen === "open") {
        const loop = [...stack.slice(stack.indexOf(dep)), dep];
        const { packId, path } = contracts.get(dep)!;
        issues.push({
          code: "cycle",
          packId,
          contractId: dep,
          path: `${path}.dependencies`,
          message: `Dependencies form a loop: ${loop.join(" → ")}`,
        });
      } else if (!seen) {
        visit(dep);
      }
    }
    stack.pop();
    state.set(id, "done");
  };

  for (const id of contracts.keys()) if (!state.has(id)) visit(id);
  return issues;
}

/**
 * What a recipe becomes once every recipe it uses is expanded, with its own
 * slot inputs left empty.
 */
export interface Expansion {
  nodes: number;
  depth: number;
  /** Own slot input → how many times its content is placed. */
  placements: Map<string, number>;
  /** Own slot input → depth of the deepest node its content is placed under. */
  placementDepth: Map<string, number>;
}

function addPlacement(into: Expansion, input: string, times: number, depth: number): void {
  if (times === 0) return;
  into.placements.set(input, (into.placements.get(input) ?? 0) + times);
  into.placementDepth.set(input, Math.max(into.placementDepth.get(input) ?? 0, depth));
}

/**
 * Bounds each recipe by its full expansion: nested recipes are expanded where
 * they are used, a repeated reference counts each time, and content passed to
 * a slot counts once for every place the slot's recipe puts it. A recipe's own
 * slot input counts as one node per placement, standing in for what a caller
 * will pass.
 */
function checkExpandedRecipes(contracts: ReadonlyMap<string, Located>): CatalogIssue[] {
  const summarize = recipeExpander((id) => contracts.get(id)?.descriptor);
  const issues: CatalogIssue[] = [];
  for (const [id, { descriptor, packId, path }] of contracts) {
    const summary = summarize(descriptor);
    if (!summary) continue;
    let nodes = summary.nodes;
    let depth = summary.depth;
    for (const [input, times] of summary.placements) {
      nodes += times;
      depth = Math.max(depth, summary.placementDepth.get(input)! + 1);
    }
    const add = (message: string) =>
      issues.push({ code: "invalid-recipe", packId, contractId: id, path: `${path}.implementation.template`, message });
    if (nodes > GENUI_LIMITS.maxRecipeNodes) {
      add(`${id} expands to ${nodes} nodes; the limit is ${GENUI_LIMITS.maxRecipeNodes}`);
    }
    if (depth > GENUI_LIMITS.maxRecipeDepth) {
      add(`${id} expands to ${depth} levels; the limit is ${GENUI_LIMITS.maxRecipeDepth}`);
    }
  }
  return issues;
}

/**
 * Each recipe's full expansion (null for a native), memoized: nested recipes
 * expanded where they are used, a slot's content counted once for every
 * place its recipe puts it. The graph must be acyclic.
 */
export function recipeExpander(lookup: (id: string) => Descriptor | undefined): (descriptor: Descriptor) => Expansion | null {
  const summaries = new Map<string, Expansion>();

  const summarize = (descriptor: Descriptor): Expansion | null => {
    if (descriptor.implementation.kind !== "recipe") return null;
    const known = summaries.get(descriptor.id);
    if (known) return known;
    const slotInputs = new Set(descriptor.props.filter((p) => p.type.type === "slot").map((p) => p.name));
    const summary = expand(descriptor.implementation.template, slotInputs);
    summaries.set(descriptor.id, summary);
    return summary;
  };

  const expand = (node: RecipeNode, slotInputs: ReadonlySet<string>): Expansion => {
    const target = lookup(node.use);
    const inner = target ? summarize(target) : null;
    const out: Expansion = {
      nodes: inner?.nodes ?? 1,
      depth: inner?.depth ?? 1,
      placements: new Map(),
      placementDepth: new Map(),
    };
    for (const [name, value] of Object.entries(node.props)) {
      // Where content passed here lands, relative to this node, and how often.
      const times = inner ? (inner.placements.get(name) ?? 0) : 1;
      const at = inner ? (inner.placementDepth.get(name) ?? 0) : 1;
      if (times === 0) continue;
      if ("nodes" in value) {
        for (const child of value.nodes) {
          const e = expand(child, slotInputs);
          out.nodes += times * e.nodes;
          out.depth = Math.max(out.depth, at + e.depth);
          for (const [input, count] of e.placements) addPlacement(out, input, times * count, at + e.placementDepth.get(input)!);
        }
      } else if ("input" in value && slotInputs.has(value.input)) {
        addPlacement(out, value.input, times, at);
      }
    }
    return out;
  };

  return summarize;
}

/**
 * Validates an example's named props against its contract. Slot props hold
 * `{ use, props }` nodes, each checked against its own contract; nodes may use
 * the same pack's contracts or declared dependencies.
 */
function validateExample(
  descriptor: Descriptor,
  props: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  lookup: (id: string) => Descriptor | undefined,
): string[] {
  let nodes = 1;
  let reportedNodes = false;
  const child = (node: CallNode, path: string): string[] => {
    nodes++;
    if (nodes > GENUI_LIMITS.maxExampleNodes) {
      if (reportedNodes) return [];
      reportedNodes = true;
      return [`${path}: more than ${GENUI_LIMITS.maxExampleNodes} components`];
    }
    const target = lookup(node.use);
    if (!allowed.has(node.use) || !target) return [`${path}: ${node.use} is neither in this pack nor a dependency`];
    return validateProps(target.props, node.props, `${path}.`, child);
  };
  return validateProps(descriptor.props, props, "", child);
}

/** Type-checks a recipe template against the contracts it composes. */
function checkRecipe(
  descriptor: Descriptor,
  root: RecipeNode,
  lookup: (id: string) => Descriptor | undefined,
): string[] {
  const messages: string[] = [];
  const own = new Map(descriptor.props.map((p) => [p.name, p]));

  const visit = (node: RecipeNode, path: string) => {
    const target = lookup(node.use);
    if (!target) return; // reported as a missing dependency
    const params = new Map(target.props.map((p) => [p.name, p]));
    for (const name of Object.keys(node.props)) {
      if (!params.has(name)) messages.push(`${path}${name}: ${node.use} has no prop ${name}`);
    }
    for (const param of target.props) {
      const at = `${path}${param.name}`;
      const value = node.props[param.name];
      if (!value) {
        if (!param.optional) messages.push(`${at}: required by ${node.use}`);
        continue;
      }
      if ("input" in value) {
        const source = own.get(value.input);
        if (!source) continue; // reported by the pack check
        // A state-bound input also carries the target's writes back up.
        const bound = descriptor.stateBindings.includes(source.name);
        if (bound && !target.stateBindings.includes(param.name)) {
          messages.push(`${at}: state-bound input ${source.name} needs a state-bindable prop, and ${param.name} is not one`);
          continue;
        }
        const issue = flowIssue(source, param, bound ? "both" : "in");
        if (issue) messages.push(`${at}: input ${source.name} cannot fill ${node.use}'s ${param.name}: ${param.name} ${issue}`);
      } else if ("value" in value) {
        if (param.type.type === "slot") messages.push(`${at}: a slot takes nodes, not a literal`);
        else messages.push(...validateValue(param.type, value.value, at));
      } else {
        const slot = param.type;
        if (slot.type !== "slot") {
          messages.push(`${at}: only a slot takes nodes`);
          continue;
        }
        if (!slot.multiple && value.nodes.length > 1) messages.push(`${at}: takes one component`);
        if (slot.multiple && value.nodes.length > slot.maxItems!) messages.push(`${at}: more than ${slot.maxItems} children`);
        value.nodes.forEach((child, i) => {
          if (slot.accepts && !slot.accepts.includes(child.use)) {
            messages.push(`${at}[${i}]: ${param.name} does not take ${child.use}`);
            return;
          }
          visit(child, `${at}[${i}].`);
        });
      }
    }
  };

  visit(root, "");
  return messages;
}

// --- Snapshots ------------------------------------------------------------------

function buildSnapshot(
  revision: number,
  packs: readonly Pack[],
  previousLedger: ReadonlyMap<string, LedgerRecord>,
  env: CatalogEnvironment,
): CatalogSnapshot {
  const ledgerRecords = new Map(previousLedger);
  const aliases = new Map<string, string>();

  // A pack is unavailable when it needs a newer engine or names a canonical
  // renderer this engine does not ship; a binding's renderer affects only that binding.
  const unavailablePacks = new Map<string, string>();
  for (const pack of packs) {
    const missing = pack.components.flatMap((d) =>
      d.implementation.kind === "native" && !env.nativeRenderers.has(d.implementation.rendererKey)
        ? [d.implementation.rendererKey]
        : [],
    );
    const engine = engineProblem(pack, env);
    if (engine !== null) {
      unavailablePacks.set(pack.id, engine);
    } else if (missing.length) {
      unavailablePacks.set(pack.id, `this engine does not ship renderer ${missing.join(", ")}`);
    }
  }

  const located = new Map<string, { descriptor: Descriptor; packId: string }>();
  for (const pack of packs) for (const descriptor of pack.components) located.set(descriptor.id, { descriptor, packId: pack.id });

  // Unavailable when the pack is, or when any dependency is (the graph is acyclic).
  const reasons = new Map<string, string | null>();
  const reasonFor = (id: string): string | null => {
    if (reasons.has(id)) return reasons.get(id)!;
    const { descriptor, packId } = located.get(id)!;
    let reason: string | null = unavailablePacks.has(packId) ? `pack ${packId} ${unavailablePacks.get(packId)}` : null;
    for (const dep of descriptor.dependencies) {
      if (reason) break;
      if (located.has(dep) && reasonFor(dep) !== null) reason = `depends on ${dep}, which is unavailable`;
    }
    reasons.set(id, reason);
    return reason;
  };

  const contracts = new Map<string, ContractEntry>();
  for (const pack of packs) {
    for (const descriptor of pack.components) {
      ledgerRecords.set(descriptor.id, { contractId: descriptor.id, alias: descriptor.alias, packId: pack.id, descriptor });
      const impl = descriptor.implementation;
      const reason = reasonFor(descriptor.id);
      contracts.set(descriptor.id, {
        id: descriptor.id,
        alias: descriptor.alias,
        packId: pack.id,
        descriptor,
        signature: compileSignature(descriptor),
        implementations: [
          {
            contractId: descriptor.id,
            implementationId: impl.implementationId,
            packId: pack.id,
            kind: impl.kind,
            ...(impl.kind === "native" ? { rendererKey: impl.rendererKey } : {}),
            version: impl.version,
            canonical: true,
            available: reason === null,
          },
        ],
        available: reason === null,
        ...(reason === null ? {} : { unavailableReason: reason }),
      });
      aliases.set(descriptor.alias, descriptor.id);
    }
  }
  for (const pack of packs) {
    for (const binding of pack.bindings) {
      const contract = contracts.get(binding.contractId)!;
      (contract.implementations as ImplementationEntry[]).push({
        contractId: binding.contractId,
        implementationId: binding.implementationId,
        packId: pack.id,
        kind: "native",
        rendererKey: binding.rendererKey,
        version: binding.version,
        canonical: false,
        available: contract.available && !unavailablePacks.has(pack.id) && env.nativeRenderers.has(binding.rendererKey),
      });
    }
  }

  const ledgerList = [...ledgerRecords.values()].sort((a, b) => compare(a.contractId, b.contractId));
  const state: CatalogState = deepFreeze({ revision, packs: [...packs], ledger: ledgerList });
  for (const entry of contracts.values()) deepFreeze(entry);

  return Object.freeze({
    revision,
    state,
    packs: new ReadonlyIndex(state.packs.map((p) => [p.id, p] as const)),
    contracts: new ReadonlyIndex(contracts),
    aliases: new ReadonlyIndex(aliases),
    ledger: new ReadonlyIndex(
      ledgerList.map((r) => [r.contractId, Object.freeze({ ...r, installed: contracts.has(r.contractId) })] as const),
    ),
    unavailablePacks: new ReadonlyIndex(unavailablePacks),
  });
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.hasOwn(b, k) && deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
