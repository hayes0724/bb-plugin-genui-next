import { describe, expect, it } from "vitest";
import { componentPath, DEFAULT_LIBRARIES } from "../paths";
import type { DescriptorInput, PackInput } from "../schema";
import { component, pack } from "../test-fixtures";
import { agentContextOf } from "./context";
import { describeAnswer } from "./describe";
import { poolOf } from "./pool";
import { viewOf, withBuiltins } from "./scenarios.fixture";
import { bytesOf, TOOL_TEXT_MAX } from "./text";

const setOf = (extra: PackInput[], libraries: string[] = [], values: Record<string, unknown> = {}) => {
  const context = agentContextOf(viewOf(withBuiltins(extra), [...DEFAULT_LIBRARIES, ...libraries], values).source, [], { hasView: () => true });
  return { context, pool: poolOf(context) };
};
const core = setOf([]);

const sixteen = (type: (i: number) => DescriptorInput["props"][number]["type"], description: string | undefined, label: string): PackInput =>
  pack("wide", [
    component("wide/form@1", {
      alias: "WideFormV1",
      // p0 is the string the example sets; the other fifteen have the type under test.
      props: Array.from({ length: 16 }, (_, i) => ({
        name: `p${i}`,
        type: i === 0 ? { type: "string" as const, maxLength: 2_000 } : type(i),
        optional: i > 0,
        ...(description === undefined ? {} : { description }),
      })),
      examples: [{ title: "Long", props: { p0: label } }],
    }),
  ]);
const enumOf = (count: number, width: number) => () => ({ type: "enum" as const, values: Array.from({ length: count }, (_, j) => `v${j}`.padEnd(width, "x")) });

