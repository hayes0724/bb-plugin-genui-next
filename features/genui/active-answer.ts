// genui.activeSet: what a fence renders against, projected from one read of
// the genui service. Browser-safe: the schema is shared with the app.
//
// - `callable`: each callable contract's signature and the native renderer
//   that serves it. Signatures only, never examples or descriptions.
// - `unavailable`: every installed contract that is not callable, with the
//   reason, and every removed contract the ledger still knows. A fence draws
//   a stand-in for these instead of failing.
// - `style`: resolved style, delivered apart from the library, so a style
//   edit does not rebuild it.
// - `enabled` is reserved for genui.enabled; always true until it lands.
// - Past ACTIVE_SET_MAX_BYTES of JSON, both lists are dropped and the issue
//   `too_large` is set; fences then show their source with that reason.
import { z } from "zod";
import type { ActiveSet, ActiveStatus } from "./active-set";
import type { CatalogSnapshot } from "./catalog";
import { compileSignature } from "./signature";
import { selectionFromValues } from "./selection";
import { STYLE_DEFAULTS, type StyleValues } from "./schema";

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

export const UNAVAILABLE_REASONS = ["component-off", "pack-off", "dependency-off", "renderer-missing", "recipe", "removed"] as const;
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number];

const styleRecord = z.record(z.string(), z.string());

export const activeSetAnswerSchema = z.strictObject({
  epoch: z.string(),
  seq: z.number().int(),
  catalogRev: z.number().int(),
  enabled: z.boolean(),
  callable: z.array(z.strictObject({ id: z.string(), alias: z.string(), signature: signatureSchema, rendererKey: z.string() })),
  unavailable: z.array(
    z.strictObject({ id: z.string(), alias: z.string(), signature: signatureSchema, reason: z.enum(UNAVAILABLE_REASONS), message: z.string() }),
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
    answer.callable.map((c) => [c.id, c.alias, c.signature, c.rendererKey]),
    answer.unavailable.map((u) => [u.id, u.alias, u.signature, u.reason]),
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
  const unavailable: ActiveSetAnswer["unavailable"] = [];
  const perComponent: Record<string, Record<string, string>> = {};
  for (const entry of active.entries.values()) {
    const descriptor = catalog.contracts.get(entry.id)!.descriptor;
    const signature = signatureOf(descriptor);
    if (entry.callable && entry.implementation.kind === "native" && entry.implementation.rendererKey !== undefined) {
      callable.push({ id: entry.id, alias: entry.alias, signature, rendererKey: entry.implementation.rendererKey });
      perComponent[entry.id] = { ...entry.style } as Record<string, string>;
    } else if (entry.callable) {
      unavailable.push({ id: entry.id, alias: entry.alias, signature, reason: "recipe", message: "Custom components do not render in fences yet." });
    } else {
      const reason = REASON_OF[entry.status as Exclude<ActiveStatus, "callable">];
      unavailable.push({ id: entry.id, alias: entry.alias, signature, reason, message: entry.reason ?? reason });
    }
  }
  for (const record of catalog.ledger.values()) {
    if (record.installed) continue;
    unavailable.push({
      id: record.contractId,
      alias: record.alias,
      signature: signatureOf(record.descriptor),
      reason: "removed",
      message: `${record.contractId} is no longer installed.`,
    });
  }
  const shared: StyleValues = { ...STYLE_DEFAULTS, ...selectionFromValues(appearance.values).style.shared };
  const answer: ActiveSetAnswer = {
    epoch: appearance.epoch,
    seq: appearance.seq,
    catalogRev: appearance.catalogRev ?? catalog.revision,
    enabled: true,
    callable,
    unavailable,
    style: { shared: shared as Record<string, string>, perComponent },
    issues: issues.map(({ code, message }) => ({ code, message })),
  };
  if (new TextEncoder().encode(JSON.stringify(answer)).length <= maxBytes) return answer;
  return {
    ...answer,
    callable: [],
    unavailable: [],
    style: { shared: answer.style.shared, perComponent: {} },
    issues: [...answer.issues, { code: "too_large", message: `The component list is larger than ${Math.round(maxBytes / 1024)} KiB.` }],
  };
}
