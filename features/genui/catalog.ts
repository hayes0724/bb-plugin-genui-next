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
import { validatePack } from "./pack";
import {
  GENUI_LIMITS,
  compareVersions,
  descriptorSchema,
  type Descriptor,
  type Pack,
  type Prop,
  type RecipeNode,
} from "./schema";
import { compileSignature, isAssignable, validateValue, type ContractSignature } from "./signature";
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

export interface LedgerEntry extends LedgerRecord {
  /** Whether an installed pack currently declares the contract. */
  installed: boolean;
}

export interface ImplementationEntry {
  contractId: string;
  implementationId: string;
  /** The pack that declares this implementation. */
  packId: string;
  kind: "native" | "recipe";
  rendererKey?: string;
  version: string;
  /** The descriptor's own implementation, as opposed to a binding. */
  canonical: boolean;
}

export interface ContractEntry {
  id: string;
  alias: string;
  packId: string;
  descriptor: Descriptor;
  signature: ContractSignature;
  /** The canonical implementation first, then bindings in pack order. */
  implementations: readonly ImplementationEntry[];
}

export interface CatalogSnapshot {
  readonly revision: number;
  readonly state: Readonly<CatalogState>;
  readonly packs: ReadonlyMap<string, Pack>;
  /** Installed contracts in pack order, then declaration order. */
  readonly contracts: ReadonlyMap<string, ContractEntry>;
  /** Alias → contract ID for installed contracts. */
  readonly aliases: ReadonlyMap<string, string>;
  readonly ledger: ReadonlyMap<string, LedgerEntry>;
}

export type CatalogChange = { op: "install"; pack: unknown } | { op: "remove"; packId: string };

export type CatalogResult =
  | { ok: true; snapshot: CatalogSnapshot; changed: boolean }
  /** `snapshot` is the unchanged last good snapshot. */
  | { ok: false; snapshot: CatalogSnapshot; issues: CatalogIssue[] };

export interface ApplyOptions {
  expectedRevision: number;
  env: CatalogEnvironment;
}

const EMPTY = buildSnapshot(0, [], new Map());

export function emptyCatalog(): CatalogSnapshot {
  return EMPTY;
}

