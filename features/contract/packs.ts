// The caller's side of `packs.get`: how another installed plugin offers
// declarative component packs, and how GenUI Next reads its answer.
//
// - Request: `{format}`, the pack format the caller reads (PACK_FORMAT).
// - Answer: `{envelopeVersion: 1, status}` with `status` `ok` (and `packs`, 1
//   to 16 packs), `none` (the plugin serves no packs now) or `unavailable`
//   (with a stable lower snake case `reason` and an optional `message`). A
//   provider asked for a format it does not serve answers `unavailable` with
//   reason `unsupported_format`. This mirrors `preset.get`.
// - packsAnswerSchema: the outputSchema for bb.sdk.plugins.callRpc. Any JSON
//   object, every field kept, so readPacksAnswer can name the fault.
// - readPacksAnswer: one reading, ok, none or unavailable; never throws. It
//   checks the envelope only. The packs themselves are the catalog's to
//   validate, with the same rules as a local file.
// - packsEnvelopeJsonSchema: the author's JSON Schema, packs included, for a
//   provider's own CI (contract/packs-envelope.schema.json).
//
// Shared by the server and the app bundle: no Node or SDK runtime imports.
import { z } from "zod";
import { PACK_FORMAT, packSchema } from "../genui/schema";

export const PACKS_METHOD = "packs.get";
export const PACKS_ENVELOPE_VERSION = 1;
export const MAX_PROVIDER_PACKS = 16;

export const packsRequestSchema = z.strictObject({ format: z.number().int().min(1) });
export type PacksRequest = z.infer<typeof packsRequestSchema>;

/** The outputSchema for `packs.get`: any JSON object, every field kept. */
export const packsAnswerSchema = z.record(z.string(), z.json());

export type PacksUnavailableReason =
  /** The answer is not an envelope, or an envelope field is wrong. */
  | "invalid_envelope"
  | "unsupported_envelope_version"
  /** The plugin is loaded but has no packs.get. */
  | "no_packs_method"
  /** The provider or the host refused the call itself (input, permission, origin). */
  | "call_refused"
  /** The provider is not loaded, is gone, failed or did not answer this time. */
  | "provider_unreachable"
  /** The provider answered unavailable itself; see providerReason. */
  | "provider";

export type PacksReading =
  | { status: "ok"; packs: unknown[] }
  | { status: "none" }
  | {
      status: "unavailable";
      reason: PacksUnavailableReason;
      /** Where in the answer, dotted. */
      path?: string;
      message: string;
      /** For `provider`, the provider's own reason, e.g. `unsupported_format`. */
      providerReason?: string;
      /** For a failed call, the RPC error code it was read from. */
      callCode?: string;
    };

type Unavailable = Extract<PacksReading, { status: "unavailable" }>;
const REASON = /^[a-z][a-z0-9_]*$/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const invalid = (path: string | undefined, message: string): Unavailable => ({
  status: "unavailable",
  reason: "invalid_envelope",
  ...(path === undefined ? {} : { path }),
  message,
});
const KEYS: Readonly<Record<string, readonly string[]>> = {
  ok: ["envelopeVersion", "status", "packs"],
  none: ["envelopeVersion", "status"],
  unavailable: ["envelopeVersion", "status", "reason", "message"],
};

/** Reads a provider's answer to `packs.get`. Never throws. */
export function readPacksAnswer(answer: unknown): PacksReading {
  if (!isRecord(answer)) return invalid(undefined, "The answer is not a JSON object.");
  const version = answer.envelopeVersion;
  if (typeof version !== "number" || !Number.isInteger(version)) return invalid("envelopeVersion", "The envelope version is not an integer.");
  if (version !== PACKS_ENVELOPE_VERSION) {
    return { status: "unavailable", reason: "unsupported_envelope_version", path: "envelopeVersion", message: `Envelope version ${version} is not supported.` };
  }
  const status = answer.status;
  if (typeof status !== "string" || !Object.hasOwn(KEYS, status)) return invalid("status", "The status is not ok, none or unavailable.");
  const extra = Object.keys(answer).find((key) => !KEYS[status]!.includes(key));
  if (extra !== undefined) return invalid(extra, `A ${status} answer has no field ${extra}.`);
  switch (status) {
    case "ok": {
      const packs = answer.packs;
      if (!Array.isArray(packs) || packs.length < 1 || packs.length > MAX_PROVIDER_PACKS) {
        return invalid("packs", `An ok answer carries 1 to ${MAX_PROVIDER_PACKS} packs.`);
      }
      return { status: "ok", packs };
    }
    case "none":
      return { status: "none" };
    default: {
      if (typeof answer.reason !== "string" || !REASON.test(answer.reason)) {
        return invalid("reason", "An unavailable answer needs a stable, lower snake case reason.");
      }
      if (answer.message !== undefined && (typeof answer.message !== "string" || answer.message === "")) {
        return invalid("message", "The message is a non-empty string when present.");
      }
      const message = typeof answer.message === "string" ? answer.message : `The provider reports ${answer.reason}.`;
      return { status: "unavailable", reason: "provider", providerReason: answer.reason, message };
    }
  }
}

/**
 * How a failed call is read, by the RPC error code bb.sdk.plugins.callRpc
 * rejects with. A code not listed and a failure without one (an abort, a
 * timeout) are `provider_unreachable`.
 */
