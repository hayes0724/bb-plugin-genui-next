// What this build of the generative-UI engine can serve, and the packs it
// ships. Shared by the server and the app bundle.
//
// The native renderer keys are the renderers compiled into the bundle
// (features/genui/fence/). Every catalog revision records the engine it was
// resolved under, so changing this file makes the next start commit a new
// catalog revision (persist.ts).
//
// Built-in packs are installed and brought up to their shipped revision on
// every start. A component's `style` lists the style leaves its view draws
// (fence/look.ts); changing a pack here means raising its revision. They cannot be removed or replaced, and their IDs and
// aliases are reserved (catalog.ts, `builtins`). Turning one off is the
// person's choice in `genui.libraries`.
import type { CatalogEnvironment } from "./catalog";
import type { DescriptorInput, PackInput, StyleLeaf } from "./schema";

/**
 * The core pack's native renderer keys: one per component, plus Table's
 * alternate, which Core declares as a binding.
 */
export const CORE_RENDERERS = Object.freeze(["core.card", "core.stack", "core.text", "core.table", "core.table-stacked"] as const);

/** The interactive pack's native renderer keys, one per component. */
export const INTERACTIVE_RENDERERS = Object.freeze(["interactive.slider", "interactive.metric", "interactive.button"] as const);

/**
 * Each engine version names the capability it adds, in merge order: 1.1.0
 * honours `stateBindings` (a reply's `$variables` bound to reactive props),
 * and 1.2.0 honours declared `actions` (a Button's answer). A pack that uses
 * one needs that engine (catalog.ts, `requiredEngine`).
 */
export const GENUI_ENGINE: CatalogEnvironment = Object.freeze({
  engineVersion: "1.2.0",
  nativeRenderers: Object.freeze(new Set<string>([...CORE_RENDERERS, ...INTERACTIVE_RENDERERS])) as ReadonlySet<string>,
});

const native = (key: (typeof CORE_RENDERERS)[number] | (typeof INTERACTIVE_RENDERERS)[number]) =>
  ({ kind: "native", implementationId: key, rendererKey: key, version: "1.0.0" }) as const;

/**
 * A card, a stack, text and a table: enough for a first generated view.
 * Table has two implementations, a grid and one block per row, and a
 * person's binding picks between them without changing its contract.
 */
export const CORE_PACK: PackInput = Object.freeze({
  format: 1,
  id: "core",
  name: "Core",
  owner: "GenUI Next",
  version: "1.2.0",
  revision: 3,
  minEngineVersion: "1.0.0",
  components: [
    {
      id: "core/card@1",
      alias: "CoreCardV1",
      purpose: "A titled card that groups related content.",
      props: [
        { name: "title", type: { type: "string", maxLength: 200 }, optional: false },
        { name: "children", type: { type: "slot", multiple: true, maxItems: 50 }, optional: true },
      ],
      style: ["density", "radius", "surface", "border"] as StyleLeaf[],
      implementation: native("core.card"),
      examples: [{ title: "A card with text", props: { title: "Status", children: [{ use: "core/text@1", props: { value: "All good." } }] } }],
    },
    {
      id: "core/stack@1",
      alias: "CoreStackV1",
      purpose: "Lays out its children in a column or a row.",
      props: [
        { name: "children", type: { type: "slot", multiple: true, maxItems: 50 }, optional: false },
        { name: "direction", type: { type: "enum", values: ["vertical", "horizontal"] }, optional: true },
      ],
      style: ["density"] as StyleLeaf[],
      implementation: native("core.stack"),
      examples: [{ title: "Two lines", props: { children: [{ use: "core/text@1", props: { value: "One" } }, { use: "core/text@1", props: { value: "Two" } }] } }],
    },
    {
      id: "core/text@1",
      alias: "CoreTextV1",
      purpose: "A paragraph of plain text.",
      props: [{ name: "value", type: { type: "string", maxLength: 2000 }, optional: false }],
      implementation: native("core.text"),
      examples: [{ title: "Plain text", props: { value: "Hello." } }],
    },
    {
      id: "core/table@1",
      alias: "CoreTableV1",
      purpose: "Rows and columns, with headings, for comparing values.",
      props: [
        { name: "columns", type: { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 12 }, optional: false },
        { name: "rows", type: { type: "array", items: { type: "array", items: { type: "string", maxLength: 200 }, maxItems: 12 }, maxItems: 200 }, optional: false },
        { name: "caption", type: { type: "string", maxLength: 120 }, optional: true },
        { name: "footer", type: { type: "slot", multiple: false }, optional: true },
      ],
      implementation: native("core.table"),
      examples: <DescriptorInput["examples"]>[
        {
          title: "Three checks",
          props: {
            columns: ["Check", "Result", "Time"],
            rows: [
              ["Lint", "Passed", "12 s"],
              ["Unit tests", "Passed", "48 s"],
              ["Build", "Failed", "3 s"],
            ],
            caption: "Checks",
          },
        },
        {
          title: "With a footer",
          props: {
            columns: ["Check", "Result"],
            rows: [
              ["Lint", "Passed"],
              ["Build", "Failed"],
            ],
            caption: "Checks",
            footer: { use: "core/text@1", props: { value: "1 of 2 passed." } },
          },
        },
      ],
    },
  ],
  bindings: [{ contractId: "core/table@1", implementationId: "core.table-stacked", rendererKey: "core.table-stacked", version: "1.0.0" }],
});

