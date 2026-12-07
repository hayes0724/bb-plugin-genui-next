// The manager's methods: Settings → Generative UI → Components and Style.
// Server only.
//
// - `genui.manager` and `genui.manager.details` read (manager.ts).
// - `genui.selection` and `genui.library.remove` run the CLI's own planners
//   and write cores (commands.ts), so a change made here is the change the
//   command makes, with the same preview token and the same refusal codes.
//   Preview first; the commit names the preview's token.
// - `genui.manager.preview` draws one component, an unsaved definition or
//   the Style section's sample, in memory only (manager-preview.ts).
// - `genui.style.set` writes one themed style leaf, shared or for one
//   component, through the same service; `null` gives it back to the theme.
//   It plans with the CLI's `planStyle` (`genui style set` / `style inherit`),
//   so both refuse the same values and write the same path.
import { PluginCliError } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { Basis } from "../appearance/store";
import { catalogResult, planBind, planComponents, planDisable, planEnable, planRemovePack, planStyle, planSwap, selectionResult, type Reply } from "./commands";
import { detailsAnswerSchema, managerAnswerSchema, projectDetails, projectManager } from "./manager";
import { previewAnswerSchema, previewOf, type PreviewInput } from "./manager-preview";
import { STYLE_LEAF_NAMES, type StyleLeaf } from "./schema";
import type { GenuiService, GenuiView } from "./service";

const ids = z.array(z.string().min(1).max(96)).min(1).max(256);
const intentSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("enable"), packs: ids }),
  z.strictObject({ kind: z.literal("disable"), packs: ids, disableDependants: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("swap"), from: z.string().min(1).max(96), to: z.string().min(1).max(96), disableDependants: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("bind"), id: z.string().min(1).max(96), implementation: z.string().min(1).max(96) }),
  z.strictObject({ kind: z.literal("components"), ids, on: z.boolean(), disableDependants: z.boolean().optional() }),
]);
export type Intent = z.infer<typeof intentSchema>;

const writeInput = { preview: z.boolean(), expect: z.string().max(1024).optional() };
const basisSchema = z.strictObject({ epoch: z.string().min(1).max(128), revision: z.number().int().min(0) });
const leafSchema = z.enum(STYLE_LEAF_NAMES as [StyleLeaf, ...StyleLeaf[]]);

/** A write's reply, or its refusal as the CLI would print it. */
const resultSchema = z.union([
  z.strictObject({ ok: z.literal(true), value: z.record(z.string(), z.json()) }),
  z.strictObject({ ok: z.literal(false), code: z.string(), message: z.string(), hint: z.string().optional() }),
]);
export type WriteResult = z.infer<typeof resultSchema>;

const styleResultSchema = z.union([
  z.strictObject({ ok: z.literal(true), changed: z.boolean(), revision: z.number().int() }),
  z.strictObject({ ok: z.literal(false), code: z.enum(["invalid", "unsupported", "conflict"]), message: z.string() }),
]);
export type StyleResult = z.infer<typeof styleResultSchema>;

export const managerRpcMethods = {
  "genui.manager": { input: z.null(), output: managerAnswerSchema },
  "genui.manager.details": { input: z.strictObject({ id: z.string().min(1).max(96) }), output: detailsAnswerSchema.nullable() },
  "genui.selection": { input: z.strictObject({ intent: intentSchema, ...writeInput }), output: resultSchema },
  "genui.library.remove": { input: z.strictObject({ packId: z.string().min(1).max(96), ...writeInput }), output: resultSchema },
  "genui.manager.preview": {
    input: z.union([z.strictObject({ id: z.string().min(1).max(96) }), z.strictObject({ definition: z.json() }), z.strictObject({ sample: z.literal("style") })]),
    output: previewAnswerSchema,
  },
  "genui.style.set": {
    input: z.strictObject({ expected: basisSchema, leaf: leafSchema, value: z.string().max(32).nullable(), component: z.string().min(1).max(96).optional() }),
    output: styleResultSchema,
  },
} as const;

/** Runs a CLI write core and turns its refusal into a result. */
function run(write: () => Reply): WriteResult {
  try {
    return { ok: true, value: JSON.parse(JSON.stringify(write().value)) };
  } catch (error) {
    if (!(error instanceof PluginCliError)) throw error;
    return { ok: false, code: error.code, message: error.message, ...(error.hint === undefined ? {} : { hint: error.hint }) };
  }
}

const planOf = (intent: Intent) => (view: GenuiView) => {
  switch (intent.kind) {
    case "enable":
      return planEnable(view, intent.packs);
    case "disable":
      return planDisable(view, intent.packs);
    case "swap":
      return planSwap(view, intent.from, intent.to);
    case "bind":
      return planBind(view, intent.id, intent.implementation);
    case "components":
      return planComponents(view, intent.ids, intent.on);
  }
};

export function managerHandlers(genui: GenuiService, builtins: ReadonlySet<string>) {
  const flags = (input: { preview: boolean; expect?: string | undefined }) => ({ preview: input.preview, expect: input.expect });
  return {
    "genui.manager": () => projectManager(genui.read(), builtins),
    "genui.manager.details": ({ id }: { id: string }) => projectDetails(genui.read(), id),
    "genui.manager.preview": (input: PreviewInput) => previewOf(genui, input),
    "genui.selection": (input: { intent: Intent; preview: boolean; expect?: string | undefined }): WriteResult =>
      run(() => selectionResult(genui, flags(input), planOf(input.intent), "disableDependants" in input.intent && input.intent.disableDependants === true)),
    "genui.library.remove": (input: { packId: string; preview: boolean; expect?: string | undefined }): WriteResult =>
      run(() => catalogResult(genui, flags(input), (view) => planRemovePack(genui, view, input.packId))),
    "genui.style.set": (input: { expected: Basis; leaf: StyleLeaf; value: string | null; component?: string | undefined }): StyleResult => {
      const { expected, leaf, value, component } = input;
      let planned: ReturnType<typeof planStyle>;
      try {
        planned = planStyle(genui.read(), leaf, value, component);
      } catch (error) {
        if (!(error instanceof PluginCliError)) throw error;
        // An unknown component is one that does not use the setting, as Settings words it.
        if (error.code === "invalid") return { ok: false, code: "invalid", message: error.message };
        return { ok: false, code: "unsupported", message: `${component} does not use the ${leaf} setting.` };
      }
      if ("nothing" in planned) return { ok: true, changed: false, revision: genui.read().appearance.revision };
      const change = { expected, ...planned.change };
      const shown = genui.preview(change);
      const preview = shown.ok && "preview" in shown ? shown.preview : null;
      const done = preview === null ? shown : genui.write({ ...change, preview });
      if (done.ok) return { ok: true, changed: "changed" in done ? done.changed : true, revision: genui.read().appearance.revision };
      if (done.code === "conflict") return { ok: false, code: "conflict", message: "Style changed since this was shown; showing it again." };
      return { ok: false, code: "invalid", message: "issues" in done ? done.issues.map((issue) => issue.message).join("; ") : "Refused." };
    },
  };
}
