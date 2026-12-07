// @vitest-environment node
//
// The checker's claim, "a clean check means the fence renders", rests on the
// server's vocabulary deciding exactly as the app's library does. So this
// compares the two pre-passes on generated sources, not the check with itself.
//
// For each answer, 2,000 seeded inputs:
// - valid programs (at least half): every example the writer can write, with
//   its literals varied, and a third of them broken by one or two seeded
//   mutations (swapped, dropped or added arguments, extra nesting, a literal
//   of the wrong type, an alias swapped for a stand-in or an unknown name,
//   the root renamed or removed);
// - adversarial programs from the fence scanner's own generator.
// For each input: the two pre-passes agree in kind, diagnostics, text and
// root; a clean check implies the pre-pass renders; the check reports a slot
// restriction exactly when the fence refuses for one; and a check that
// refuses what the pre-pass renders does so only for stand-in calls. A
// restricted-slot answer has children swapped for other callable aliases,
// and slot lists regrouped (a single slot's child put in a list, a list
// padded past its maxItems), and must reach floors of slot refusals and of
// count refusals among them.
// Floors keep the generators from drifting into vacuity.
import { describe, expect, it } from "vitest";
import { libraryKeyOf } from "../active-answer";
import { program, rng, type Rng } from "../fence-scan.generator";
import { buildFenceLibrary } from "../fence/library";
import { prepass, type Prepass } from "../fence/prepass";
import { appViews } from "./app-views.fixture";
import { check } from "./check";
import { agentContextOf } from "./context";
import { callableLookup, writeExample } from "./examples";
import { poolOf } from "./pool";
import { parityScenarios, type Scenario } from "./scenarios.fixture";

const INPUTS = 2_000;
const VALID = 1_200;
const ANSWERS = ["core", "a renderer missing", "a recipe", "a restricted slot", "100 contracts"];
/** Slot refusals the restricted-slot answer must reach, so its verdicts are compared. */
const SLOT_FLOOR = 50;
/** Of those, count refusals (a list in a single slot, more than maxItems). */
const COUNT_FLOOR = 30;
const COUNT_MESSAGE = /\.\S+ (is a list\. Pass one|has \d+ components\. Use at most) /;

/** Splits `text` at its top-level commas, outside strings and brackets. */
function splitTop(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
    } else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = text.slice(start).trim();
  if (last !== "" || parts.length > 0) parts.push(last);
  return parts;
}

interface Line {
  name: string;
  alias: string;
  args: string[];
}

const STATEMENT = /^([a-z][A-Za-z0-9]*) = ([A-Z][A-Za-z0-9]*)\((.*)\)$/;
const parse = (source: string): Line[] =>
  source.split("\n").map((row) => {
    const [, name, alias, inner] = STATEMENT.exec(row)!;
    return { name: name!, alias: alias!, args: splitTop(inner!) };
  });
const unparse = (lines: Line[]) => lines.map((l) => `${l.name} = ${l.alias}(${l.args.join(", ")})`).join("\n");

const WORDS = ["Status", "ok", "é", "日本", "a b", 'say "hi"', "line\nbreak", "#tag", "// not a comment", "x".repeat(40), "", "`tick`", "$1"];

/** The same program with each string literal's text replaced: still valid for strings up to 40 characters. */
function varyLiterals(r: Rng, source: string): string {
  return source.replace(/"(?:[^"\\]|\\.)*"/g, () => JSON.stringify(r.pick(WORDS)));
}

const LITERALS = ["null", '"x"', "1", "true", "[]", "{}", "-2.5"];

/** One seeded mutation; most break the program. */
/**
 * A child statement's alias swapped for another callable one: often a child
 * its slot does not take. `swaps` leaves out aliases with a required number
 * or array prop (the interactive Slider and Metric, Core's Table): the
 * child's arguments never supply one, so the call would fail validation
 * before its slot is judged. Swapping in the child's own alias is no swap.
 */
function swapChild(r: Rng, lines: Line[], swaps: readonly string[]): Line[] {
  const children = lines.filter((l) => l.name !== "root");
  if (children.length === 0) return lines;
  const child = r.pick(children);
  const others = swaps.filter((alias) => alias !== child.alias);
  if (others.length === 0) return lines;
  return lines.map((l) => (l === child ? { ...l, alias: r.pick(others) } : l));
}

/** A slot by its argument position: single or a list of at most `maxItems`. */
interface SlotArg {
  index: number;
  multiple: boolean;
  maxItems?: number;
}

/**
 * A slot argument of a slot parent regrouped: a single slot's child put in a
 * list, or a list padded with copies of its items past its maxItems.
 */
