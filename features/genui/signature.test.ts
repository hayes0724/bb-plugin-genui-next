import { describe, expect, it } from "vitest";
import { descriptorSchema, type ValueType } from "./schema";
import { compileSignature, typeDepth, validateSlot, validateValue } from "./signature";
import { component } from "./test-fixtures";

const str = (maxLength: number): ValueType => ({ type: "string", maxLength });

describe("compileSignature", () => {
  it("keeps declared positional order and renders a signature line", () => {
    const descriptor = descriptorSchema.parse(
      component("core/card@1", {
        alias: "Card",
        props: [
          { name: "title", type: str(120), optional: false },
          { name: "tone", type: { type: "enum", values: ["info", "warn"] }, optional: true },
          { name: "children", type: { type: "slot", multiple: true, maxItems: 8 }, optional: true },
        ],
        examples: [{ title: "x", props: { title: "t" } }],
      }),
    );
    const signature = compileSignature(descriptor);
    expect(signature.params.map((p) => [p.position, p.name, p.optional])).toEqual([
      [0, "title", false],
      [1, "tone", true],
      [2, "children", true],
    ]);
    expect(signature.text).toBe('Card(title: string, tone?: "info" | "warn", children?: Component[])');
  });
});

describe("validateValue", () => {
  it("accepts a string at its bound and refuses one past it", () => {
    expect(validateValue(str(3), "abc", "p")).toEqual([]);
    expect(validateValue(str(3), "abcd", "p")).toEqual(["p: longer than 3 characters"]);
    expect(validateValue(str(3), 3, "p")).toEqual(["p: expected a string"]);
  });

  it("checks number bounds, integers and finiteness", () => {
    const t: ValueType = { type: "number", min: 0, max: 10, integer: true };
    expect(validateValue(t, 10, "n")).toEqual([]);
    expect(validateValue(t, 11, "n")).toHaveLength(1);
    expect(validateValue(t, -1, "n")).toHaveLength(1);
    expect(validateValue(t, 1.5, "n")).toHaveLength(1);
    expect(validateValue({ type: "number" }, Number.NaN, "n")).toHaveLength(1);
  });

  it("checks enums, arrays and strict objects", () => {
    expect(validateValue({ type: "enum", values: ["a"] }, "b", "e")).toHaveLength(1);
    const list: ValueType = { type: "array", items: str(2), maxItems: 2 };
    expect(validateValue(list, ["a", "b"], "l")).toEqual([]);
    expect(validateValue(list, ["a", "b", "c"], "l")).toHaveLength(1);
    expect(validateValue(list, ["abc"], "l")).toEqual(["l[0]: longer than 2 characters"]);
    const obj: ValueType = {
      type: "object",
      fields: [
        { name: "a", type: str(5), optional: false },
        { name: "b", type: { type: "boolean" }, optional: true },
      ],
    };
    expect(validateValue(obj, { a: "x" }, "o")).toEqual([]);
    expect(validateValue(obj, { b: true }, "o")).toEqual(["o.a: required"]);
    expect(validateValue(obj, { a: "x", c: 1 }, "o")).toEqual(["o.c: unknown field"]);
    expect(validateValue(obj, [], "o")).toEqual(["o: expected an object"]);
  });
});

describe("typeDepth", () => {
  it("counts scalars as one and each array or object level as one more", () => {
    expect(typeDepth(str(1))).toBe(1);
    expect(typeDepth({ type: "array", items: str(1), maxItems: 1 })).toBe(2);
    expect(
      typeDepth({
        type: "object",
        fields: [{ name: "a", type: { type: "array", items: str(1), maxItems: 1 }, optional: false }],
      }),
    ).toBe(3);
  });
});

describe("validateValue read modes", () => {
  const obj: ValueType = { type: "object", fields: [{ name: "a", type: str(5), optional: false }] };
  it("refuses unknown fields when strict and ignores them when read by name", () => {
    expect(validateValue(obj, { a: "x", b: 1 }, "o")).toEqual(["o.b: unknown field"]);
    expect(validateValue(obj, { a: "x", b: 1 }, "o", "named")).toEqual([]);
    expect(validateValue(obj, { b: 1 }, "o", "named")).toEqual(["o.a: required"]);
  });
});

describe("validateSlot", () => {
  const node = { use: "core/text@1", props: {} };
  it("takes one node for a single slot and a bounded list for a list slot", () => {
    expect(validateSlot({ type: "slot", multiple: false }, node, "c").messages).toEqual([]);
    expect(validateSlot({ type: "slot", multiple: false }, [node], "c").messages).toEqual(["c: expected one component"]);
    expect(validateSlot({ type: "slot", multiple: true, maxItems: 1 }, node, "c").messages).toEqual(["c: expected a list of components"]);
    expect(validateSlot({ type: "slot", multiple: true, maxItems: 1 }, [node, node], "c").messages).toEqual(["c: more than 1 children"]);
  });

  it("checks node shape and the contracts a slot takes, and hands valid children back", () => {
    const slot = { type: "slot" as const, multiple: true, maxItems: 3, accepts: ["core/text@1"] };
    const result = validateSlot(slot, [node, { use: "core/card@1", props: {} }, { use: "x" }], "c");
    expect(result.messages).toEqual(["c[1]: does not take core/card@1", "c[2]: expected { use, props }"]);
    expect(result.children).toEqual([{ node, path: "c[0]" }]);
  });
});
