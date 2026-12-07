// Active-set answers for the fence tests, built through the real catalog and
// projection from the shipped core pack. Not part of any bundle.
import { projectActiveSet, type ActiveSetAnswer } from "../active-answer";
import { resolveActiveSet } from "../active-set";
import { applyCatalogChanges, emptyCatalog, type CatalogEnvironment } from "../catalog";
import { materialize, withoutDefinition, type CustomDefinition } from "../custom";
import { BUILTIN_PACKS, GENUI_ENGINE } from "../engine";
import { DEFAULT_LIBRARIES, LIBRARIES_PATH } from "../paths";
import type { PackInput } from "../schema";
import { selectionFromValues } from "../selection";
import { component, pack } from "../test-fixtures";

/**
 * A box whose slots take only some contracts: `body`, a list of Text, and an
 * optional `aside`, one Card. Its renderer key is `box.box`.
 */
export const BOX_PACK: PackInput = pack("box", [
  component("box/box@1", {
    alias: "BoxBoxV1",
    props: [
      { name: "body", type: { type: "slot", multiple: true, maxItems: 5, accepts: ["core/text@1"] }, optional: false },
      { name: "aside", type: { type: "slot", multiple: false, accepts: ["core/card@1"] }, optional: true },
    ],
    dependencies: ["core/text@1", "core/card@1"],
    examples: [
      { title: "Text", props: { body: [{ use: "core/text@1", props: { value: "x" } }] } },
      {
        title: "With an aside",
        props: {
          body: [
            { use: "core/text@1", props: { value: "x" } },
            { use: "core/text@1", props: { value: "y" } },
          ],
          aside: { use: "core/card@1", props: { title: "z" } },
        },
      },
    ],
  }),
]);

/** The answer for the core pack (plus `extra` packs) under the selection `values`. */
export function coreAnswer(values: Record<string, unknown> = {}, extra: PackInput[] = [], seq = 1): ActiveSetAnswer {
  return customAnswer([], values, extra, seq);
}

/**
 * The answer for the core pack, `extra` packs, and the local Custom pack
 * that saving each of `definitions` in turn gives, then removing each of
 * `removed` (contract IDs), under `values`.
 */