describe("exact describe", () => {
  it("describes CoreCardV1 in full", () => {
    expect(describeAnswer(core.context, core.pool, "CoreCardV1")).toEqual({
      refused: false,
      text: [
        `ok ${core.context.rev}`,
        "CoreCardV1 (core/card@1): callable",
        "purpose: A titled card that groups related content.",
        "signature: CoreCardV1(title: string, children?: Component[])",
        "params, in call order:",
        "- title: string, required",
        "- children: Component[], optional, at most 50, takes any component",
        "style: density, radius, surface, border",
        "example:",
        "# A card with text",
        'root = CoreCardV1("Status", [n1])',
        'n1 = CoreTextV1("All good.")',
      ].join("\n"),
    });
  });

  it("finds a contract by ID too, case-sensitive", () => {
    expect(describeAnswer(core.context, core.pool, "core/text@1").text.split("\n")[1]).toBe("CoreTextV1 (core/text@1): callable");
    expect(describeAnswer(core.context, core.pool, "coretextv1")).toEqual({ refused: true, text: "refused: unknown coretextv1\ncoretextv1: unknown. Did you mean CoreTextV1?" });
  });

  it("describes slots' accepted aliases, actions, state, dependencies and style", () => {
    const rich = pack("rich", [
      component("rich/panel@1", {
        alias: "RichPanelV1",
        props: [
          { name: "value", type: { type: "number", integer: true }, optional: false, description: "How\nmany." },
          { name: "body", type: { type: "slot", multiple: false, accepts: ["core/text@1", "rich/gone@1"] }, optional: true },
        ],
        actions: [{ name: "pick", description: "Picked.", payload: [{ name: "id", type: { type: "string", maxLength: 10 }, optional: false }] }],
        stateBindings: ["value"],
        dependencies: ["core/text@1"],
        style: ["density", "accent"],
        examples: [{ title: "One", props: { value: 1 } }],
      }),
    ], { minEngineVersion: "1.2.0" }); // declares actions and binds state
    const { context, pool } = setOf([rich], ["rich"]);
    expect(describeAnswer(context, pool, "RichPanelV1").text.split("\n").slice(4)).toEqual([
      "params, in call order:",
      "- value: integer, required. How many.",
      "- body: Component, optional, takes CoreTextV1, rich/gone@1",
      "actions (not usable in fences yet):",
      "- pick(id: string). Picked.",
      "state-bound props: value (pass a $variable declared as `$name = number` to share its value)",
      "depends on: CoreTextV1",
      "style: density, accent",
      "example:",
      "# One",
      "root = RichPanelV1(1)",
    ]);
  });

  it("describes a stand-in with its note and suggestions, without an example", () => {
    const off = setOf([], [], { [componentPath("core/text@1")]: false });
    const lines = describeAnswer(off.context, off.pool, "CoreTextV1").text.split("\n");
    expect(lines[1]).toBe("CoreTextV1 (core/text@1): unavailable: CoreTextV1 is turned off.");
    expect(lines.some((line) => line.startsWith("example"))).toBe(false);
    // Card's only example puts Text in its slot: none can be written now.
    expect(describeAnswer(off.context, off.pool, "CoreCardV1").text).toContain("\nexample: none can be written with the components on now.");
  });

  it("drops the example first when the whole would pass the bound", () => {
    const { context, pool } = setOf([sixteen(enumOf(3, 20), "d".repeat(200), "€".repeat(1_300))], ["wide"]);
    const text = describeAnswer(context, pool, "WideFormV1").text;
    expect(bytesOf(text)).toBeLessThanOrEqual(TOOL_TEXT_MAX);
    expect(text).toContain("\nexample: not shown (size); use genui_examples.");
    expect(text).toContain(`. ${"d".repeat(200)}`);
    expect(text).not.toContain("param descriptions: not shown");
  });

  it("then drops the param descriptions", () => {
    const { context, pool } = setOf([sixteen(enumOf(8, 20), "d".repeat(200), "a")], ["wide"]);
    const text = describeAnswer(context, pool, "WideFormV1").text;
    expect(bytesOf(text)).toBeLessThanOrEqual(TOOL_TEXT_MAX);
    expect(text).toContain("\nparam descriptions: not shown (size).");
    expect(text).toContain("\nexample: not shown (size); use genui_examples.");
    expect(text).not.toContain("ddd");
    expect(text).toContain("\nstyle: none");
  });

  it("gives up the signature line alone, without a cut line, when the rest then fits", () => {
    // 15 enums whose type text fits once (in the params) but not twice (with the signature).
    const { context, pool } = setOf([sixteen(enumOf(10, 30), undefined, "a")], ["wide"]);
    const text = describeAnswer(context, pool, "WideFormV1").text;
    expect(bytesOf(text)).toBeLessThanOrEqual(TOOL_TEXT_MAX);
    expect(text).toContain("\nsignature: not shown (size); the params give it in call order.");
    expect(text).not.toContain("… not shown (size)");
    expect(text.endsWith("\nstyle: none\nexample: not shown (size); use genui_examples.")).toBe(true);
  });

  it("then gives up the signature line, keeps whole lines while they fit, and says the rest was cut", () => {
    const { context, pool } = setOf([sixteen(enumOf(48, 64), undefined, "a")], ["wide"]); // 48 values keep the descriptor under the 64 KiB pack limit
    const text = describeAnswer(context, pool, "WideFormV1").text;
    expect(bytesOf(text)).toBeLessThanOrEqual(TOOL_TEXT_MAX);
    const lines = text.split("\n");
    expect(lines.slice(0, 3)).toEqual([`ok ${context.rev}`, "WideFormV1 (wide/form@1): callable", "purpose: Show form."]);
    expect(lines[lines.length - 1]).toBe("… not shown (size): the rest of this description.");
    expect(lines.slice(3, 6)).toEqual(["signature: not shown (size); the params give it in call order.", "params, in call order:", "- p0: string, required"]);
    expect(lines.length).toBeGreaterThan(7);
    for (const line of lines.slice(6, -1)) expect(line).toMatch(/^- p\d+: "v0x+" \| .*"v47x+", optional$/);
  });
});
