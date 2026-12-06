// What this build of the generative-UI engine can serve, and the packs it
// ships. Shared by the server and the app bundle.
//
// The native renderer keys are the renderers compiled into the bundle
// (features/genui/fence/). Every catalog revision records the engine it was
// resolved under, so changing this file makes the next start commit a new
// catalog revision (persist.ts).
//
// Built-in packs are installed and brought up to their shipped revision on
// every start. They cannot be removed or replaced, and their IDs and
// aliases are reserved (catalog.ts, `builtins`). Turning one off is the
// person's choice in `genui.libraries`.
import type { CatalogEnvironment } from "./catalog";
import type { PackInput } from "./schema";

/** The core pack's native renderer keys, one per component. */
export const CORE_RENDERERS = Object.freeze(["core.card", "core.stack", "core.text"] as const);

export const GENUI_ENGINE: CatalogEnvironment = Object.freeze({
  engineVersion: "1.0.0",
  nativeRenderers: Object.freeze(new Set<string>(CORE_RENDERERS)) as ReadonlySet<string>,
});

const native = (key: (typeof CORE_RENDERERS)[number]) =>
  ({ kind: "native", implementationId: key, rendererKey: key, version: "1.0.0" }) as const;

/** A card, a stack and text: enough for a first generated view. */
export const CORE_PACK: PackInput = Object.freeze({
  format: 1,
  id: "core",
  name: "Core",
  owner: "GenUI Next",
  version: "1.0.0",
  revision: 1,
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
  ],
});

/** Packs every start installs and keeps at their shipped revision. */
export const BUILTIN_PACKS: readonly PackInput[] = Object.freeze([CORE_PACK]);
