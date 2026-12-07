// The packs.get contract: the reader, the call failures, and the author's
// JSON Schema agreeing with the reader on the published fixtures.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { withoutDefaults } from "../../themes/shared/preset-server";
import {
  MAX_PROVIDER_PACKS,
  PACKS_CALL_FAILURES,
  packsEnvelopeJsonSchema,
  packsInvalidSamples,
  packsOkSample,
  readPacksAnswer,
  readPacksCall,
} from "./packs";

const ok = packsOkSample();

describe("readPacksAnswer", () => {
  it("reads ok with its packs as given", () => {
    expect(readPacksAnswer(ok)).toEqual({ status: "ok", packs: ok.packs });
  });

  it("reads none", () => {
    expect(readPacksAnswer({ envelopeVersion: 1, status: "none" })).toEqual({ status: "none" });
  });

  it("reads the provider's own reason, unsupported_format included", () => {
    expect(readPacksAnswer({ envelopeVersion: 1, status: "unavailable", reason: "unsupported_format", message: "Only format 2." })).toEqual({
      status: "unavailable",
      reason: "provider",
      providerReason: "unsupported_format",
      message: "Only format 2.",
    });
    expect(readPacksAnswer({ envelopeVersion: 1, status: "unavailable", reason: "busy" })).toMatchObject({ message: "The provider reports busy." });
  });

  it("takes 1 to 16 packs", () => {
    const one = (ok.packs as unknown[])[0];
    expect(readPacksAnswer({ ...ok, packs: Array.from({ length: MAX_PROVIDER_PACKS }, () => one) })).toMatchObject({ status: "ok" });
  });

  it.each(packsInvalidSamples())("refuses an answer faulty at $path", ({ path, answer }) => {
    const reading = readPacksAnswer(answer);
    expect(reading.status).toBe("unavailable");
    if (reading.status !== "unavailable") return;
    expect(reading.reason).toMatch(/^(invalid_envelope|unsupported_envelope_version)$/);
    expect(reading.path ?? "").toBe(path);
  });

  it("reads a newer envelope version as unsupported", () => {
    expect(readPacksAnswer({ ...ok, envelopeVersion: 2 })).toMatchObject({ status: "unavailable", reason: "unsupported_envelope_version" });
  });
});

describe("readPacksCall", () => {
  const failing = (code?: string) => () => Promise.reject(Object.assign(new Error("failed"), code === undefined ? {} : { code }));

  it.each(Object.entries(PACKS_CALL_FAILURES))("reads the call failure %s as %s", async (code, reason) => {
    expect(await readPacksCall(failing(code))).toEqual({ status: "unavailable", reason, message: "failed", callCode: code });
  });

  it("reads an unlisted code and a failure without one as unreachable", async () => {
    expect(await readPacksCall(failing("brand_new"))).toMatchObject({ reason: "provider_unreachable", callCode: "brand_new" });
    expect(await readPacksCall(failing())).toEqual({ status: "unavailable", reason: "provider_unreachable", message: "failed" });
  });

  it("reads a successful call's answer", async () => {
    expect(await readPacksCall(() => Promise.resolve(ok))).toMatchObject({ status: "ok" });
  });
});

describe("the author's JSON Schema", () => {
  const schema = z.fromJSONSchema(withoutDefaults(packsEnvelopeJsonSchema()) as never);

  it("accepts the ok sample, none and unavailable", () => {
    expect(schema.safeParse(ok).success).toBe(true);
    expect(schema.safeParse({ envelopeVersion: 1, status: "none" }).success).toBe(true);
    expect(schema.safeParse({ envelopeVersion: 1, status: "unavailable", reason: "unsupported_format" }).success).toBe(true);
  });

  it.each(packsInvalidSamples())("refuses what the reader refuses at $path", ({ answer }) => {
    expect(schema.safeParse(answer).success).toBe(false);
  });

  it("checks the packs themselves", () => {
    const pack = (ok.packs as Array<Record<string, unknown>>)[0]!;
    expect(schema.safeParse({ ...ok, packs: [{ ...pack, id: "Not A Pack Id" }] }).success).toBe(false);
    expect(schema.safeParse({ ...ok, packs: [{ ...pack, script: "alert(1)" }] }).success).toBe(false);
  });
});
