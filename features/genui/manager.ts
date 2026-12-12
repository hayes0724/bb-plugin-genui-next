// genui.manager: what Settings → Generative UI → Components and Style show,
// projected from one read of the genui service. Browser-safe: the schema and
// types are shared with the app.
//
// - `totals` are the active set's counts over the whole catalog. The view
//   filters `components` itself and never recounts them, so a filter or a
//   search cannot change "100 installed · 80 active".
// - A component row says why it is not active. For a dependency that is not
//   callable, `blocker` names the first one (the resolver's order) and what
//   holds it back, so the row can say "Table is off" rather than guess.
// - `overridden`: the person's own component choice, binding or per-component
//   style. Style rows say where each value comes from: the person's own, the
//   theme's preset, or the default; `own` is what Reset to theme removes.
// - Details (signature, examples, source) are read one component at a time:
//   `projectDetails`.
import { z } from "zod";
import type { ActiveStatus } from "./active-set";
import type { GenuiView } from "./service";
import { CUSTOM_PACK_ID, definitionOf } from "./custom";
import { bindingPath, componentPath, componentStylePath, DEFAULT_LIBRARIES, LIBRARIES_PATH, stylePath } from "./paths";
import { STYLE_DEFAULTS, STYLE_LEAF_NAMES, type StyleLeaf } from "./schema";
import { compileSignature } from "./signature";

export const originSchema = z.enum(["builtin", "installed", "custom"]);
export type Origin = z.infer<typeof originSchema>;
export const statusSchema = z.enum(["callable", "unavailable", "pack-off", "component-off", "dependency-off"]);
const leafSchema = z.enum(STYLE_LEAF_NAMES as [StyleLeaf, ...StyleLeaf[]]);

const libraryRow = z.strictObject({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  revision: z.number().int(),
  origin: originSchema,
  on: z.boolean(),
  available: z.boolean(),
  reason: z.string().nullable(),
  installed: z.number().int(),
  active: z.number().int(),
  /** Built-in libraries ship with the engine and can only be turned off. */
  removable: z.boolean(),
});
export type LibraryRow = z.infer<typeof libraryRow>;

/** A component that is not callable and what holds it back. */
export const blockerSchema = z.strictObject({
  id: z.string(),
  alias: z.string(),
  status: statusSchema,
  packId: z.string(),
  library: z.string(),
});
export type Blocker = z.infer<typeof blockerSchema>;

const componentRow = z.strictObject({
  id: z.string(),
  alias: z.string(),
  packId: z.string(),
  library: z.string(),
  kind: z.enum(["native", "recipe"]),
  origin: originSchema,
  purpose: z.string(),
  status: statusSchema,
  reason: z.string().nullable(),
  /** For `dependency-off`: the first dependency that is not callable. */
  blocker: blockerSchema.nullable(),
  overridden: z.boolean(),
  /** The style leaves the component supports, in leaf order. */
  style: z.array(leafSchema),
});
export type ComponentRow = z.infer<typeof componentRow>;

const styleSource = z.enum(["own", "theme", "default"]);
const styleValue = z.strictObject({
  value: z.string(),
  source: styleSource,
  /** The theme preset's value, when it supplies one. */
  theme: z.string().nullable(),
  /** Whether the person has their own value, which Reset to theme removes. */
  own: z.boolean(),
});
export type StyleCell = z.infer<typeof styleValue>;

export const managerAnswerSchema = z.strictObject({
  /** Where the answer sits in commit order (the appearance change signal's fields), so a window shows the newest. */
  epoch: z.string(),
  seq: z.number().int(),
  stamp: z.strictObject({ epoch: z.string(), revision: z.number().int(), catalog: z.number().int() }),
  totals: z.strictObject({ installed: z.number().int(), active: z.number().int() }),
  libraries: z.array(libraryRow),
  components: z.array(componentRow),
  style: z.strictObject({
    shared: z.record(leafSchema, styleValue),
    /** Per component, only the leaves the person or the theme set for it. */
    perComponent: z.record(z.string(), z.partialRecord(leafSchema, styleValue)),
  }),
});
export type ManagerAnswer = z.infer<typeof managerAnswerSchema>;

export const originOf = (packId: string, builtins: ReadonlySet<string>): Origin =>
  builtins.has(packId) ? "builtin" : packId === CUSTOM_PACK_ID ? "custom" : "installed";

const has = (layer: Readonly<Record<string, unknown>> | null, path: string) => layer !== null && Object.prototype.hasOwnProperty.call(layer, path);

/** One themed style path: its value, where it comes from, and whether the person set it; null when nothing sets it. */
export function styleCell(view: GenuiView, path: string, fallback: string): StyleCell | null {
  const { layers, values, activation } = view.appearance;
  // What the store's inherit removes: the edit while a theme is active, the base entry otherwise.
  const own = has(layers.edits, path) || (activation === null && has(layers.base, path));
  const theme = has(layers.preset, path) ? String(layers.preset![path]) : null;
  const value = values[path];
  if (value === undefined && !own && theme === null) return null;
  return { value: String(value ?? fallback), source: own ? "own" : theme !== null ? "theme" : "default", theme, own };
}

