// genui.activeSet: what a fence renders against, projected from one read of
// the genui service. Browser-safe: the schema is shared with the app.
//
// - `callable`: each callable native contract's signature, the native
//   renderer that serves it, the props it binds to state, and the actions
//   it declares (names and payload fields). Signatures only, never
//   examples or descriptions.
// - `recipes`: each callable recipe's signature, its template as stored (each
//   `use` a contract ID that is callable in the same answer, native or
//   recipe) and its expansion, which the fence's bounds count.
// - `unavailable`: every installed contract that is not callable, with its
//   signature and the reason, and every removed contract the ledger still
//   knows, by its alias and ID only (the ledger keeps its descriptor), so
//   what is removed never keeps the list past the cap. A fence draws a
//   stand-in for these instead of failing.
// - `style`: resolved style, delivered apart from the library, so a style
//   edit does not rebuild it.
// - `enabled` is reserved for genui.enabled; always true until it lands.
// - Past ACTIVE_SET_MAX_BYTES of JSON, both lists are dropped and the issue
//   `too_large` is set; fences then show their source with that reason.
import { z } from "zod";
import type { ActiveSet, ActiveStatus } from "./active-set";
import { recipeExpander, type CatalogSnapshot } from "./catalog";
import { compileSignature } from "./signature";
import { selectionFromValues } from "./selection";
import { recipeNodeSchema, STYLE_DEFAULTS, type StyleValues } from "./schema";

export const ACTIVE_SET_MAX_BYTES = 512 * 1024;

const signatureSchema = z.strictObject({
  text: z.string(),
  params: z.array(
    z.strictObject({
      position: z.number().int(),
      name: z.string(),
      // The prop's type, as the pack declares it (schema.ts).
      type: z.record(z.string(), z.unknown()),
      optional: z.boolean(),
      description: z.string().optional(),
    }),
  ),
});
export type AnswerSignature = z.infer<typeof signatureSchema>;

/** A declared action: its name and payload fields, typed as the pack declares them. */
const answerActionSchema = z.strictObject({
  name: z.string(),
  payload: z.array(z.strictObject({ name: z.string(), type: z.record(z.string(), z.unknown()), optional: z.boolean() })),
});
export type AnswerAction = z.infer<typeof answerActionSchema>;

/** Why an installed contract is not callable. */
const HELD_BACK_REASONS = ["component-off", "pack-off", "dependency-off", "renderer-missing"] as const;
export const UNAVAILABLE_REASONS = [...HELD_BACK_REASONS, "removed"] as const;
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number];

const styleRecord = z.record(z.string(), z.string());

const recipeSchema = z.strictObject({
  id: z.string(),
  alias: z.string(),
  signature: signatureSchema,
  stateBindings: z.array(z.string()),
  template: recipeNodeSchema,
  /** The full expansion, nested recipes drawn where they are used. */
  expansion: z.strictObject({
    /** Nodes it draws, its own slot inputs' content excluded. */
    nodes: z.number().int(),
    /** Its depth; the root is 1. */
    depth: z.number().int(),
    /** Per slot input: how many places it draws the content (through any forwarding), and the deepest level the content's root lands at; 0 and 0 when never. */
    slots: z.record(z.string(), z.strictObject({ placements: z.number().int(), depth: z.number().int() })),
  }),
});
export type AnswerRecipe = z.infer<typeof recipeSchema>;

export const activeSetAnswerSchema = z.strictObject({
  epoch: z.string(),
  seq: z.number().int(),
  catalogRev: z.number().int(),
  enabled: z.boolean(),
  callable: z.array(
    // stateBindings: the props a reply's $variables may bind to (two-way); the fence stores what they write.
    z.strictObject({
      id: z.string(),
      alias: z.string(),
      signature: signatureSchema,
      rendererKey: z.string(),
      stateBindings: z.array(z.string()),
      actions: z.array(answerActionSchema),
    }),
  ),
  recipes: z.array(recipeSchema),
  unavailable: z.array(
    z.discriminatedUnion("reason", [
      // library: the library that is off, for a pack-off entry only (its note names it).
      z.strictObject({ id: z.string(), alias: z.string(), signature: signatureSchema, reason: z.enum(HELD_BACK_REASONS), message: z.string(), library: z.string().optional() }),
      // A removed contract: its alias and ID, no signature.
      z.strictObject({ id: z.string(), alias: z.string(), reason: z.literal("removed"), message: z.string() }),
    ]),
  ),
  style: z.strictObject({ shared: styleRecord, perComponent: z.record(z.string(), styleRecord) }),
  issues: z.array(z.strictObject({ code: z.string(), message: z.string() })),
});
export type ActiveSetAnswer = z.infer<typeof activeSetAnswerSchema>;

/**
 * The library key: the callable and unavailable projections, renderer keys
 * and reasons included. The fence store rebuilds its OpenUI library only when
 * it changes, and the agent tools' revision token is derived from it.
 */
