import { describe, expect, it } from "vitest";
import { prepass } from "../fence/prepass";
import { componentPath, DEFAULT_LIBRARIES } from "../paths";
import { GENUI_LIMITS, type Descriptor, type Example, type PackInput } from "../schema";
import { component, pack } from "../test-fixtures";
import { agentContextOf } from "./context";
import { callableLookup, examplesAnswer, smallestExample, writeExample } from "./examples";
import { poolOf, type PoolEntry } from "./pool";
import { parityScenarios, viewOf, withBuiltins } from "./scenarios.fixture";
import { bytesOf, TOOL_TEXT_MAX } from "./text";

const contextWith = (extra: PackInput[], libraries: string[]) => {
  const context = agentContextOf(viewOf(withBuiltins(extra), [...DEFAULT_LIBRARIES, ...libraries]).source, [], { hasView: () => true });
  return { context, pool: poolOf(context) };
};
const core = contextWith([], []);
const entry = (pool: readonly PoolEntry[], alias: string) => pool.find((e) => e.alias === alias)!;
const write = (pool: readonly PoolEntry[], alias: string, props: Example["props"]) =>
  writeExample(entry(pool, alias).descriptor, { title: "t", props }, callableLookup(pool));

const MIXED = pack("mix", [
  component("mix/row@1", {
    alias: "MixRowV1",
    props: [
      { name: "label", type: { type: "string", maxLength: 100 }, optional: true },
      { name: "count", type: { type: "number" }, optional: true },
      { name: "shape", type: { type: "object", fields: [{ name: "w", type: { type: "number" }, optional: false }] }, optional: true },
      { name: "flags", type: { type: "array", items: { type: "boolean" }, maxItems: 4 }, optional: true },
      { name: "child", type: { type: "slot", multiple: false }, optional: true },
    ],
    dependencies: ["core/text@1"],
    examples: [
      { title: "Count only", props: { count: 2 } },
      { title: "Everything\nat once", props: { label: 'say "hi"\n', count: -1.5e-7, shape: { w: 3 }, flags: [true, false], child: { use: "core/text@1", props: { value: "x" } } } },
    ],
  }),
]);

describe("the example writer", () => {
  it("writes one statement per node, positional, children named in document order", () => {
    expect(writeExample(entry(core.pool, "CoreCardV1").descriptor, entry(core.pool, "CoreCardV1").descriptor.examples[0]!, callableLookup(core.pool))).toEqual({
      ok: true,
      source: 'root = CoreCardV1("Status", [n1])\nn1 = CoreTextV1("All good.")',
      nodes: 2,
    });
    const nested = write(core.pool, "CoreStackV1", {
      children: [{ use: "core/card@1", props: { title: "a", children: [{ use: "core/text@1", props: { value: "in" } }] } }, { use: "core/text@1", props: { value: "out" } }],
      direction: "horizontal",
    });
    expect(nested).toEqual({
      ok: true,
      source: ['root = CoreStackV1([n1, n3], "horizontal")', 'n1 = CoreCardV1("a", [n2])', 'n2 = CoreTextV1("in")', 'n3 = CoreTextV1("out")'].join("\n"),
      nodes: 4,
    });
  });

  it("writes null for an omitted optional before a given one, and drops trailing ones", () => {
    const { pool } = contextWith([MIXED], ["mix"]);
    expect(write(pool, "MixRowV1", { count: 2 })).toMatchObject({ source: "root = MixRowV1(null, 2)" });
    expect(write(pool, "MixRowV1", { flags: [true] })).toMatchObject({ source: "root = MixRowV1(null, null, null, [true])" });
    expect(write(pool, "MixRowV1", {})).toMatchObject({ source: "root = MixRowV1()" });
  });

  it("writes strings, numbers, objects and arrays as literals the scanner reads back", () => {
    const { pool } = contextWith([MIXED], ["mix"]);
    const written = writeExample(entry(pool, "MixRowV1").descriptor, entry(pool, "MixRowV1").descriptor.examples[1]!, callableLookup(pool));
    expect(written).toMatchObject({ ok: true, source: 'root = MixRowV1("say \\"hi\\"\\n", -1.5e-7, {"w": 3}, [true, false], n1)\nn1 = CoreTextV1("x")' });
  });

  it("refuses a node whose contract is not callable, or a slot value that is not a node", () => {
    expect(write(core.pool, "CoreCardV1", { title: "a", children: [{ use: "acme/gauge@1", props: {} }] })).toEqual({ ok: false, reason: "it uses acme/gauge@1, which is not callable" });
    expect(write(core.pool, "CoreCardV1", { title: "a", children: ["x"] })).toEqual({ ok: false, reason: "a slot value that is not a component" });
  });

  it("picks the shortest example for describe", () => {
    const { pool } = contextWith([MIXED], ["mix"]);
    expect(smallestExample(entry(pool, "MixRowV1"), callableLookup(pool))).toBe("# Count only\nroot = MixRowV1(null, 2)");
  });

  it("writes every example of every callable contract so the fence renders it, within the node bound", () => {
    // An example may put a contract that is now off into a slot that takes
    // any component (Card's text with Text off): that one alone is unwritable.
    let examples = 0;
    const unwritable: string[] = [];
    for (const scenario of parityScenarios()) {
      const context = agentContextOf(scenario.source, [], { hasView: (key) => scenario.views.has(key) });
      const pool = poolOf(context);
      const lookup = callableLookup(pool);
      for (const callable of pool.filter((e) => e.kind === "callable")) {
        for (const example of callable.descriptor.examples) {
          const written = writeExample(callable.descriptor, example, lookup);
          if (!written.ok) {
            expect(written.reason).toMatch(/^it uses \S+, which is not callable$/);
            unwritable.push(`${scenario.name}: ${callable.alias}`);
            continue;
          }
          expect(written.nodes).toBeLessThanOrEqual(GENUI_LIMITS.maxExampleNodes);
          const decision = prepass(written.source, "closed", context.vocabulary);
          expect(decision.kind, `${scenario.name}: ${callable.alias} ${example.title}: ${JSON.stringify(decision)}`).toBe("render");
          examples++;
        }
      }
    }
    expect(examples).toBeGreaterThan(100);
    // Table's footer example uses Text too.
    expect(unwritable).toEqual(["core, Text off: CoreCardV1", "core, Text off: CoreStackV1", "core, Text off: CoreTableV1"]);
  });
});