export function projectManager(view: GenuiView, builtins: ReadonlySet<string>): ManagerAnswer {
  const { appearance, catalog, active } = view;
  const listed = appearance.values[LIBRARIES_PATH] as readonly string[] | undefined;
  const on = new Set(listed ?? DEFAULT_LIBRARIES);
  const libraryName = (packId: string) => catalog.packs.get(packId)?.name ?? packId;
  const base = appearance.layers.base;

  const libraries = [...catalog.packs.values()].map((pack): LibraryRow => {
    const counts = active.counts.byPack.get(pack.id) ?? { installed: 0, callable: 0 };
    const reason = catalog.unavailablePacks.get(pack.id) ?? null;
    return {
      id: pack.id,
      name: pack.name,
      version: pack.version,
      revision: pack.revision,
      origin: originOf(pack.id, builtins),
      on: on.has(pack.id),
      available: reason === null,
      reason,
      installed: counts.installed,
      active: counts.callable,
      removable: !builtins.has(pack.id),
    };
  });

  const blockerOf = (id: string): Blocker | null => {
    const descriptor = catalog.contracts.get(id)!.descriptor;
    const off = descriptor.dependencies.find((dep) => active.entries.get(dep)?.status !== "callable");
    const entry = off === undefined ? undefined : active.entries.get(off);
    if (entry === undefined) return null;
    return { id: entry.id, alias: entry.alias, status: entry.status, packId: entry.packId, library: libraryName(entry.packId) };
  };

  const perComponent: ManagerAnswer["style"]["perComponent"] = {};
  const components = [...active.entries.values()].map((entry): ComponentRow => {
    const contract = catalog.contracts.get(entry.id)!;
    const leaves = STYLE_LEAF_NAMES.filter((leaf) => contract.descriptor.style.includes(leaf));
    const cells: Partial<Record<StyleLeaf, StyleCell>> = {};
    for (const leaf of leaves) {
      const cell = styleCell(view, componentStylePath(entry.id, leaf), "");
      if (cell !== null) cells[leaf] = cell;
    }
    if (Object.keys(cells).length > 0) perComponent[entry.id] = cells;
    const ownStyle = Object.values(cells).some((cell) => cell.own);
    return {
      id: entry.id,
      alias: entry.alias,
      packId: entry.packId,
      library: libraryName(entry.packId),
      kind: contract.descriptor.implementation.kind,
      origin: originOf(entry.packId, builtins),
      purpose: contract.descriptor.purpose,
      status: entry.status,
      reason: entry.reason ?? null,
      blocker: entry.status === "dependency-off" ? blockerOf(entry.id) : null,
      overridden: has(base, componentPath(entry.id)) || has(base, bindingPath(entry.id)) || ownStyle,
      style: leaves,
    };
  });

  const shared = Object.fromEntries(
    STYLE_LEAF_NAMES.map((leaf) => [leaf, styleCell(view, stylePath(leaf), STYLE_DEFAULTS[leaf]) ?? { value: STYLE_DEFAULTS[leaf], source: "default", theme: null, own: false }]),
  ) as Record<StyleLeaf, StyleCell>;

  return {
    epoch: appearance.epoch,
    seq: appearance.seq,
    stamp: { epoch: appearance.epoch, revision: appearance.revision, catalog: catalog.revision },
    totals: { installed: active.counts.installed, active: active.counts.callable },
    libraries,
    components,
    style: { shared, perComponent },
  };
}

// ---------------------------------------------------------------- details

const implementationRow = z.strictObject({ id: z.string(), version: z.string(), available: z.boolean(), canonical: z.boolean() });

export const detailsAnswerSchema = z.strictObject({
  id: z.string(),
  signature: z.string(),
  dependencies: z.array(z.strictObject({ id: z.string(), alias: z.string(), status: statusSchema })),
  /** Installed components that list this one as a dependency. */
  dependants: z.array(z.strictObject({ id: z.string(), alias: z.string(), status: statusSchema })),
  implementation: z.string(),
  implementations: z.array(implementationRow),
  /** The implementation the person chose, when they chose one. */
  binding: z.string().nullable(),
  examples: z.array(z.strictObject({ title: z.string(), source: z.string() })),
  /** The committed definition, as JSON. */
  source: z.string(),
  /** A custom recipe's editable definition (custom.ts, `definitionOf`), as JSON; null for anything else. */
  definition: z.string().nullable(),
});
export type DetailsAnswer = z.infer<typeof detailsAnswerSchema>;

const stringified = (value: unknown) => (value === null ? null : JSON.stringify(value, null, 2));

/** One installed component's details, or null when it is not installed. */
export function projectDetails(view: GenuiView, id: string): DetailsAnswer | null {
  const { catalog, active, appearance } = view;
  const contract = catalog.contracts.get(id);
  const entry = active.entries.get(id);
  if (contract === undefined || entry === undefined) return null;
  const brief = (other: string) => {
    const e = active.entries.get(other)!;
    return { id: e.id, alias: e.alias, status: e.status as ActiveStatus };
  };
  const dependants = [...catalog.contracts.values()].filter((c) => c.descriptor.dependencies.includes(id)).map((c) => brief(c.id));
  const binding = has(appearance.layers.base, bindingPath(id)) ? String(appearance.layers.base[bindingPath(id)]) : null;
  return {
    id,
    signature: compileSignature(contract.descriptor).text,
    dependencies: contract.descriptor.dependencies.map(brief),
    dependants,
    implementation: entry.implementation.implementationId,
    implementations: contract.implementations.map((i) => ({ id: i.implementationId, version: i.version, available: i.available, canonical: i.canonical })),
    binding,
    examples: contract.descriptor.examples.map((example) => ({ title: example.title, source: JSON.stringify(example.props, null, 2) })),
    source: JSON.stringify(contract.descriptor, null, 2),
    definition: contract.packId === CUSTOM_PACK_ID ? stringified(definitionOf(contract.descriptor)) : null,
  };
}
