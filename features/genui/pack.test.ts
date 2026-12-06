import { describe, expect, it } from "vitest";
import { validatePack } from "./pack";
import { GENUI_LIMITS, type DescriptorInput, type RecipeNode, type ValueType } from "./schema";
import { component, pack, threePackFixture } from "./test-fixtures";

const codes = (input: unknown) => {
  const result = validatePack(input);
  return result.ok ? [] : result.issues.map((issue) => issue.code);
};
const one = (overrides: Partial<DescriptorInput>) => pack("core", [component("core/a@1", overrides)]);

describe("validatePack", () => {
  it("accepts the fixture packs and fills defaults", () => {
    for (const input of threePackFixture()) {
      const result = validatePack(input);
      expect(result.ok, JSON.stringify(result)).toBe(true);
    }
    const result = validatePack(pack("core", [component("core/a@1")]));
    expect(result.ok && result.pack.components[0]!.enabledByDefault).toBe(true);
    expect(result.ok && result.pack.bindings).toEqual([]);
  });

  it("refuses unknown keys and other formats", () => {
    expect(codes({ ...pack("core", []), extra: 1 })).toEqual(["invalid-pack"]);
    expect(codes({ ...pack("core", []), format: 2 })).toEqual(["invalid-pack"]);
    expect(codes(one({ implementation: { kind: "native", implementationId: "a", rendererKey: "a", version: "1.0.0", url: "x" } as never }))).toEqual(["invalid-pack"]);
  });

  it("requires every contract ID to sit in the pack's namespace", () => {
    expect(codes(pack("core", [component("reports/a@1")]))).toEqual(["invalid-pack"]);
  });

  it("refuses duplicate IDs and aliases within a pack", () => {
    expect(codes(pack("core", [component("core/a@1"), component("core/a@1", { alias: "Other" })]))).toEqual([
      "duplicate-id",
    ]);
    expect(codes(pack("core", [component("core/a@1", { alias: "A" }), component("core/b@1", { alias: "A" })]))).toEqual([
      "duplicate-alias",
    ]);
  });

  it("refuses a required prop after an optional one and duplicate names", () => {
    const s: ValueType = { type: "string", maxLength: 5 };
    expect(
      codes(one({ props: [{ name: "a", type: s, optional: true }, { name: "b", type: s, optional: false }] })),
    ).toEqual(["invalid-pack"]);
    expect(
      codes(one({ props: [{ name: "a", type: s, optional: false }, { name: "a", type: s, optional: true }] })),
    ).toEqual(["invalid-pack"]);
    expect(
      codes(
        one({
          props: [
            {
              name: "o",
              type: { type: "object", fields: [{ name: "x", type: s, optional: false }, { name: "x", type: s, optional: false }] },
              optional: false,
            },
          ],
        }),
      ),
    ).toEqual(["invalid-pack"]);
  });

  it("refuses inverted number bounds, duplicate enum values and a list slot without a bound", () => {
    expect(codes(one({ props: [{ name: "n", type: { type: "number", min: 2, max: 1 }, optional: false }] }))).toEqual([
      "invalid-pack",
    ]);
    expect(codes(one({ props: [{ name: "e", type: { type: "enum", values: ["a", "a"] }, optional: false }] }))).toEqual([
      "invalid-pack",
    ]);
    expect(codes(one({ props: [{ name: "c", type: { type: "slot", multiple: true }, optional: true }] }))).toEqual([
      "invalid-pack",
    ]);
  });

  it("requires state bindings to name value props and actions to be unique", () => {
    expect(codes(one({ stateBindings: ["missing"] }))).toEqual(["invalid-pack"]);
    expect(
      codes(
        one({
          props: [{ name: "c", type: { type: "slot", multiple: false }, optional: false }],
          stateBindings: ["c"],
          examples: [{ title: "x", props: {} }],
        }),
      ),
    ).toEqual(["invalid-pack"]);
    expect(codes(one({ actions: [{ name: "go" }, { name: "go" }] }))).toEqual(["invalid-pack"]);
  });

  it("takes style as a subset of the five spec leaves, each listed once", () => {
    expect(codes(one({ style: ["density", "radius", "surface", "border", "accent"] }))).toEqual([]);
    expect(codes(one({ style: ["gap" as never] }))).toEqual(["invalid-pack"]);
    expect(codes(one({ style: ["accent", "accent"] }))).toEqual(["invalid-pack"]);
    expect(codes(one({ style: [{ token: "accent", kind: "color" } as never] }))).toEqual(["invalid-pack"]);
  });

  it("treats a dependency on itself as a cycle", () => {
    expect(codes(one({ dependencies: ["core/a@1"] }))).toEqual(["cycle"]);
  });

  describe("published limits, at and one past each bound", () => {
    const nest = (depth: number): ValueType =>
      depth === 1 ? { type: "boolean" } : { type: "array", items: nest(depth - 1), maxItems: 2 };

    it("type depth", () => {
      const at = GENUI_LIMITS.maxTypeDepth;
      expect(codes(one({ props: [{ name: "v", type: nest(at), optional: false }] }))).toEqual([]);
      expect(codes(one({ props: [{ name: "v", type: nest(at + 1), optional: false }] }))).toEqual(["invalid-pack"]);
    });

    it("prop count", () => {
      const props = (n: number) =>
        Array.from({ length: n }, (_, i) => ({ name: `p${i}`, type: { type: "boolean" as const }, optional: true }));
      expect(codes(one({ props: props(GENUI_LIMITS.maxProps) }))).toEqual([]);
      expect(codes(one({ props: props(GENUI_LIMITS.maxProps + 1) }))).toEqual(["invalid-pack"]);
    });

    it("example bytes", () => {
      const shell = JSON.stringify({ title: "T", props: { label: "" } }).length;
      const sized = (bytes: number) => ({ title: "T", props: { label: "x".repeat(bytes - shell) } });
      const at = GENUI_LIMITS.maxExampleBytes;
      expect(codes(one({ examples: [sized(at)] }))).toEqual([]);
      expect(codes(one({ examples: [sized(at + 1)] }))).toEqual(["invalid-pack"]);
      // Bytes, not characters: two-byte characters reach the bound at half the length.
      const wide = { title: "T", props: { label: "é".repeat(Math.ceil((at - shell + 1) / 2)) } };
      expect(JSON.stringify(wide).length).toBeLessThanOrEqual(at);
      expect(codes(one({ examples: [wide] }))).toEqual(["invalid-pack"]);
    });

    const recipe = (template: RecipeNode): Partial<DescriptorInput> => ({
      dependencies: ["core/box@1"],
      implementation: { kind: "recipe", implementationId: "core.a", version: "1.0.0", template },
    });
    const chain = (depth: number): RecipeNode =>
      depth === 1 ? { use: "core/box@1", props: {} } : { use: "core/box@1", props: { child: { nodes: [chain(depth - 1)] } } };
    const wide = (count: number): RecipeNode => ({
      use: "core/box@1",
      props: { child: { nodes: Array.from({ length: count - 1 }, () => ({ use: "core/box@1", props: {} })) } },
    });

    it("recipe depth", () => {
      expect(codes(one(recipe(chain(GENUI_LIMITS.maxRecipeDepth))))).toEqual([]);
      expect(codes(one(recipe(chain(GENUI_LIMITS.maxRecipeDepth + 1))))).toEqual(["invalid-pack"]);
    });

    it("recipe node count", () => {
      expect(codes(one(recipe(wide(GENUI_LIMITS.maxRecipeNodes))))).toEqual([]);
      expect(codes(one(recipe(wide(GENUI_LIMITS.maxRecipeNodes + 1))))).toEqual(["invalid-pack"]);
    });
  });

  it("requires a recipe to declare every contract it uses and to project its own props", () => {
    const template: RecipeNode = { use: "core/box@1", props: { text: { input: "label" } } };
    const impl = { kind: "recipe" as const, implementationId: "core.a", version: "1.0.0", template };
    expect(codes(one({ implementation: impl }))).toEqual(["invalid-recipe"]);
    expect(codes(one({ implementation: impl, dependencies: ["core/box@1"] }))).toEqual([]);
    expect(
      codes(
        one({
          implementation: { ...impl, template: { use: "core/box@1", props: { text: { input: "nope" } } } },
          dependencies: ["core/box@1"],
        }),
      ),
    ).toEqual(["invalid-recipe"]);
  });

  it("refuses actions on a recipe, since nothing in a template raises them", () => {
    const recipe = {
      dependencies: ["core/box@1"],
      implementation: { kind: "recipe" as const, implementationId: "core.a", version: "1.0.0", template: { use: "core/box@1", props: {} } },
    };
    expect(codes(one(recipe))).toEqual([]);
    expect(codes(one({ ...recipe, actions: [{ name: "go" }] }))).toEqual(["invalid-recipe"]);
  });

  it("reports every problem it finds, with a path", () => {
    const result = validatePack(
      pack("core", [component("core/a@1", { alias: "A" }), component("core/b@1", { alias: "A", dependencies: ["core/b@1"] })]),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((i) => i.code).sort()).toEqual(["cycle", "duplicate-alias"]);
    expect(result.issues.every((i) => i.packId === "core" && i.path)).toBe(true);
  });
});
