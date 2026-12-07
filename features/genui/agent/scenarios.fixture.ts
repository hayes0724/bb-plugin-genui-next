// Catalog states for the agent tools' tests: each one a genui view (what one
// service read returns), its active-set answer, and the renderer keys that
// have a view. Built through the real catalog, resolver and projection. Not
// part of any bundle.
import { projectActiveSet, type ActiveSetAnswer, type AnswerSource } from "../active-answer";
import { resolveActiveSet } from "../active-set";
import { applyCatalogChanges, emptyCatalog, type CatalogChange, type CatalogEnvironment, type CatalogSnapshot } from "../catalog";
import { BUILTIN_PACKS, GENUI_ENGINE } from "../engine";
import { bindingPath, componentPath, DEFAULT_LIBRARIES, LIBRARIES_PATH } from "../paths";
import type { PackInput } from "../schema";
import { selectionFromValues } from "../selection";
import { BOX_PACK } from "../fence/fixtures";
import { component, envFor, pack, threePackFixture } from "../test-fixtures";

export interface Scenario {
  name: string;
  source: AnswerSource;
  answer: ActiveSetAnswer;
  /** Renderer keys that have a view, in the app and on the server alike. */
  views: ReadonlySet<string>;
}

function apply(snapshot: CatalogSnapshot, changes: CatalogChange[], env: CatalogEnvironment): CatalogSnapshot {
  const result = applyCatalogChanges(snapshot, changes, { expectedRevision: snapshot.revision, env });
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.snapshot;
}

/** A view of `catalog` under the selection `values` (libraries default to `libraries`). */
export function viewOf(catalog: CatalogSnapshot, libraries: readonly string[], values: Record<string, unknown> = {}, seq = 1): { source: AnswerSource; answer: ActiveSetAnswer } {
  const resolved = { [LIBRARIES_PATH]: [...libraries], ...values };
  const source: AnswerSource = {
    appearance: { epoch: "e", seq, catalogRev: catalog.revision, values: resolved },
    catalog,
    active: resolveActiveSet(catalog, selectionFromValues(resolved)),
  };
  return { source, answer: projectActiveSet(source, []) };
}

const ENGINE_VIEWS: ReadonlySet<string> = GENUI_ENGINE.nativeRenderers;

/** The built-in packs plus `extra`, with every renderer the packs name shipped by the engine. */
export function withBuiltins(extra: PackInput[] = [], options: { remove?: string[] } = {}): CatalogSnapshot {
  const env: CatalogEnvironment = { engineVersion: GENUI_ENGINE.engineVersion, nativeRenderers: new Set([...GENUI_ENGINE.nativeRenderers, ...envFor(extra).nativeRenderers]) };
  let snapshot = apply(emptyCatalog(), [...BUILTIN_PACKS, ...extra].map((p) => ({ op: "install" as const, pack: p })), env);
  if (options.remove !== undefined && options.remove.length > 0) snapshot = apply(snapshot, options.remove.map((packId) => ({ op: "remove" as const, packId })), env);
  return snapshot;
}

/** A component with no view anywhere: callable in the catalog, a stand-in in a fence. */
export const GAUGE_PACK: PackInput = pack("acme", [component("acme/gauge@1", { alias: "AcmeGaugeV1", tags: ["meter"], purpose: "Show a gauge." })]);

/** A custom component composed from Core: callable, drawn from its template. */
export const RECIPE_PACK: PackInput = pack("mine", [
  component("mine/status@1", {
    alias: "MineStatusV1",
    props: [{ name: "heading", type: { type: "string", maxLength: 100 }, optional: false }],
    dependencies: ["core/card@1", "core/text@1"],
    implementation: {
      kind: "recipe",
      implementationId: "mine.status",
      version: "1.0.0",
      template: { use: "core/card@1", props: { title: { input: "heading" }, children: { nodes: [{ use: "core/text@1", props: { value: { value: "Details" } } }] } } },
    },
    examples: [{ title: "Basic", props: { heading: "Build" } }],
  }),
]);

