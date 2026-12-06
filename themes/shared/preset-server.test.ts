import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { presetRpcContract, withoutDefaults } from "./preset-server";

const contract = {
  preset: JSON.parse(readFileSync("contract/preset.schema.json", "utf8")) as unknown,
  envelope: JSON.parse(readFileSync("contract/preset-envelope.schema.json", "utf8")) as unknown,
};

describe("withoutDefaults", () => {
  it("drops default keywords at every depth and keeps a property named default", () => {
    expect(
      withoutDefaults({
        type: "object",
        default: {},
        properties: { default: { type: "number", default: 1 }, list: { type: "array", items: [{ default: 2, type: "string" }] } },
        oneOf: [{ const: 1, default: 1 }],
      }),
    ).toEqual({
      type: "object",
      properties: { default: { type: "number" }, list: { type: "array", items: [{ type: "string" }] } },
      oneOf: [{ const: 1 }],
    });
  });

  it("finds defaults in the generated contract and none after", () => {
    expect(JSON.stringify(contract.preset)).toContain('"default"');
    expect(JSON.stringify(withoutDefaults(contract.preset))).not.toMatch(/"default":(?!\{"type")/);
  });
});

describe("presetRpcContract", () => {
  const method = presetRpcContract(contract)["preset.get"] as unknown as {
    input: { safeParse(value: unknown): { success: boolean } };
    output: { parse(value: unknown): unknown };
  };

  it("passes a sparse preset through its output schema unchanged", () => {
    const answer = {
      envelopeVersion: 1,
      themeId: "paper",
      status: "ok",
      preset: { version: 2, themeId: "paper", settings: { background: { glass: 0.2 } } },
    };
    expect(method.output.parse(structuredClone(answer))).toEqual(answer);
  });

  it("takes a local theme id only", () => {
    expect(method.input.safeParse({ themeId: "paper" }).success).toBe(true);
    for (const themeId of ["plugin:theme-paper:paper", "", "x".repeat(65)]) expect(method.input.safeParse({ themeId }).success, themeId).toBe(false);
    expect(method.input.safeParse({ themeId: "paper", extra: 1 }).success).toBe(false);
  });
});
