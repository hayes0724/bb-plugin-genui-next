// Active-set answers for the fence tests, built through the real catalog and
// projection from the shipped core pack. Not part of any bundle.
import { projectActiveSet, type ActiveSetAnswer } from "../active-answer";
import { resolveActiveSet } from "../active-set";
import { applyCatalogChanges, emptyCatalog, type CatalogEnvironment } from "../catalog";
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
  const resolved = { [LIBRARIES_PATH]: [...DEFAULT_LIBRARIES, ...extra.map((p) => p.id)], ...values };
  return projectActiveSet(
    {
      appearance: { epoch: "e", seq, catalogRev: result.snapshot.revision, values: resolved },
      catalog: result.snapshot,
      active: resolveActiveSet(result.snapshot, selectionFromValues(resolved)),
    },
    [],
  );
}
