// The app-wide active set: which installed contracts can be called, through
// which implementation and with which style. A pure function of one catalog
// snapshot and one selection. Shared by the server and the app bundle.
//
// A contract is callable when all of these hold, checked in this order:
//
// 1. it is available (its pack is served by this engine, and so is everything
//    it depends on);
// 2. its pack is on: listed in `packs`, or, while `packs` is null, the pack's
//    own default;
// 3. its own choice is on: `components[id]`, or the descriptor's default;
// 4. every contract it depends on is callable.
//
// Choices are sparse and keyed by contract ID, so they survive a pack being
// off, unavailable or not yet installed; an ID that is not installed is
// reported as pending and takes effect when a pack brings it. Turning a pack
// off keeps its children's choices. The chosen binding applies when it exists
// and is available; otherwise the canonical implementation serves the
// contract, the choice is kept and the fallback is reported.
import { z } from "zod";
import type { CatalogSnapshot, ContractEntry, ImplementationEntry } from "./catalog";
import { CONTRACT_ID_PATTERN, KEY_PATTERN, PACK_ID_PATTERN, TOKEN_PATTERN, type StyleToken } from "./schema";

const contractId = z.string().max(96).regex(CONTRACT_ID_PATTERN);
const styleValue = z.union([z.string().max(64), z.number().refine(Number.isFinite)]);

export const selectionSchema = z.strictObject({
  /** Packs that are on. Null: each pack's default. An empty list turns everything off. */
  packs: z.array(z.string().max(96).regex(PACK_ID_PATTERN)).nullable(),
  /** Sparse per-contract choices; a missing entry uses the descriptor's default. */
  components: z.record(contractId, z.boolean()),
  /** The implementation chosen per contract; a missing entry uses the canonical one. */
  bindings: z.record(contractId, z.string().max(96).regex(KEY_PATTERN)),
  style: z.strictObject({
    /** Token values for every component that declares the token. */
    shared: z.record(z.string().regex(TOKEN_PATTERN), styleValue),
    /** Per-component token values, over the shared ones. */
    components: z.record(contractId, z.record(z.string().regex(TOKEN_PATTERN), styleValue)),
  }),
});
export type Selection = z.infer<typeof selectionSchema>;

/** Every pack at its default, no choices. */
export const DEFAULT_SELECTION: Selection = Object.freeze({
  packs: null,
  components: {},
  bindings: {},
  style: { shared: {}, components: {} },
}) as Selection;

export type ActiveStatus = "callable" | "unavailable" | "pack-off" | "component-off" | "dependency-off";

export interface ActiveEntry {
  readonly id: string;
  readonly alias: string;
  readonly packId: string;
  readonly callable: boolean;
  readonly status: ActiveStatus;
  /** Why it is not callable. */
  readonly reason?: string;
  /** The implementation that serves it: the chosen binding, or the canonical one. */
  readonly implementation: ImplementationEntry;
  /** Resolved token values; tokens with no value are left out (the renderer's default). */
  readonly style: Readonly<Record<string, string | number>>;
}

export type ResolveIssue =
  /** Choices name a contract that is not installed; they wait for it. */
  | { kind: "pending"; id: string; message: string }
  /** The chosen implementation is missing or unavailable; the canonical one serves. */
  | { kind: "binding-fallback"; id: string; requested: string; message: string }
  /** A style value does not suit its token; the next value down applies. */
  | { kind: "invalid-style"; id: string; token: string; requested: unknown; message: string };

export interface ActiveSet {
  readonly catalogRevision: number;
  /** Every installed contract, in catalog order. */
  readonly entries: ReadonlyMap<string, ActiveEntry>;
  /** Callable contract IDs, in catalog order. */
  readonly callable: readonly string[];
  /** Alias → contract ID, callable contracts only. */
  readonly aliases: ReadonlyMap<string, string>;
  readonly counts: {
    readonly installed: number;
    readonly callable: number;
    readonly byPack: ReadonlyMap<string, { readonly installed: number; readonly callable: number }>;
  };
  readonly issues: readonly ResolveIssue[];
}