/**
 * A slider, a metric and a button: a reply binds the slider's value to a
 * `$variable`, the metric shows an expression of it, recomputed locally,
 * and a button stages an answer in the thread's message box for the person
 * to send.
 */
export const INTERACTIVE_PACK: PackInput = Object.freeze({
  format: 1,
  id: "interactive",
  name: "Interactive",
  owner: "GenUI Next",
  version: "1.2.0",
  revision: 3,
  minEngineVersion: "1.2.0",
  components: [
    {
      id: "interactive/slider@1",
      alias: "InteractiveSliderV1",
      purpose: "A labelled numeric slider with an exact-value field, whose value binds to a $variable other components read.",
      props: [
        { name: "label", type: { type: "string", maxLength: 80 }, optional: false },
        { name: "value", type: { type: "number" }, optional: false },
        { name: "min", type: { type: "number" }, optional: false },
        { name: "max", type: { type: "number" }, optional: false },
        { name: "step", type: { type: "number" }, optional: true },
      ],
      stateBindings: ["value"],
      style: ["density", "border", "accent"] as StyleLeaf[],
      implementation: native("interactive.slider"),
      examples: [{ title: "A level from 0 to 100", props: { label: "Level", value: 40, min: 0, max: 100, step: 5 } }],
    },
    {
      id: "interactive/metric@1",
      alias: "InteractiveMetricV1",
      purpose: "A labelled number with an optional unit, computed live from slider $variables.",
      props: [
        { name: "label", type: { type: "string", maxLength: 80 }, optional: false },
        { name: "value", type: { type: "number" }, optional: false },
        { name: "unit", type: { type: "string", maxLength: 16 }, optional: true },
      ],
      implementation: native("interactive.metric"),
      examples: [{ title: "A percentage", props: { label: "Doubled", value: 80, unit: "%" } }],
    },
    {
      id: "interactive/button@1",
      alias: "InteractiveButtonV1",
      purpose:
        "A button whose answer (its label when omitted) goes into the person's message box for them to send; it never sends. Buttons in one fence answer one question: a new pick replaces the earlier one.",
      props: [
        { name: "label", type: { type: "string", maxLength: 80 }, optional: false },
        { name: "answer", type: { type: "string", maxLength: 500 }, optional: true },
      ],
      actions: [{ name: "answer", payload: [{ name: "text", type: { type: "string", maxLength: 500 }, optional: false }] }],
      style: ["radius", "border"] as StyleLeaf[],
      implementation: native("interactive.button"),
      examples: [
        { title: "An answer", props: { label: "Deploy", answer: "Yes, deploy it" } },
        { title: "The label as the answer", props: { label: "Leave it" } as Record<string, string> },
      ],
    },
  ],
});

/** Packs every start installs and keeps at their shipped revision. */
export const BUILTIN_PACKS: readonly PackInput[] = Object.freeze([CORE_PACK, INTERACTIVE_PACK]);
