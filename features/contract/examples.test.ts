// Hand-written presets, as a theme author would write them, checked against
// the vendored contract (contract/*.schema.json) and the engine's validators:
// the valid ones pass everywhere and the invalid ones are refused at the path
// an author needs to fix.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { presetAssets, settingsGroups } from "../settings";
import { answerPresetGet as answerWith, ENVELOPE_VERSION as SERVED_VERSION, issuePath } from "../../themes/shared/preset-server";
import { ENVELOPE_VERSION, isLocalThemeId, presetEnvelopeValidator, presetValidator } from "./contract";
import { readPresetAnswer } from "./envelope";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..", "..");
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as unknown;

const contract = { groups: settingsGroups, assets: presetAssets };
const authorSchema = z.fromJSONSchema(readJson(join(ROOT, "contract/preset.schema.json")) as never);
const envelopeSchema = z.fromJSONSchema(readJson(join(ROOT, "contract/preset-envelope.schema.json")) as never);
const validator = presetValidator(settingsGroups, presetAssets);
const envelopeValidator = presetEnvelopeValidator(settingsGroups, presetAssets);

/**
 * The shared theme server's answer, checked with the vendored JSON Schema as
 * a theme package does; the engine's own validator must give the same answer.
 */
function answerPresetGet(_: unknown, installed: Readonly<Record<string, unknown>>, themeId: string) {
  const answer = answerWith(authorSchema, installed, themeId);
  const { message: _ours, ...engine } = answerWith(validator, installed, themeId) as { message?: string };
  const { message: _theirs, ...vendored } = answer as { message?: string };
  expect(engine, "the engine's validator agrees, apart from the wording").toEqual(vendored);
  return answer;
}

const valid = ["paper", "matrix", "tokyo-night"].map((name) => [name, readJson(join(here, "examples", `${name}.json`))] as const);
const invalid = readJson(join(here, "examples", "invalid.json")) as Array<{ mistake: string; path: string; preset: unknown }>;

describe("valid authored presets", () => {
  it.each(valid)("%s passes the vendored schema and the engine's validator", (_, preset) => {
    expect(authorSchema.safeParse(preset).success).toBe(true);
    expect(validator.safeParse(preset).success).toBe(true);
  });

  it.each(valid)("%s is served as ok and read back whole", (themeId, preset) => {
    const answer = answerPresetGet(contract, { [themeId]: preset }, themeId);
    expect(answer).toEqual({ envelopeVersion: 1, themeId, status: "ok", preset });
    expect(envelopeSchema.safeParse(answer).success).toBe(true);
    expect(envelopeValidator.safeParse(answer).success).toBe(true);
    const reading = readPresetAnswer(contract, themeId, answer);
    expect(reading).toMatchObject({ status: "ok", unsupported: [], preset });
  });
});

describe("invalid authored presets", () => {
  it("cover the mistakes listed", () => {
    expect(invalid.length).toBeGreaterThanOrEqual(10);
  });

  it.each(invalid.map((entry) => [entry.mistake, entry] as const))("refuse %s, at its path", (_, entry) => {
    expect(authorSchema.safeParse(entry.preset).success).toBe(false);
    const result = validator.safeParse(entry.preset);
    expect(result.success).toBe(false);
    expect(issuePath(result.error!.issues[0]!)).toBe(entry.path);
    expect(issuePath(authorSchema.safeParse(entry.preset).error!.issues[0]!), "from the vendored schema").toBe(entry.path);
  });

  it.each(invalid.map((entry) => [entry.mistake, entry] as const))("installed with %s, are served as unavailable", (_, entry) => {
    const answer = answerPresetGet(contract, { paper: entry.preset }, "paper");
    expect(answer).toMatchObject({ envelopeVersion: 1, themeId: "paper", status: "unavailable", reason: "invalid_preset", path: entry.path });
    expect(envelopeSchema.safeParse(answer).success).toBe(true);
    expect(envelopeValidator.safeParse(answer).success).toBe(true);
    expect(readPresetAnswer(contract, "paper", answer)).toMatchObject({
      status: "unavailable",
      reason: "supplier",
      supplierReason: "invalid_preset",
      path: entry.path,
    });
  });
});

describe("answerPresetGet", () => {
  it("writes the envelope version the contract defines", () => {
    expect(SERVED_VERSION).toBe(ENVELOPE_VERSION);
  });

  it("answers invalid_theme_id for an id that is not local", () => {
    for (const themeId of ["plugin:theme-paper:paper", "", "-paper"]) {
      expect(answerPresetGet(contract, { paper: null }, themeId)).toMatchObject({ status: "unavailable", reason: "invalid_theme_id" });
    }
  });

  it("answers none for a theme without a preset", () => {
    expect(answerPresetGet(contract, { plain: null }, "plain")).toEqual({ envelopeVersion: 1, themeId: "plain", status: "none" });
  });

  it("answers unavailable for an id the package does not supply", () => {
    const answer = answerPresetGet(contract, { paper: null }, "ink");
    expect(answer).toMatchObject({ envelopeVersion: 1, themeId: "ink", status: "unavailable", reason: "unknown_theme" });
    expect(envelopeValidator.safeParse(answer).success).toBe(true);
  });

  it("answers unavailable for a valid preset filed under another id", () => {
    const [, paper] = valid[0]!;
    const answer = answerPresetGet(contract, { "paper-dark": paper }, "paper-dark");
    expect(answer).toMatchObject({ status: "unavailable", reason: "theme_mismatch", path: "themeId" });
    expect(envelopeValidator.safeParse(answer).success).toBe(true);
  });

  it("never throws, and keeps each answer inside the envelope contract", () => {
    const installed: Record<string, unknown> = { a: undefined, b: 1, c: "x", d: [], e: { version: 2 } };
    for (const themeId of [...Object.keys(installed), "plugin:x:a", "", "__proto__", "constructor", "toString"]) {
      const answer = answerPresetGet(contract, installed, themeId);
      // The method's input schema refuses an id that is not local, so the
      // envelope (whose themeId must be local) cannot hold it.
      if (!isLocalThemeId(themeId)) {
        expect(answer, themeId).toMatchObject({ status: "unavailable", reason: "invalid_theme_id" });
        continue;
      }
      expect(envelopeValidator.safeParse(answer).success, `${themeId}: ${JSON.stringify(answer)}`).toBe(true);
      expect(answer.status, themeId).toBe("unavailable");
    }
  });
});