const LENGTH = /^(0|-?\d+(\.\d+)?(px|rem|em|%))$/;
const COLOR = /^[A-Za-z0-9#(),.%\s/-]{1,64}$/;

/** Null when `value` suits the token; otherwise why not. */
function styleIssue(token: StyleToken, value: unknown): string | null {
  switch (token.kind) {
    case "color":
      return typeof value === "string" && COLOR.test(value) && !/url\s*\(/i.test(value) ? null : "expected a colour";
    case "length":
      return typeof value === "string" && LENGTH.test(value) ? null : "expected a length such as 8px or 1.5rem";
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? null : "expected a number";
    case "enum":
      return typeof value === "string" && token.values!.includes(value) ? null : `expected one of ${token.values!.join(", ")}`;
  }
}

/** A read-only, frozen view of a map. */
function readonlyMap<K, V>(map: Map<K, V>): ReadonlyMap<K, V> {
  const view: ReadonlyMap<K, V> = {
    get size() {
      return map.size;
    },
    get: (key) => map.get(key),
    has: (key) => map.has(key),
    keys: () => map.keys(),
    values: () => map.values(),
    entries: () => map.entries(),
    forEach: (callback, thisArg) => map.forEach((value, key) => callback.call(thisArg, value, key, view)),
    [Symbol.iterator]: () => map.entries(),
  };
  return Object.freeze(view);
}

export function resolveActiveSet(catalog: CatalogSnapshot, selection: Selection): ActiveSet {
  const issues: ResolveIssue[] = [];
  const packs = selection.packs === null ? null : new Set(selection.packs);
  const packOn = (packId: string) => (packs === null ? catalog.packs.get(packId)!.enabledByDefault : packs.has(packId));

  // Status before dependencies, then with them (the graph is acyclic).
  const own = (entry: ContractEntry): { status: ActiveStatus; reason?: string } => {
    if (!entry.available) return { status: "unavailable", reason: entry.unavailableReason ?? "unavailable" };
    if (!packOn(entry.packId)) return { status: "pack-off", reason: `pack ${entry.packId} is off` };
    const choice = selection.components[entry.id] ?? entry.descriptor.enabledByDefault;
    if (!choice) return { status: "component-off", reason: `${entry.id} is off` };
    return { status: "callable" };
  };
  const statuses = new Map<string, { status: ActiveStatus; reason?: string }>();
  const statusOf = (id: string): { status: ActiveStatus; reason?: string } => {
    const known = statuses.get(id);
    if (known) return known;
    const entry = catalog.contracts.get(id)!;
    let result = own(entry);
    if (result.status === "callable") {
      const off = entry.descriptor.dependencies.find((dep) => statusOf(dep).status !== "callable");
      if (off) result = { status: "dependency-off", reason: `depends on ${off}, which is not callable` };
    }
    statuses.set(id, result);
    return result;
  };

  const entries = new Map<string, ActiveEntry>();
  const aliases = new Map<string, string>();
  const byPack = new Map<string, { installed: number; callable: number }>();
  const callable: string[] = [];

  for (const entry of catalog.contracts.values()) {
    const { status, reason } = statusOf(entry.id);

    const canonical = entry.implementations[0]!;
    let implementation = canonical;
    const requested = selection.bindings[entry.id];
    if (requested !== undefined && requested !== canonical.implementationId) {
      const chosen = entry.implementations.find((i) => i.implementationId === requested);
      if (chosen?.available) {
        implementation = chosen;
      } else {
        issues.push({
          kind: "binding-fallback",
          id: entry.id,
          requested,
          message: chosen
            ? `${requested} cannot render here; ${canonical.implementationId} serves ${entry.id}`
            : `${entry.id} has no implementation ${requested}; ${canonical.implementationId} serves it`,
        });
      }
    }

    const style: Record<string, string | number> = {};
    const mine = selection.style.components[entry.id] ?? {};
    for (const token of entry.descriptor.style) {
      for (const [layer, values] of [
        ["component", mine],
        ["shared", selection.style.shared],
      ] as const) {
        if (!Object.hasOwn(values, token.token)) continue;
        const value = values[token.token];
        const problem = styleIssue(token, value);
        if (problem === null) {
          style[token.token] = value!;
          break;
        }
        issues.push({
          kind: "invalid-style",
          id: entry.id,
          token: token.token,
          requested: value,
          message: `${layer} value for ${token.token} on ${entry.id}: ${problem}`,
        });
      }
    }

    const isCallable = status === "callable";
    entries.set(
      entry.id,
      Object.freeze({
        id: entry.id,
        alias: entry.alias,
        packId: entry.packId,
        callable: isCallable,
        status,
        ...(reason === undefined ? {} : { reason }),
        implementation,
        style: Object.freeze(style),
      }),
    );
    const counts = byPack.get(entry.packId) ?? { installed: 0, callable: 0 };
    counts.installed++;
    if (isCallable) {
      counts.callable++;
      callable.push(entry.id);
      aliases.set(entry.alias, entry.id);
    }
    byPack.set(entry.packId, counts);
  }

  const pending = new Set(
    [
      ...Object.keys(selection.components),
      ...Object.keys(selection.bindings),
      ...Object.keys(selection.style.components),
    ].filter((id) => !catalog.contracts.has(id)),
  );
  for (const id of [...pending].sort()) {
    issues.push({ kind: "pending", id, message: `Choices for ${id} wait until a pack installs it` });
  }

  for (const counts of byPack.values()) Object.freeze(counts);
  return Object.freeze({
    catalogRevision: catalog.revision,
    entries: readonlyMap(entries),
    callable: Object.freeze(callable),
    aliases: readonlyMap(aliases),
    counts: Object.freeze({ installed: entries.size, callable: callable.length, byPack: readonlyMap(byPack) }),
    issues: Object.freeze(issues),
  });
}

export interface ActiveSetDiff {
  /** Callable after, not before. */
  gained: string[];
  /** Callable before, not after. */
  lost: string[];
  /** Lost only because something it depends on stopped being callable. */
  broken: string[];
  /** Callable both times but served by another implementation. */
  rebound: string[];
}

/** What a change of catalog or selection does to the active set, for previews and checks. */
export function diffActiveSets(before: ActiveSet, after: ActiveSet): ActiveSetDiff {
  const was = new Set(before.callable);
  const now = new Set(after.callable);
  const lost = before.callable.filter((id) => !now.has(id));
  return {
    gained: after.callable.filter((id) => !was.has(id)),
    lost,
    broken: lost.filter((id) => after.entries.get(id)?.status === "dependency-off"),
    rebound: after.callable.filter(
      (id) =>
        was.has(id) &&
        before.entries.get(id)!.implementation.implementationId !== after.entries.get(id)!.implementation.implementationId,
    ),
  };
}
