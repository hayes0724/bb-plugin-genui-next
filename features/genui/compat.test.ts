import { describe, expect, it } from "vitest";
import { checkCompatibility } from "./compat";
import { descriptorSchema, type DescriptorInput } from "./schema";
import { component } from "./test-fixtures";

const base = (overrides: Partial<DescriptorInput> = {}) =>
  descriptorSchema.parse(
    component("core/metric@1", {
      alias: "Metric",
      props: [
        { name: "label", type: { type: "string", maxLength: 80 }, optional: false },
        { name: "value", type: { type: "number" }, optional: false },
        { name: "tone", type: { type: "enum", values: ["ok", "bad"] }, optional: true },
      ],
      actions: [{ name: "select", payload: [] }],
      stateBindings: ["value"],
      style: [{ token: "accent", kind: "color" }],
      examples: [{ title: "x", props: { label: "a", value: 1 } }],
      ...overrides,
    }),
  );

const prev = base();
const codes = (overrides: Partial<DescriptorInput>) =>
  checkCompatibility(prev, base(overrides)).map((issue) => issue.code);

describe("checkCompatibility", () => {
  it("accepts an identical descriptor", () => {
    expect(checkCompatibility(prev, base())).toEqual([]);
  });

  it("accepts a trailing optional prop and keeps the alias", () => {
    expect(
      codes({
        props: [...prev.props, { name: "unit", type: { type: "string", maxLength: 8 }, optional: true }],
      }),
    ).toEqual([]);
  });

  it("refuses a trailing required prop", () => {
    expect(
      codes({
        props: [...prev.props, { name: "unit", type: { type: "string", maxLength: 8 }, optional: false }],
      }),
    ).toEqual(["incompatible-change"]);
  });

  it("refuses reordering, renaming, retyping and removing props", () => {
    const [label, value, tone] = prev.props;
    expect(codes({ props: [value!, label!, tone!] })).toContain("incompatible-change");
    expect(codes({ props: [{ ...label!, name: "title" }, value!, tone!] })).toContain("incompatible-change");
    expect(
      codes({ props: [label!, { ...value!, type: { type: "string", maxLength: 9 } }, tone!] }),
    ).toContain("incompatible-change");
    expect(codes({ props: [label!, value!] })).toContain("incompatible-change");
  });

  it("accepts widening and refuses narrowing", () => {
    const [label, value, tone] = prev.props;
    expect(codes({ props: [label!, value!, { ...tone!, type: { type: "enum", values: ["ok", "bad", "meh"] } }] })).toEqual([]);
    expect(codes({ props: [label!, value!, { ...tone!, type: { type: "enum", values: ["ok"] } }] })).toEqual([
      "incompatible-change",
    ]);
    expect(codes({ props: [{ ...label!, optional: true }, value!, tone!] })).toEqual([]);
    expect(codes({ props: [label!, value!, { ...tone!, optional: false }] })).toEqual(["incompatible-change"]);
  });

  it("refuses an alias change", () => {
    expect(codes({ alias: "MetricV1" })).toEqual(["alias-changed"]);
  });

  it("refuses dropping an action, a state binding or a style token, but accepts additions", () => {
    expect(codes({ actions: [] })).toEqual(["incompatible-change"]);
    expect(codes({ stateBindings: [] })).toEqual(["incompatible-change"]);
    expect(codes({ style: [] })).toEqual(["incompatible-change"]);
    expect(codes({ style: [{ token: "accent", kind: "length" }] })).toEqual(["incompatible-change"]);
    expect(
      codes({
        actions: [...prev.actions, { name: "clear", payload: [] }],
        stateBindings: ["value", "label"],
        style: [...prev.style, { token: "gap", kind: "length" }],
      }),
    ).toEqual([]);
  });

  it("checks action payloads like object types", () => {
    const withPayload = base({
      actions: [{ name: "select", payload: [{ name: "id", type: { type: "string", maxLength: 9 }, optional: false }] }],
    });
    const optionalAdded = base({
      actions: [
        {
          name: "select",
          payload: [
            { name: "id", type: { type: "string", maxLength: 9 }, optional: false },
            { name: "at", type: { type: "number" }, optional: true },
          ],
        },
      ],
    });
    expect(checkCompatibility(withPayload, optionalAdded)).toEqual([]);
    expect(checkCompatibility(optionalAdded, withPayload).map((i) => i.code)).toEqual(["incompatible-change"]);
  });

  it("ignores implementation, purpose, tags, examples and dependencies", () => {
    expect(
      codes({
        purpose: "Something else.",
        tags: ["new"],
        implementation: { kind: "native", implementationId: "x.y", rendererKey: "x.y", version: "9.0.0" },
        examples: [{ title: "other", props: { label: "b", value: 2 } }],
        dependencies: ["core/text@1"],
      }),
    ).toEqual([]);
  });
});