export const PACKS_CALL_FAILURES: Readonly<Record<string, Exclude<PacksUnavailableReason, "provider" | "unsupported_envelope_version">>> = {
  unknown_method: "no_packs_method",
  invalid_output: "invalid_envelope",
  invalid_response: "invalid_envelope",
  non_json_result: "invalid_envelope",
  invalid_input: "call_refused",
  invalid_json: "call_refused",
  invalid: "call_refused",
  forbidden: "call_refused",
  not_found: "call_refused",
  conflict: "call_refused",
  invalid_caller: "call_refused",
  forbidden_origin: "call_refused",
  unsupported_media_type: "call_refused",
  plugin_not_found: "provider_unreachable",
  plugin_not_running: "provider_unreachable",
  transport_error: "provider_unreachable",
  handler_error: "provider_unreachable",
  unknown_error: "provider_unreachable",
};

/** Calls `packs.get` through `call` and reads the answer or the failure. */
export async function readPacksCall(call: () => Promise<unknown>): Promise<PacksReading> {
  let answer: unknown;
  try {
    answer = await call();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = isRecord(error) && typeof error.code === "string" ? error.code : undefined;
    if (code === undefined) return { status: "unavailable", reason: "provider_unreachable", message };
    const reason = Object.hasOwn(PACKS_CALL_FAILURES, code) ? PACKS_CALL_FAILURES[code]! : "provider_unreachable";
    return { status: "unavailable", reason, message, callCode: code };
  }
  return readPacksAnswer(answer);
}

// ---- Author schema and fixtures ----------------------------------------------------

type JsonObject = Record<string, unknown>;

/** The author's JSON Schema for a `packs.get` answer. */
export function packsEnvelopeJsonSchema(): JsonObject {
  const { $schema, $defs, ...pack } = z.toJSONSchema(packSchema, { io: "input", unrepresentable: "any" }) as JsonObject;
  const base = (status: string) => ({ envelopeVersion: { const: PACKS_ENVELOPE_VERSION }, status: { const: status } });
  return {
    $schema,
    title: "GenUI Next packs.get answer",
    description:
      "A plugin's answer to packs.get({format}): ok with 1 to 16 declarative component packs, none when it serves none, or unavailable with a stable reason (unsupported_format for a pack format it does not serve). Byte limits, aliases unique across the catalog, dependencies, cycles and examples are checked when the packs are imported.",
    oneOf: [
      {
        type: "object",
        additionalProperties: false,
        required: ["envelopeVersion", "status", "packs"],
        properties: { ...base("ok"), packs: { type: "array", minItems: 1, maxItems: MAX_PROVIDER_PACKS, items: { $ref: "#/$defs/pack" } } },
      },
      { type: "object", additionalProperties: false, required: ["envelopeVersion", "status"], properties: base("none") },
      {
        type: "object",
        additionalProperties: false,
        required: ["envelopeVersion", "status", "reason"],
        properties: { ...base("unavailable"), reason: { type: "string", pattern: REASON.source }, message: { type: "string", minLength: 1 } },
      },
    ],
    $defs: { ...($defs as JsonObject | undefined), pack },
  };
}

/** A valid `ok` answer with one small pack. */
export function packsOkSample(): JsonObject {
  return {
    envelopeVersion: PACKS_ENVELOPE_VERSION,
    status: "ok",
    packs: [
      {
        format: PACK_FORMAT,
        id: "acme.reports",
        name: "Acme reports",
        owner: "Acme",
        version: "1.0.0",
        revision: 1,
        minEngineVersion: "1.0.0",
        components: [
          {
            id: "acme.reports/summary@1",
            alias: "AcmeSummary",
            purpose: "Show a one-line summary.",
            props: [{ name: "text", type: { type: "string", maxLength: 200 }, optional: false }],
            implementation: { kind: "recipe", implementationId: "acme.summary", version: "1.0.0", template: { use: "core/text@1", props: { value: { input: "text" } } } },
            dependencies: ["core/text@1"],
            examples: [{ title: "Basic", props: { text: "All tests pass." } }],
          },
        ],
      },
    ],
  };
}

/** Answers the reader and the JSON Schema both refuse, each with the path at fault. */
export function packsInvalidSamples(): Array<{ path: string; answer: unknown }> {
  const ok = packsOkSample();
  const fifteen = (ok.packs as unknown[])[0];
  return [
    { path: "", answer: [] },
    { path: "envelopeVersion", answer: { ...ok, envelopeVersion: "1" } },
    { path: "envelopeVersion", answer: { ...ok, envelopeVersion: 2 } },
    { path: "status", answer: { ...ok, status: "partial" } },
    { path: "packs", answer: { ...ok, packs: [] } },
    { path: "packs", answer: { ...ok, packs: Array.from({ length: MAX_PROVIDER_PACKS + 1 }, () => fifteen) } },
    { path: "packs", answer: { envelopeVersion: 1, status: "ok" } },
    { path: "extra", answer: { ...ok, extra: true } },
    { path: "packs", answer: { envelopeVersion: 1, status: "none", packs: ok.packs } },
    { path: "reason", answer: { envelopeVersion: 1, status: "unavailable" } },
    { path: "reason", answer: { envelopeVersion: 1, status: "unavailable", reason: "Not Ready" } },
    { path: "message", answer: { envelopeVersion: 1, status: "unavailable", reason: "busy", message: "" } },
  ];
}
