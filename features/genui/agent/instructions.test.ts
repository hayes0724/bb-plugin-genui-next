// @vitest-environment node
import { describe, expect, it } from "vitest";
import { DEFAULT_LIBRARIES } from "../paths";
import { checkAnswer } from "./check";
import { agentContextOf } from "./context";
import {
  CHECK_INSTRUCTIONS,
  contributedSection,
  EXAMPLES_INSTRUCTIONS,
  librariesOf,
  librariesSection,
  PRIMER,
  PRIMER_EXAMPLE,
  SECTION_MAX,
  standingCost,
  type LibraryLine,
} from "./instructions";
import { poolOf } from "./pool";
import { hundred, viewOf, withBuiltins } from "./scenarios.fixture";
import { NO_REPORTS } from "../reports/host.fixture";
import { genuiAgentTools } from "./tools";

const coreContext = () => agentContextOf(viewOf(withBuiltins(), DEFAULT_LIBRARIES).source, []);
const libs = (count: number, nameLength = 96): LibraryLine[] =>
  Array.from({ length: count }, (_, i) => ({ id: `lib${i}`, name: `Library ${i} `.padEnd(nameLength, "x"), callable: 1 + (i % 7) }));

describe("the four instruction sections", () => {
  it("keeps the primer, the check and the examples instructions within 4,096 characters", () => {
    for (const text of [PRIMER, CHECK_INSTRUCTIONS, EXAMPLES_INSTRUCTIONS]) expect(text.length).toBeLessThanOrEqual(SECTION_MAX);
  });

  it("spells the fence, the root rule and when to look up and check in the primer", () => {
    expect(PRIMER).toContain("```openui-lang");
    expect(PRIMER).toContain(PRIMER_EXAMPLE);
    for (const word of ["root", "genui_catalog", "genui_examples", "genui_check", "rev"]) expect(PRIMER).toContain(word);
  });

  it("writes a primer example that checks clean against the core", () => {
    const context = coreContext();
    expect(checkAnswer(context, poolOf(context), PRIMER_EXAMPLE, context.rev).text.split("\n")[0]).toBe(`ok ${context.rev}`);
  });

  it("lists the libraries on now with their callable counts, and no signature or rev", () => {
    const context = coreContext();
    const text = contributedSection(context, poolOf(context));
    expect(text).toContain('- "Core" (core): 4 callable');
    expect(text).not.toContain(context.rev);
    expect(text).not.toContain("(title");
    expect(text).not.toContain("Fences cannot render");
  });

  it("says when fences cannot render", () => {
    const context = agentContextOf(viewOf(withBuiltins(), DEFAULT_LIBRARIES).source, [{ code: "engine-off", message: "off" }]);
    expect(contributedSection(context, poolOf(context))).toContain("Fences cannot render right now (engine-off).");
  });

  it("stays within 4,096 characters at 80 active", () => {
    const scenario = hundred();
    const context = agentContextOf(scenario.source, [], { hasView: (key) => scenario.views.has(key) });
    const pool = poolOf(context);
    expect(pool.filter((e) => e.kind === "callable").length).toBeGreaterThanOrEqual(80);
    expect(contributedSection(context, pool).length).toBeLessThanOrEqual(SECTION_MAX);
    expect(librariesOf(context, pool).length).toBeGreaterThan(1);
  });
});

describe("the library list's runtime cap", () => {
  it("keeps whole lines within 4,096 characters at 300 libraries, and counts the rest", () => {
    const text = librariesSection(libs(300), []);
    expect(text.length).toBeLessThanOrEqual(SECTION_MAX);
    const shown = text.split("\n").filter((line) => line.startsWith("- "));
    for (const line of shown) expect(line).toMatch(/^- "Library \d+ x+" \(lib\d+\): \d callable$/);
    expect(text.split("\n").at(-1)).toBe(`and ${300 - shown.length} more libraries; use genui_catalog to list them.`);
  });

  it("stops at the first line that does not fit, whole, and counts it and every later one, in catalog order", () => {
    const tiny = [{ id: "tiny-a", name: "A", callable: 1 }, { id: "tiny-b", name: "B", callable: 1 }];
    const text = librariesSection([...libs(40, 96), ...tiny], []);
    expect(text.length).toBeLessThanOrEqual(SECTION_MAX);
    const shown = text.split("\n").filter((line) => line.startsWith("- "));
    expect(shown.length).toBeLessThan(40);
    expect(text).not.toContain("tiny-");
    expect(text.split("\n").at(-1)).toBe(`and ${42 - shown.length} more libraries; use genui_catalog to list them.`);
  });

  it("reserves the tail for the widest count: no name length or library count passes the bound, and some land on it", () => {
    let exact = 0;
    for (let nameLength = 20; nameLength <= 120; nameLength++) {
      for (const count of [9, 10, 11, 40, 99, 100, 101, 300]) {
        const text = librariesSection(libs(count, nameLength), []);
        expect(text.length, `${count} libraries, names of ${nameLength}`).toBeLessThanOrEqual(SECTION_MAX);
        if (text.length >= SECTION_MAX - 1) exact++;
      }
    }
    expect(exact).toBeGreaterThan(0);
  });

  it("adds no tail when every library fits", () => {
    expect(librariesSection(libs(3, 20), []).split("\n").at(-1)).toMatch(/^- /);
  });

  it("says when nothing is callable", () => {
    expect(librariesSection([], [])).toContain("No component is callable now");
  });

  it("puts a library name on one line, quoted", () => {
    expect(librariesSection([{ id: "x", name: 'Two\nlines "q"', callable: 1 }], [])).toContain('- "Two lines \\"q\\"" (x): 1 callable');
  });
});

describe("the standing cost", () => {
  const tools = genuiAgentTools({ read: () => { throw new Error("unused"); }, issues: () => [], eligible: () => true, reports: NO_REPORTS });
  it.each([
    ["3 active", () => coreContext()],
    ["80 active", () => {
      const scenario = hundred();
      return agentContextOf(scenario.source, [], { hasView: (key) => scenario.views.has(key) });
    }],
  ])("is under 5,000 tokens estimated, and under 6,432 pessimistically, at %s", (_, contextOf) => {
    const context = contextOf();
    const cost = standingCost(tools, contributedSection(context, poolOf(context)));
    expect(cost.tokens).toBeLessThan(5_000);
    expect(cost.pessimistic).toBeLessThan(6_432);
    expect(cost.tokens).toBe(Math.ceil(cost.chars / 4));
    expect(cost.pessimistic).toBe(Math.ceil(cost.chars / 3));
  });

  it("gives genui_prepare a share under 300 tokens, with no instructions of its own", () => {
    const { prepare, ...others } = tools;
    const share = standingCost(tools, "").chars - standingCost(others, "").chars;
    expect(Math.ceil(share / 4)).toBeLessThan(300);
    expect("instructions" in prepare).toBe(false);
  });

  it("counts the primer, the library list and every tool's description, instructions and schema", () => {
    const cost = standingCost(tools, "L".repeat(1_000));
    const without = standingCost(tools, "");
    expect(cost.chars - without.chars).toBe(1_000);
    expect(without.chars).toBeGreaterThan(PRIMER.length + CHECK_INSTRUCTIONS.length + EXAMPLES_INSTRUCTIONS.length + tools.check.description.length);
  });
});