/** A recipe whose template reaches a component with no view: a stand-in in a fence. */
export const BLIND_RECIPE_PACK: PackInput = pack("blind", [
  component("blind/meter@1", {
    alias: "BlindMeterV1",
    props: [],
    dependencies: ["acme/gauge@1"],
    implementation: { kind: "recipe", implementationId: "blind.meter", version: "1.0.0", template: { use: "acme/gauge@1", props: { label: { value: "Load" } } } },
    examples: [{ title: "Basic", props: {} }],
  }),
]);

/** A recipe whose own slot takes only Core text. */
export const PANEL_RECIPE_PACK: PackInput = pack("panel", [
  component("panel/panel@1", {
    alias: "PanelPanelV1",
    props: [{ name: "body", type: { type: "slot", multiple: true, maxItems: 5, accepts: ["core/text@1"] }, optional: true }],
    dependencies: ["core/card@1", "core/text@1"],
    implementation: { kind: "recipe", implementationId: "panel.panel", version: "1.0.0", template: { use: "core/card@1", props: { title: { value: "Panel" }, children: { input: "body" } } } },
    examples: [{ title: "Basic", props: { body: [{ use: "core/text@1", props: { value: "x" } }] } }],
  }),
  component("panel/shelf@1", {
    alias: "PanelShelfV1",
    props: [{ name: "items", type: { type: "slot", multiple: true, maxItems: 5, accepts: ["panel/panel@1"] }, optional: true }],
    dependencies: ["core/card@1", "panel/panel@1"],
    implementation: { kind: "recipe", implementationId: "panel.shelf", version: "1.0.0", template: { use: "core/card@1", props: { title: { value: "Shelf" }, children: { input: "items" } } } },
    examples: [{ title: "Empty", props: {} }],
  }),
]);

/** The 100-contract scale catalog (no built-ins), every renderer with a view. */
export function hundred(values: Record<string, unknown> = {}): Scenario {
  const packs = threePackFixture();
  const env = envFor(packs);
  const catalog = apply(emptyCatalog(), packs.map((p) => ({ op: "install" as const, pack: p })), env);
  const { source, answer } = viewOf(catalog, ["core", "reports", "custom"], values);
  return { name: values[bindingPath("core/table@1")] === undefined ? "100 contracts" : "100 contracts, Table swapped", source, answer, views: env.nativeRenderers };
}

/** Every catalog state the parity tests run under. */
export function parityScenarios(): Scenario[] {
  const builtin = (name: string, catalog: CatalogSnapshot, libraries: readonly string[], values: Record<string, unknown> = {}): Scenario => ({ name, ...viewOf(catalog, libraries, values), views: ENGINE_VIEWS });
  return [
    builtin("core", withBuiltins(), DEFAULT_LIBRARIES),
    builtin("core, Text off", withBuiltins(), DEFAULT_LIBRARIES, { [componentPath("core/text@1")]: false }),
    builtin("core, Interactive off", withBuiltins(), DEFAULT_LIBRARIES.filter((id) => id !== "interactive")),
    builtin("a renderer missing", withBuiltins([GAUGE_PACK]), [...DEFAULT_LIBRARIES, "acme"]),
    builtin("a recipe", withBuiltins([RECIPE_PACK]), [...DEFAULT_LIBRARIES, "mine"]),
    builtin("a recipe with a restricted slot", withBuiltins([PANEL_RECIPE_PACK]), [...DEFAULT_LIBRARIES, "panel"]),
    builtin("a recipe over a missing renderer", withBuiltins([GAUGE_PACK, BLIND_RECIPE_PACK]), [...DEFAULT_LIBRARIES, "acme", "blind"]),
    builtin("a removed pack", withBuiltins([GAUGE_PACK], { remove: ["acme"] }), DEFAULT_LIBRARIES),
    { name: "a restricted slot", ...viewOf(withBuiltins([BOX_PACK]), [...DEFAULT_LIBRARIES, "box"]), views: new Set([...ENGINE_VIEWS, "box.box"]) },
    hundred(),
    hundred({ [bindingPath("core/table@1")]: "reports.table" }),
  ];
}