function regroup(r: Rng, lines: Line[], slotArgs: ReadonlyMap<string, readonly SlotArg[]>): Line[] {
  const parents = lines.filter((l) => (slotArgs.get(l.alias) ?? []).some((a) => a.index < l.args.length));
  if (parents.length === 0) return lines;
  const parent = r.pick(parents);
  const slot = r.pick(slotArgs.get(parent.alias)!.filter((a) => a.index < parent.args.length));
  const arg = parent.args[slot.index]!;
  let next = arg;
  if (!slot.multiple) next = `[${arg}]`;
  else if (slot.maxItems !== undefined && arg.startsWith("[")) {
    const items = splitTop(arg.slice(1, -1)).filter((item) => item !== "");
    const fill = items.length > 0 ? items : ['CoreTextV1("pad")'];
    while (items.length <= slot.maxItems + r.int(2)) items.push(r.pick(fill));
    next = `[${items.join(", ")}]`;
  }
  return lines.map((l) => (l === parent ? { ...l, args: l.args.map((a, i) => (i === slot.index ? next : a)) } : l));
}

function mutate(r: Rng, lines: Line[], standIns: readonly string[]): Line[] {
  const out = lines.map((l) => ({ ...l, args: [...l.args] }));
  if (out.length === 0) return out;
  const line = r.pick(out);
  switch (r.int(8)) {
    case 0: {
      // swapped arguments
      if (line.args.length < 2) break;
      const a = r.int(line.args.length);
      const b = (a + 1 + r.int(line.args.length - 1)) % line.args.length;
      [line.args[a], line.args[b]] = [line.args[b]!, line.args[a]!];
      break;
    }
    case 1:
      // a dropped argument (optional or not)
      line.args.pop();
      break;
    case 2:
      // an added argument
      line.args.push(r.pick(LITERALS));
      break;
    case 3: {
      // extra nesting: a child wrapped once more, or moved into another statement's list
      const at = line.args.findIndex((arg) => /^n\d+$/.test(arg) || /^\[n\d+/.test(arg));
      if (at < 0) {
        line.args.push(`[${line.args.shift() ?? "null"}]`);
        break;
      }
      if (r.chance(0.5)) line.args[at] = `[${line.args[at]}]`;
      else {
        const other = r.pick(out);
        const list = other.args.findIndex((arg) => arg.startsWith("["));
        const child = /n\d+/.exec(line.args[at]!)![0];
        if (list >= 0) other.args[list] = other.args[list] === "[]" ? `[${child}]` : `${other.args[list]!.slice(0, -1)}, ${child}]`;
        else other.args.push(`[${child}]`);
      }
      break;
    }
    case 4: {
      // a literal of the wrong type
      const at = r.int(Math.max(1, line.args.length));
      const arg = line.args[at] ?? "null";
      line.args[at] = arg.startsWith('"') ? r.pick(["42", "true", "[1]"]) : /^-?\d/.test(arg) ? '"42"' : arg === "true" || arg === "false" ? '"yes"' : r.pick(LITERALS);
      break;
    }
    case 5:
      // a callable alias swapped for a stand-in, or for an unknown name
      line.alias = standIns.length > 0 && r.chance(0.6) ? r.pick(standIns) : r.pick(["UnknownWidget", "CoreTxtV1", "Card"]);
      break;
    case 6: {
      // the root renamed
      const root = out.find((l) => l.name === "root");
      if (root !== undefined) root.name = r.pick(["main", "rootx", "n0"]);
      break;
    }
    default:
      // the root removed
      return out.filter((l) => l.name !== "root");
  }
  return out;
}

const decisionKey = (d: Prepass) => (d.kind === "render" ? { kind: d.kind, text: d.text, root: JSON.stringify(d.root) } : d);

const CHUNK = 250;

interface Stats {
  slot: number;
  count: number;
  valid: number;
  renders: number;
  ok: number;
  beyond: number;
}

/** One answer's setup: the server context and pool, the app library, the written examples. */
function setUp(scenario: Scenario) {
  const context = agentContextOf(scenario.source, [], { hasView: (key) => scenario.views.has(key) });
  const pool = poolOf(context);
  const app = buildFenceLibrary(scenario.answer, libraryKeyOf(scenario.answer), appViews(scenario));
  const lookup = callableLookup(pool);
  const examples = pool
    .filter((e) => e.kind === "callable")
    .flatMap((e) => e.descriptor.examples.map((example) => writeExample(e.descriptor, example, lookup)))
    .flatMap((written) => (written.ok ? [written.source] : []));
  const standIns = pool.filter((e) => e.kind === "stand-in").map((e) => e.alias);
  const callable = pool.filter((e) => e.kind === "callable");
  const swaps = callable.filter((e) => !e.descriptor.props.some((p) => !p.optional && (p.type.type === "number" || p.type.type === "array"))).map((e) => e.alias);
  // Restricted parents only, so the core answers keep their own mix of inputs.
  const parents = [...context.vocabulary.slots].filter(([, rules]) => rules.some((rule) => rule.accepts !== undefined)).map(([alias]) => alias);
  const slotted = examples.filter((source) => parents.some((alias) => source.includes(`${alias}(`)));
  const signatures = [...scenario.answer.callable, ...scenario.answer.recipes].map((e) => [e.alias, e.signature] as const);
  const slotArgs = new Map(
    signatures.flatMap(([alias, signature]) => {
      const rules = context.vocabulary.slots.get(alias);
      if (rules === undefined) return [];
      const order = [...signature.params].sort((a, b) => a.position - b.position).map((p) => p.name);
      return [[alias, rules.map((rule): SlotArg => ({ index: order.indexOf(rule.prop), multiple: rule.multiple, ...(rule.maxItems === undefined ? {} : { maxItems: rule.maxItems }) }))] as const];
    }),
  );
  return { context, pool, app, examples, standIns, swaps, slotted, slotArgs };
}

/**
 * Input `i` of answer `index`: a valid program (varied, a third mutated) or
 * an adversarial one. Where slots are restricted, half the mutated programs
 * are instead an example using a restricted parent with a child swapped for
 * another callable alias or a slot argument regrouped, evenly.
 */
function inputOf(index: number, i: number, setup: ReturnType<typeof setUp>): { seed: number; source: string; valid: boolean } {
  const { examples, standIns, swaps, slotted, slotArgs } = setup;
  const seed = (index + 1) * 1_000_000 + i;
  const r = rng(seed);
  if (i >= VALID) return { seed, source: program(r), valid: false };
  if (i % 3 === 0 && slotted.length > 0 && r.chance(0.5)) {
    const lines = parse(varyLiterals(r, r.pick(slotted)));
    return { seed, source: unparse(r.chance(0.5) ? swapChild(r, lines, swaps) : regroup(r, lines, slotArgs)), valid: true };
  }
  let lines = parse(varyLiterals(r, r.pick(examples)));
  if (i % 3 === 0) for (let m = 1 + r.int(2); m > 0; m--) lines = mutate(r, lines, standIns);
  return { seed, source: unparse(lines), valid: true };
}

const scenarios = parityScenarios().filter((s) => ANSWERS.includes(s.name));

describe("the checker agrees with the fence", () => {
  it("covers the answers it names", () => expect(scenarios.map((s) => s.name)).toEqual(ANSWERS));

  scenarios.forEach((scenario, index) => {
    describe(scenario.name, () => {
      const setup = setUp(scenario);
      const stats: Stats = { slot: 0, count: 0, valid: 0, renders: 0, ok: 0, beyond: 0 };

      it("has examples to start from", () => expect(setup.examples.length).toBeGreaterThan(0));

      for (let from = 0; from < INPUTS; from += CHUNK) {
        it(`inputs ${from}-${from + CHUNK - 1}`, () => {
          const { context, pool, app } = setup;
          for (let i = from; i < from + CHUNK; i++) {
            const { seed, source, valid } = inputOf(index, i, setup);
            if (valid) stats.valid++;
            const label = `${scenario.name}, seed ${seed}: ${JSON.stringify(source)}`;

            const server = prepass(source, "closed", context.vocabulary);
            const fence = prepass(source, "closed", app);
            expect(decisionKey(server), label).toEqual(decisionKey(fence));

            const result = check(context, pool, source, context.rev);
            expect(["ok", "diagnostics"], label).toContain(result.kind);
            if (server.kind === "render") stats.renders++;
            // The same verdict on slots: the fence refuses for a slot exactly when the check says so.
            const fenceSlot = fence.kind === "refused" && fence.diagnostics.some((d) => d.code === "slot");
            const checkSlot = result.kind === "diagnostics" && result.diagnostics.some((d) => d.rule === "slot");
            expect(checkSlot, label).toBe(fenceSlot);
            if (fenceSlot) stats.slot++;
            if (fence.kind === "refused" && fence.diagnostics.some((d) => d.code === "slot" && COUNT_MESSAGE.test(d.message))) stats.count++;
            if (result.kind === "ok") {
              stats.ok++;
              expect(server.kind, label).toBe("render");
            } else if (result.kind === "diagnostics" && server.kind === "render") {
              // Beyond the fence, only stand-in calls.
              stats.beyond++;
              for (const d of result.diagnostics) expect(d.rule, label).toBe("stand-in");
            }
          }
        });
      }

      it("reaches its floors over all 2,000 inputs", () => {
        expect(stats.valid * 2).toBeGreaterThanOrEqual(INPUTS);
        expect(stats.renders, JSON.stringify(stats)).toBeGreaterThanOrEqual(500);
        expect(stats.ok, JSON.stringify(stats)).toBeGreaterThanOrEqual(100);
        if (setup.slotted.length > 0) expect(stats.slot, JSON.stringify(stats)).toBeGreaterThanOrEqual(SLOT_FLOOR);
        if (setup.slotted.length > 0) expect(stats.count, JSON.stringify(stats)).toBeGreaterThanOrEqual(COUNT_FLOOR);
      });
    });
  });
});
