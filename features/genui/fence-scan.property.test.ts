// @vitest-environment node
//
// A property test for the fence scanner over generated tricky inputs. For
// every input the scanner accepts, lang-core must see exactly the statements
// the scanner counted, and its parse must stay within the scanner's counts
// (bounded by counts, not by time).
// The generator (fence-scan.generator.ts) is seeded, with no dependency; a
// failure names its seed and input.
import { createStreamingParser, split, tokenize, type ElementNode } from "@openuidev/lang-core";
import { describe, expect, it } from "vitest";
import { FENCE_LIMITS, scanFence } from "./fence-scan";
import { program, rng } from "./fence-scan.generator";
import { FENCE_TEST_SCHEMA } from "./fence-test-library";

/** Expanded element count and depth of a parse, memoized by node identity. */
function parseCounts(root: unknown): { elements: number; elementDepth: number } {
  const memo = new Map<object, { elements: number; elementDepth: number }>();
  const visit = (node: unknown): { elements: number; elementDepth: number } => {
    if (node === null || typeof node !== "object") return { elements: 0, elementDepth: 0 };
    const known = memo.get(node);
    if (known !== undefined) return known;
    const isElement = (node as ElementNode).type === "element";
    const children = Array.isArray(node) ? node : isElement ? Object.values((node as ElementNode).props) : Object.values(node);
    let elements = isElement ? 1 : 0;
    let depth = 0;
    for (const child of children) {
      const counts = visit(child);
      elements += counts.elements;
      depth = Math.max(depth, counts.elementDepth);
    }
    const result = { elements, elementDepth: depth + (isElement ? 1 : 0) };
    memo.set(node, result);
    return result;
  };
  return visit(root);
}

const EXCLUDED = /[#/'`$@\r\u2028\u2029]/;
const STRING = /"(?:[^"\\]|\\.)*"/g;
/** Outside strings, `$` only starts a $variable and `/` is only division between spaces. */
const OUTSIDE_ALLOWED = /\$[a-z_][A-Za-z0-9_]*| \/ /g;
const STATEMENT_LINE = /^\$?[a-z_][A-Za-z0-9_]* = \S/;

type Stats = { accepted: number; refused: number; withState: number; withExpression: number };

function check(seed: number, code: string, complete: boolean, stats: Stats) {
  const label = `seed ${seed}: ${JSON.stringify(code)} (complete: ${complete})`;
  const scan = scanFence(code, { complete });
  if (!scan.ok) {
    stats.refused++;
    return;
  }
  stats.accepted++;
  const names = scan.statements.map((s) => s.name);
  if (scan.text === "") {
    expect(names, label).toEqual([]);
    return;
  }
  if (scan.state.length > 0) stats.withState++;
  if (/ [-+*/] |\(-|-\$/.test(scan.text.replace(STRING, '""'))) stats.withExpression++;
  for (const literal of scan.text.match(STRING) ?? []) expect(literal, label).not.toMatch(EXCLUDED);
  expect(scan.text.replace(STRING, '""').replace(OUTSIDE_ALLOWED, " "), label).not.toMatch(EXCLUDED);
  for (const line of scan.text.split("\n")) expect(line, label).toMatch(STATEMENT_LINE);
  expect(
    split(tokenize(scan.text)).map((s) => s.id),
    label,
  ).toEqual(names);
  const parsed = createStreamingParser(FENCE_TEST_SCHEMA).set(scan.text, true);
  expect(parsed.meta.statementCount, label).toBe(names.length);
  for (const name of parsed.meta.unresolved) expect(scan.undefinedNames, label).toContain(name);
  // lang-core declares exactly the scanner's $variables, with the same defaults, and gives null to the undeclared ones.
  expect(Object.keys(parsed.stateDeclarations).sort(), label).toEqual([...scan.state.map((v) => v.name), ...scan.undeclaredState].sort());
  for (const { name, value } of scan.state) expect(Object.is(parsed.stateDeclarations[name], value), `${label} ${name}`).toBe(true);
  for (const name of scan.undeclaredState) expect(parsed.stateDeclarations[name], label).toBeNull();
  const bound = scan.statements.reduce(
    (max, s) => ({ elements: Math.max(max.elements, s.counts.elements), elementDepth: Math.max(max.elementDepth, s.counts.elementDepth) }),
    { elements: 0, elementDepth: 0 },
  );
  const actual = parseCounts(parsed.root);
  expect(actual.elements, label).toBeLessThanOrEqual(bound.elements);
  expect(actual.elementDepth, label).toBeLessThanOrEqual(bound.elementDepth);
  expect(bound.elements, label).toBeLessThanOrEqual(FENCE_LIMITS.elements);
}

describe("the fence scanner over generated inputs", () => {
  it.each([1, 2, 3, 4])("agrees with lang-core and bounds its parse (run %i)", (run) => {
    const stats: Stats = { accepted: 0, refused: 0, withState: 0, withExpression: 0 };
    for (let i = 0; i < 500; i++) {
      const seed = run * 1_000_000 + i;
      const r = rng(seed);
      const code = program(r);
      check(seed, code, true, stats);
      // Every streaming prefix the generator cuts must hold the same properties.
      check(seed, code.slice(0, r.int(code.length + 1)), false, stats);
    }
    // The generator must exercise both outcomes.
    expect(stats.accepted).toBeGreaterThan(100);
    expect(stats.refused).toBeGreaterThan(100);
    // …and accept $variables and expressions often enough to mean something.
    expect(stats.withState, JSON.stringify(stats)).toBeGreaterThan(20);
    expect(stats.withExpression, JSON.stringify(stats)).toBeGreaterThan(20);
  });
});