describe("genui_examples", () => {
  it("answers each callable id's examples as fence source, titled", () => {
    const result = examplesAnswer(core.context, core.pool, ["CoreCardV1", "core/text@1"], 2);
    expect(result).toEqual({
      refused: false,
      text: [
        `ok ${core.context.rev}`,
        "",
        "CoreCardV1 (core/card@1): 1 of 1 example",
        "# A card with text",
        'root = CoreCardV1("Status", [n1])',
        'n1 = CoreTextV1("All good.")',
        "",
        "CoreTextV1 (core/text@1): 1 of 1 example",
        "# Plain text",
        'root = CoreTextV1("Hello.")',
      ].join("\n"),
    });
  });

  it("gives a stand-in's reason and an unknown name's suggestions instead of examples", () => {
    const { context, pool } = contextWith([MIXED], ["mix"]);
    const off = agentContextOf(viewOf(withBuiltins(), DEFAULT_LIBRARIES, { [componentPath("core/text@1")]: false }).source, []);
    expect(off.vocabulary.unavailable.has("CoreTextV1")).toBe(true);
    const text = examplesAnswer(off, poolOf(off), ["CoreTextV1", "CoreTxtV1", "CoreCardV1"], 1).text;
    expect(text).toContain("CoreTextV1 (core/text@1): unavailable: CoreTextV1 is turned off.");
    expect(text).toContain("CoreTxtV1: unknown.");
    expect(text).toContain("CoreCardV1 (core/card@1): 1 of 1 example");
    expect(examplesAnswer(context, pool, ["MixRowV1"], 1).text).toContain("MixRowV1 (mix/row@1): 1 of 2 examples\n# Count only\nroot = MixRowV1(null, 2)");
  });

  it("tells a component turned off on its own from one whose library is off: only the second names the library and its command", () => {
    const own = agentContextOf(viewOf(withBuiltins(), DEFAULT_LIBRARIES, { [componentPath("interactive/button@1")]: false }).source, []);
    const library = agentContextOf(viewOf(withBuiltins(), DEFAULT_LIBRARIES.filter((id) => id !== "interactive")).source, []);
    const row = (context: typeof own) => examplesAnswer(context, poolOf(context), ["InteractiveButtonV1"], 1).text.split("\n").find((line) => line.startsWith("InteractiveButtonV1"))?.replace(/ Did you mean .*$/, "");
    expect(row(own)).toBe("InteractiveButtonV1 (interactive/button@1): unavailable: InteractiveButtonV1 is turned off.");
    expect(row(library)).toBe(
      "InteractiveButtonV1 (interactive/button@1): unavailable: InteractiveButtonV1 is unavailable because the interactive library is turned off. To turn on the library, use `bb genui-next genui library enable interactive`.",
    );
  });

  it("refuses when every name is unknown, with suggestions", () => {
    expect(examplesAnswer(core.context, core.pool, ["CoreTxtV1", "Nope"], 2)).toEqual({
      refused: true,
      text: "refused: unknown CoreTxtV1\nCoreTxtV1: unknown. Did you mean CoreTextV1?\nNope: unknown.",
    });
  });

  it("stays within the bound, showing whole examples only, and lists the rest", () => {
    const big = (n: number): Descriptor["examples"] =>
      [1, 2, 3, 4].map((i) => ({ title: `Big ${i}`, props: { label: `${"é".repeat(1_900)}${n}${i}` } }));
    const packs = [pack("big", [1, 2, 3, 4, 5].map((n) => component(`big/c${n}@1`, { alias: `BigC${n}V1`, props: [{ name: "label", type: { type: "string", maxLength: 10_000 }, optional: false }], examples: big(n) })))];
    const { context, pool } = contextWith(packs, ["big"]);
    const result = examplesAnswer(context, pool, ["BigC1V1", "BigC2V1", "BigC3V1", "BigC4V1", "BigC5V1"], 4);
    expect(bytesOf(result.text)).toBeLessThanOrEqual(TOOL_TEXT_MAX);
    const shownSources = result.text.split("\n").filter((line) => line.startsWith("root = "));
    expect(shownSources.length).toBeGreaterThan(0);
    for (const line of shownSources) expect(line).toMatch(/^root = BigC\dV1\("é{1900}\d\d"\)$/);
    expect(result.text).toMatch(/\nnot shown \(size\): .*BigC5V1/);
  });
});
