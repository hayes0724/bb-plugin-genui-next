import { describe, expect, it } from "vitest";
import { descriptorSchema, type PropType, type ValueType } from "./schema";
import { compileSignature, isAssignable, sameShape, typeDepth, validateValue } from "./signature";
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

describe("isAssignable", () => {
  const cases: [string, PropType, PropType, boolean][] = [
    ["same string", str(5), str(5), true],
    ["wider string", str(5), str(9), true],
    ["narrower string", str(9), str(5), false],
    ["string to number", str(5), { type: "number" }, false],
    ["enum subset", { type: "enum", values: ["a"] }, { type: "enum", values: ["a", "b"] }, true],
    ["enum superset", { type: "enum", values: ["a", "b"] }, { type: "enum", values: ["a"] }, false],
    ["enum into string", { type: "enum", values: ["ab"] }, str(2), true],
    ["enum into short string", { type: "enum", values: ["abc"] }, str(2), false],
    ["bounded into unbounded", { type: "number", min: 0, max: 1 }, { type: "number" }, true],
    ["unbounded into bounded", { type: "number" }, { type: "number", min: 0 }, false],
    ["integer into number", { type: "number", integer: true }, { type: "number" }, true],
    ["number into integer", { type: "number" }, { type: "number", integer: true }, false],
    [
      "object gains optional field",
      { type: "object", fields: [{ name: "a", type: str(1), optional: false }] },
      {
        type: "object",
        fields: [
          { name: "a", type: str(1), optional: false },
          { name: "b", type: str(1), optional: true },
        ],
      },
      true,
    ],
    [
      "object gains required field",
      { type: "object", fields: [{ name: "a", type: str(1), optional: false }] },
      {
        type: "object",
        fields: [
          { name: "a", type: str(1), optional: false },
          { name: "b", type: str(1), optional: false },
        ],
      },
      false,
    ],
    [
      "object loses field",
      {
        type: "object",
        fields: [
          { name: "a", type: str(1), optional: false },
          { name: "b", type: str(1), optional: true },
        ],
      },
      { type: "object", fields: [{ name: "a", type: str(1), optional: false }] },
      false,
    ],
    ["single slot into list", { type: "slot", multiple: false }, { type: "slot", multiple: true, maxItems: 3 }, true],
    ["list into single slot", { type: "slot", multiple: true, maxItems: 3 }, { type: "slot", multiple: false }, false],
    [
      "restricted slot into open",
      { type: "slot", multiple: false, accepts: ["core/text@1"] },
      { type: "slot", multiple: false },
      true,
    ],
    [
      "open slot into restricted",
      { type: "slot", multiple: false },
      { type: "slot", multiple: false, accepts: ["core/text@1"] },
      false,
    ],
    ["value into slot", str(1), { type: "slot", multiple: false }, false],
  ];
  it.each(cases)("%s", (_label, from, to, expected) => {
    expect(isAssignable(from, to)).toBe(expected);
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

describe("sameShape", () => {
  const obj = (tag: ValueType, extra = false): PropType => ({
    type: "object",
    fields: [
      { name: "tag", type: tag, optional: false },
      ...(extra ? [{ name: "more", type: str(1), optional: true }] : []),
    ],
  });
  const cases: [string, PropType, PropType, boolean][] = [
    ["wider string", str(5), str(9), true],
    ["more enum values", { type: "enum", values: ["a"] }, { type: "enum", values: ["a", "b"] }, true],
    ["integer to number", { type: "number", integer: true }, { type: "number" }, true],
    ["enum to string", { type: "enum", values: ["a"] }, str(9), false],
    ["string to enum", str(9), { type: "enum", values: ["a"] }, false],
    ["single slot to list", { type: "slot", multiple: false }, { type: "slot", multiple: true, maxItems: 3 }, false],
    ["longer list slot", { type: "slot", multiple: true, maxItems: 2 }, { type: "slot", multiple: true, maxItems: 3 }, true],
    ["array of enum to array of string", { type: "array", items: { type: "enum", values: ["a"] }, maxItems: 2 }, { type: "array", items: str(5), maxItems: 2 }, false],
    ["object gains optional field", obj(str(1)), obj(str(1), true), true],
    ["object field changes kind", obj({ type: "enum", values: ["a"] }), obj(str(5)), false],
    ["value to slot", str(1), { type: "slot", multiple: false }, false],
  ];
  it.each(cases)("%s", (_label, a, b, expected) => {
    expect(sameShape(a, b)).toBe(expected);
  });
});