export function customAnswer(
  definitions: CustomDefinition[],
  values: Record<string, unknown> = {},
  extra: PackInput[] = [],
  seq = 1,
  removed: string[] = [],
): ActiveSetAnswer {
  const env: CatalogEnvironment = {
    engineVersion: GENUI_ENGINE.engineVersion,
    nativeRenderers: new Set([
      ...GENUI_ENGINE.nativeRenderers,
      ...extra.flatMap((p) => (p.components ?? []).flatMap((c) => (c.implementation.kind === "native" ? [c.implementation.rendererKey] : []))),
    ]),
  };
  const result = applyCatalogChanges(
    emptyCatalog(),
    [...BUILTIN_PACKS, ...extra].map((pack) => ({ op: "install" as const, pack })),
    { expectedRevision: 0, env },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  let snapshot = result.snapshot;
  for (const definition of definitions) {
    const saved = materialize(definition, snapshot, env);
    if (!saved.ok) throw new Error(JSON.stringify(saved.issues));
    const next = applyCatalogChanges(snapshot, [{ op: "install", pack: saved.pack }], { expectedRevision: snapshot.revision, env });
    if (!next.ok) throw new Error(JSON.stringify(next.issues));
    snapshot = next.snapshot;
  }
  for (const contractId of removed) {
    const without = withoutDefinition(snapshot, contractId);
    if (!without.ok) throw new Error(JSON.stringify(without.issues));
    const next = applyCatalogChanges(snapshot, [{ op: "install", pack: without.pack }], { expectedRevision: snapshot.revision, env });
    if (!next.ok) throw new Error(JSON.stringify(next.issues));
    snapshot = next.snapshot;
  }
  const resolved = { [LIBRARIES_PATH]: [...DEFAULT_LIBRARIES, ...extra.map((p) => p.id), ...(definitions.length ? ["custom"] : [])], ...values };
  return projectActiveSet(
    {
      appearance: { epoch: "e", seq, catalogRev: snapshot.revision, values: resolved },
      catalog: snapshot,
      active: resolveActiveSet(snapshot, selectionFromValues(resolved)),
    },
    [],
  );
}

const SLOT = { type: "slot", multiple: true, maxItems: 50 } as const;

/** Custom definitions for the recipe rows, saved in this order. */
export const RECIPES = {
  /** AskCardV1 inside a stack: a Button drawn two recipes deep. */
  askOuter: {
    name: "ask-outer",
    alias: "AskOuterV1",
    purpose: "An answer card in a stack.",
    props: [
      { name: "heading", type: { type: "string", maxLength: 200 }, optional: false },
      { name: "reply", type: { type: "string", maxLength: 500 }, optional: false },
    ],
    template: { use: "CoreStackV1", props: { children: { nodes: [{ use: "AskCardV1", props: { heading: { input: "heading" }, reply: { input: "reply" } } }] } } },
    examples: [{ title: "Basic", props: { heading: "Deploy?", reply: "Yes, deploy it" } }],
  },
  /** A card holding a Button whose answer is the recipe's input: a Button drawn by a template. */
  ask: {
    name: "ask-card",
    alias: "AskCardV1",
    purpose: "A titled card with one answer button.",
    props: [
      { name: "heading", type: { type: "string", maxLength: 200 }, optional: false },
      { name: "reply", type: { type: "string", maxLength: 500 }, optional: false },
    ],
    template: {
      use: "CoreCardV1",
      props: {
        title: { input: "heading" },
        children: { nodes: [{ use: "InteractiveButtonV1", props: { label: { value: "Ask" }, answer: { input: "reply" } } }] },
      },
    },
    examples: [{ title: "Basic", props: { heading: "Deploy?", reply: "Yes, deploy it" } }],
  },
  /** A card titled by its input, holding the literal text "Details". */
  status: {
    name: "status-card",
    alias: "StatusCardV1",
    purpose: "A titled status card.",
    props: [{ name: "heading", type: { type: "string", maxLength: 200 }, optional: false }],
    template: { use: "CoreCardV1", props: { title: { input: "heading" }, children: { nodes: [{ use: "CoreTextV1", props: { value: { value: "Details" } } }] } } },
    examples: [{ title: "Basic", props: { heading: "Build" } }],
  },
  /** Places its slot input twice, in two cards in a stack. */
  twice: {
    name: "twice",
    alias: "TwiceV1",
    purpose: "Shows its content twice.",
    props: [{ name: "body", type: SLOT, optional: true }],
    template: {
      use: "CoreStackV1",
      props: {
        children: {
          nodes: [
            { use: "CoreCardV1", props: { title: { value: "A" }, children: { input: "body" } } },
            { use: "CoreCardV1", props: { title: { value: "B" }, children: { input: "body" } } },
          ],
        },
      },
    },
    examples: [{ title: "Empty", props: {} }],
  },
  /** Forwards its slot input into two TwiceV1 calls: placed 2 × 2. */
  four: {
    name: "four",
    alias: "FourV1",
    purpose: "Shows its content four times.",
    props: [{ name: "inner", type: SLOT, optional: true }],
    template: {
      use: "CoreStackV1",
      props: { children: { nodes: [{ use: "TwiceV1", props: { body: { input: "inner" } } }, { use: "TwiceV1", props: { body: { input: "inner" } } }] } },
    },
    examples: [{ title: "Empty", props: {} }],
  },
  /** Passes a card holding its slot input to TwiceV1's slot: placed twice through template children. */
  wrapped: {
    name: "wrapped",
    alias: "WrappedV1",
    purpose: "Shows its content in a card, twice.",
    props: [{ name: "inner", type: SLOT, optional: true }],
    template: { use: "TwiceV1", props: { body: { nodes: [{ use: "CoreCardV1", props: { title: { value: "W" }, children: { input: "inner" } } }] } } },
    examples: [{ title: "Empty", props: {} }],
  },
  /** Never places its slot input. */
  unused: {
    name: "unused",
    alias: "UnusedV1",
    purpose: "Shows a line and ignores its slot.",
    props: [
      { name: "line", type: { type: "string", maxLength: 200 }, optional: false },
      { name: "extra", type: SLOT, optional: true },
    ],
    template: { use: "CoreTextV1", props: { value: { input: "line" } } },
    examples: [{ title: "Basic", props: { line: "Hi" } }],
  },
} satisfies Record<string, CustomDefinition>;

/** Every recipe of RECIPES, saved in order. */
export const recipesAnswer = (values: Record<string, unknown> = {}, seq = 1) =>
  customAnswer([RECIPES.status, RECIPES.twice, RECIPES.four, RECIPES.wrapped, RECIPES.unused], values, [], seq);

/**
 * The reactive example: a Slider and a Metric that reads its $variable,
 * inside one card. Keys move the Slider; the Metric follows with no request;
 * the level is kept across remount and reload.
 */
export const REACTIVE_EXAMPLE = [
  "$level = 40",
  'root = CoreCardV1("Volume", [slider, metric])',
  'slider = InteractiveSliderV1("Level", $level, 0, 100, 5)',
  'metric = InteractiveMetricV1("Doubled", $level * 2, "%")',
].join("\n");