export function applyCatalogChanges(
  current: CatalogSnapshot,
  changes: readonly CatalogChange[],
  { expectedRevision, env }: ApplyOptions,
): CatalogResult {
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
  const issues: CatalogIssue[] = [];
  changes.forEach((change, k) => {
    const at = `changes[${k}]`;
    if (change.op === "remove") {
      if (!draft.delete(change.packId)) {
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
    const engineIssue = checkEngine(pack, env, `${at}.pack.minEngineVersion`);
    if (engineIssue) return void issues.push(engineIssue);
    const installed = draft.get(pack.id);
    if (installed && deepEqual(installed, pack)) return;
    if (installed && pack.revision <= installed.revision) {
      issues.push({
        code: "invalid-revision",
        packId: pack.id,
        path: `${at}.pack.revision`,
        message:
          pack.revision < installed.revision
            ? `${pack.id} revision ${pack.revision} is older than installed revision ${installed.revision}`
            : `${pack.id} changed without raising its revision from ${installed.revision}`,
      });
      return;
    }
    draft.set(pack.id, pack);
    touched.add(pack.id);
  });
  if (issues.length) return fail(issues);

  const packs = [...draft.values()].sort((a, b) => compare(a.id, b.id));
  if (packs.length === current.packs.size && packs.every((p) => current.packs.get(p.id) === p)) {
    return { ok: true, snapshot: current, changed: false };
  }

  const ledger = new Map(current.state.ledger.map((r) => [r.contractId, r]));
  const catalogIssues = validateCatalog(packs, ledger, env, touched);
  if (catalogIssues.length) return fail(catalogIssues);
  return { ok: true, snapshot: buildSnapshot(current.revision + 1, packs, ledger), changed: true };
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
 * Rebuilds a snapshot from saved state, validating it in full against this
 * engine. Fails when the state no longer holds, for example after an engine
 * update dropped a renderer that an installed pack names. There is no earlier
 * snapshot to keep, so a failed result carries the empty catalog; the caller
 * decides how to recover.
 */
export function restoreCatalog(input: unknown, env: CatalogEnvironment): CatalogResult {
  const fail = (issues: CatalogIssue[]): CatalogResult => ({ ok: false, snapshot: EMPTY, issues });
  const parsed = stateSchema.safeParse(input);
  if (!parsed.success) {
    return fail(parsed.error.issues.map((i) => ({ code: "invalid-state", message: i.message, path: i.path.join(".") })));
  }
  const issues: CatalogIssue[] = [];
  const packs: Pack[] = [];
  parsed.data.packs.forEach((raw, i) => {
    const result = validatePack(raw);
    if (!result.ok) {
      for (const issue of result.issues) issues.push({ ...issue, path: `packs[${i}]${issue.path ? `.${issue.path}` : ""}` });
      return;
    }
    const engineIssue = checkEngine(result.pack, env, `packs[${i}].minEngineVersion`);
    if (engineIssue) issues.push(engineIssue);
    if (packs.some((p) => p.id === result.pack.id)) {
      issues.push({ code: "invalid-state", packId: result.pack.id, message: `${result.pack.id} appears twice` });
    }
    packs.push(result.pack);
  });
  if (issues.length) return fail(issues);
  packs.sort((a, b) => compare(a.id, b.id));
  const ledger = new Map(parsed.data.ledger.map((r) => [r.contractId, r]));
  const catalogIssues = validateCatalog(packs, ledger, env, new Set(packs.map((p) => p.id)));
  if (catalogIssues.length) return fail(catalogIssues);
  return { ok: true, snapshot: buildSnapshot(parsed.data.revision, packs, ledger), changed: false };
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

function checkEngine(pack: Pack, env: CatalogEnvironment, path: string): CatalogIssue | null {
  if (compareVersions(pack.minEngineVersion, env.engineVersion) <= 0) return null;
  return {
    code: "engine-too-old",
    packId: pack.id,
    path,
    message: `${pack.id} needs engine ${pack.minEngineVersion} or later; this is ${env.engineVersion}`,
  };
}

interface Located {
  descriptor: Descriptor;
  packId: string;
  path: string;
}

function validateCatalog(
  packs: readonly Pack[],
  ledger: ReadonlyMap<string, LedgerRecord>,
  env: CatalogEnvironment,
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
      if (impl.kind === "native" && !env.nativeRenderers.has(impl.rendererKey)) {
        add("unknown-native-key", `Renderer ${impl.rendererKey} is not part of this engine`, ".implementation.rendererKey");
      }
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
      if (!env.nativeRenderers.has(binding.rendererKey)) {
        add("unknown-native-key", `Renderer ${binding.rendererKey} is not part of this engine`);
      }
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

  issues.push(...findCycles(contracts));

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
  const messages: string[] = [];
  let nodes = 1;
  let reportedNodes = false;

  const call = (params: readonly Prop[], values: Record<string, unknown>, path: string) => {
    const known = new Set(params.map((p) => p.name));
    for (const name of Object.keys(values)) if (!known.has(name)) messages.push(`${path}${name}: unknown prop`);
    for (const param of params) {
      const at = `${path}${param.name}`;
      if (!Object.hasOwn(values, param.name)) {
        if (!param.optional) messages.push(`${at}: required`);
        continue;
      }
      const value = values[param.name];
      if (param.type.type !== "slot") {
        messages.push(...validateValue(param.type, value, at));
        continue;
      }
      const slot = param.type;
      const children = slot.multiple ? value : [value];
      if (!Array.isArray(children)) {
        messages.push(`${at}: expected a list of components`);
        continue;
      }
      if (slot.multiple && children.length > slot.maxItems!) messages.push(`${at}: more than ${slot.maxItems} children`);
      children.forEach((child, i) => {
        const childAt = slot.multiple ? `${at}[${i}]` : at;
        if (!isPlainObject(child) || typeof child.use !== "string" || !isPlainObject(child.props) || Object.keys(child).length !== 2) {
          messages.push(`${childAt}: expected { use, props }`);
          return;
        }
        nodes++;
        if (nodes > GENUI_LIMITS.maxExampleNodes) {
          if (!reportedNodes) messages.push(`${childAt}: more than ${GENUI_LIMITS.maxExampleNodes} components`);
          reportedNodes = true;
          return;
        }
        const target = lookup(child.use);
        if (!allowed.has(child.use) || !target) {
          messages.push(`${childAt}: ${child.use} is neither in this pack nor a dependency`);
          return;
        }
        if (slot.accepts && !slot.accepts.includes(child.use)) {
          messages.push(`${childAt}: ${param.name} does not take ${child.use}`);
          return;
        }
        call(target.props, child.props, `${childAt}.`);
      });
    }
  };

  call(descriptor.props, props, "");
  return messages;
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
        if (source.optional && !param.optional) {
          messages.push(`${at}: optional input ${source.name} cannot fill a required prop`);
        } else if (!isAssignable(source.type, param.type)) {
          messages.push(`${at}: input ${source.name} does not fit ${node.use}'s ${param.name}`);
        }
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
): CatalogSnapshot {
  const ledgerRecords = new Map(previousLedger);
  const contracts = new Map<string, ContractEntry>();
  const aliases = new Map<string, string>();

  for (const pack of packs) {
    for (const descriptor of pack.components) {
      ledgerRecords.set(descriptor.id, { contractId: descriptor.id, alias: descriptor.alias, packId: pack.id, descriptor });
      const impl = descriptor.implementation;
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
          },
        ],
      });
      aliases.set(descriptor.alias, descriptor.id);
    }
  }
  for (const pack of packs) {
    for (const binding of pack.bindings) {
      (contracts.get(binding.contractId)!.implementations as ImplementationEntry[]).push({
        contractId: binding.contractId,
        implementationId: binding.implementationId,
        packId: pack.id,
        kind: "native",
        rendererKey: binding.rendererKey,
        version: binding.version,
        canonical: false,
      });
    }
  }

  const ledgerList = [...ledgerRecords.values()].sort((a, b) => compare(a.contractId, b.contractId));
  const state: CatalogState = deepFreeze({ revision, packs: [...packs], ledger: ledgerList });
  const ledger = new Map(ledgerList.map((r) => [r.contractId, { ...r, installed: contracts.has(r.contractId) }]));
  for (const entry of contracts.values()) deepFreeze(entry);

  return Object.freeze({
    revision,
    state,
    packs: new Map(state.packs.map((p) => [p.id, p])),
    contracts,
    aliases,
    ledger,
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