export const libraryKeyOf = (answer: ActiveSetAnswer): string =>
  JSON.stringify([
    answer.callable.map((c) => [c.id, c.alias, c.signature, c.rendererKey, c.actions]),
    answer.recipes.map((r) => [r.id, r.alias, r.signature, r.stateBindings, r.template, r.expansion]),
    // A pack-off entry's library is its contract's pack, fixed by the id, so it is not in the key.
    // A removed entry has no signature: null in its place.
    answer.unavailable.map((u) => [u.id, u.alias, u.reason === "removed" ? null : u.signature, u.reason]),
  ]);

/** The status key: whether generative UI is on, and the issues a fence shows. */
export const statusKeyOf = (answer: ActiveSetAnswer): string => JSON.stringify([answer.enabled, answer.issues]);

/** What the projection reads: one genui service read. */
export interface AnswerSource {
  appearance: { epoch: string; seq: number; catalogRev: number | null; values: Readonly<Record<string, unknown>> };
  catalog: CatalogSnapshot;
  active: ActiveSet;
}

const REASON_OF: Readonly<Record<Exclude<ActiveStatus, "callable">, UnavailableReason>> = {
  "component-off": "component-off",
  "pack-off": "pack-off",
  "dependency-off": "dependency-off",
  unavailable: "renderer-missing",
};

const signatureOf = (descriptor: Parameters<typeof compileSignature>[0]): AnswerSignature => {
  const { text, params } = compileSignature(descriptor);
  return { text, params: params.map((p) => ({ ...p, type: p.type as unknown as Record<string, unknown> })) };
};

export function projectActiveSet(
  { appearance, catalog, active }: AnswerSource,
  issues: readonly { code: string; message: string }[],
  maxBytes: number = ACTIVE_SET_MAX_BYTES,
): ActiveSetAnswer {
  const callable: ActiveSetAnswer["callable"] = [];
  const recipes: ActiveSetAnswer["recipes"] = [];
  const unavailable: ActiveSetAnswer["unavailable"] = [];
  const perComponent: Record<string, Record<string, string>> = {};
  const expand = recipeExpander((id) => catalog.contracts.get(id)?.descriptor);
  for (const entry of active.entries.values()) {
    const descriptor = catalog.contracts.get(entry.id)!.descriptor;
    const signature = signatureOf(descriptor);
    if (entry.callable && entry.implementation.kind === "native" && entry.implementation.rendererKey !== undefined) {
      const actions = descriptor.actions.map((a) => ({
        name: a.name,
        payload: a.payload.map((f) => ({ name: f.name, type: f.type as Record<string, unknown>, optional: f.optional })),
      }));
      callable.push({ id: entry.id, alias: entry.alias, signature, rendererKey: entry.implementation.rendererKey, stateBindings: [...descriptor.stateBindings], actions });
      perComponent[entry.id] = { ...entry.style } as Record<string, string>;
    } else if (entry.callable && descriptor.implementation.kind === "recipe") {
      const summary = expand(descriptor)!;
      const slots: AnswerRecipe["expansion"]["slots"] = {};
      for (const prop of descriptor.props) {
        if (prop.type.type !== "slot") continue;
        const placements = summary.placements.get(prop.name) ?? 0;
        slots[prop.name] = { placements, depth: placements === 0 ? 0 : summary.placementDepth.get(prop.name)! + 1 };
      }
      recipes.push({
        id: entry.id,
        alias: entry.alias,
        signature,
        stateBindings: [...descriptor.stateBindings],
        template: descriptor.implementation.template,
        expansion: { nodes: summary.nodes, depth: summary.depth, slots },
      });
    } else {
      // A callable native with no renderer key has nothing to draw it.
      const reason = entry.callable ? "renderer-missing" : REASON_OF[entry.status as Exclude<ActiveStatus, "callable">];
      const library = reason === "pack-off" ? { library: catalog.contracts.get(entry.id)!.packId } : {};
      unavailable.push({ id: entry.id, alias: entry.alias, signature, reason, message: entry.reason ?? reason, ...library });
    }
  }
  for (const record of catalog.ledger.values()) {
    if (record.installed) continue;
    unavailable.push({ id: record.contractId, alias: record.alias, reason: "removed", message: `${record.contractId} is no longer installed.` });
  }
  const shared: StyleValues = { ...STYLE_DEFAULTS, ...selectionFromValues(appearance.values).style.shared };
  const answer: ActiveSetAnswer = {
    epoch: appearance.epoch,
    seq: appearance.seq,
    catalogRev: appearance.catalogRev ?? catalog.revision,
    enabled: true,
    callable,
    recipes,
    unavailable,
    style: { shared: shared as Record<string, string>, perComponent },
    issues: issues.map(({ code, message }) => ({ code, message })),
  };
  if (new TextEncoder().encode(JSON.stringify(answer)).length <= maxBytes) return answer;
  return {
    ...answer,
    callable: [],
    recipes: [],
    unavailable: [],
    style: { shared: answer.style.shared, perComponent: {} },
    issues: [...answer.issues, { code: "too_large", message: `The component list is larger than ${Math.round(maxBytes / 1024)} KiB.` }],
  };
}
