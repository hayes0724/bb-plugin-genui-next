// The stand-in rule checked against the real validators. Every row generates
// values the giving side's validator accepts and pushes them through the
// receiving side's validator, in the direction the values travel. When the rule
// says a type fits, every sample must pass; when it refuses, some sample must
// fail, except where the only difference is how the value is written.
import { describe, expect, it } from "vitest";
import { applyCatalogChanges, emptyCatalog } from "./catalog";
import { checkCompatibility } from "./compat";
import { fitIssue, flowIssue, type Member } from "./flow";
import { descriptorSchema, type DescriptorInput, type Field, type PropType, type ValueType } from "./schema";
import { validateFields, validatePropValue, validateProps, type ReadMode } from "./signature";
import { component, envFor, pack } from "./test-fixtures";

const str = (maxLength: number): ValueType => ({ type: "string", maxLength });
const en = (...values: string[]): ValueType => ({ type: "enum", values });
const obj = (...fields: Field[]): ValueType => ({ type: "object", fields });
const req = (name: string, type: ValueType): Field => ({ name, type, optional: false });
const opt = (name: string, type: ValueType): Field => ({ name, type, optional: true });
const list = (maxItems: number, accepts?: string[]): PropType => ({ type: "slot", multiple: true, maxItems, ...(accepts ? { accepts } : {}) });
const single = (accepts?: string[]): PropType => ({ type: "slot", multiple: false, ...(accepts ? { accepts } : {}) });

/** Values the type's own validator accepts, including its edges. */
function samples(type: PropType): unknown[] {
  switch (type.type) {
    case "string":
      return ["", "x".repeat(type.maxLength)];
    case "number": {
      const lo = type.min ?? -1e6;
      const hi = type.max ?? 1e6;
      return type.integer || lo + 0.5 > hi ? [lo, hi] : [lo, hi, lo + 0.5];
    }
    case "boolean":
      return [true, false];
    case "enum":
      return [...type.values];
    case "array": {
      const inner = samples(type.items);
      return [[], Array.from({ length: type.maxItems }, (_, i) => inner[i % inner.length])];
    }
    case "object":
      return objectSamples(type.fields);
    case "slot": {
      const nodes = (type.accepts ?? ["any/thing@1"]).map((use) => ({ use, props: {} }));
      return type.multiple ? [[], Array.from({ length: type.maxItems! }, (_, i) => nodes[i % nodes.length])] : nodes;
    }
  }
}

function objectSamples(fields: readonly (Field | Member)[]): Record<string, unknown>[] {
  const full = Object.fromEntries(fields.map((f) => [f.name, samples(f.type).at(-1)]));
  const minimal = Object.fromEntries(fields.filter((f) => !f.optional).map((f) => [f.name, samples(f.type)[0]]));
  const varied = fields.flatMap((f) => samples(f.type).map((v) => ({ ...full, [f.name]: v })));
  return [full, minimal, ...varied];
}

function assertSamplesValid(type: PropType, values: unknown[]) {
  for (const v of values) expect(validatePropValue(type, v, "v"), JSON.stringify(v)).toEqual([]);
}

/** How many giver samples the receiver's validator refuses. */
function failures(giver: PropType, receiver: PropType, read: ReadMode): number {
  const values = samples(giver);
  assertSamplesValid(giver, values);
  return values.filter((v) => validatePropValue(receiver, v, "v", read).length > 0).length;
}

/**
 * Why a refusal may have no failing sample: "shape", the value is written
 * differently; "declared", a field the receiver reads by name must stay declared
 * so that a later revision cannot bring it back with another type.
 */
type Refusal = "shape" | "declared";
type Row = [label: string, giver: PropType, receiver: PropType, read: ReadMode, fits: boolean, refusal?: Refusal];

const rows: Row[] = [
  ["longer string", str(5), str(9), "strict", true],
  ["shorter string", str(9), str(5), "strict", false],
  ["integer into number", { type: "number", integer: true, min: 0, max: 10 }, { type: "number", min: 0, max: 10 }, "strict", true],
  ["number into integer", { type: "number", min: 0, max: 10 }, { type: "number", integer: true, min: 0, max: 10 }, "strict", false],
  ["unbounded into bounded", { type: "number" }, { type: "number", min: 0 }, "strict", false],
  ["bounds widen", { type: "number", min: 0, max: 10 }, { type: "number", min: -5, max: 20 }, "strict", true],
  ["bounds narrow", { type: "number", min: -5, max: 20 }, { type: "number", min: 0, max: 10 }, "strict", false],
  ["boolean", { type: "boolean" }, { type: "boolean" }, "strict", true],
  ["more enum values", en("a"), en("a", "b"), "strict", true],
  ["fewer enum values", en("a", "b"), en("a"), "strict", false],
  ["enum into string", en("a"), str(9), "strict", false, "shape"],
  ["string into enum", str(1), en("a"), "strict", false],
  ["number into string", { type: "number" }, str(9), "strict", false],
  ["longer array", { type: "array", items: str(5), maxItems: 2 }, { type: "array", items: str(9), maxItems: 3 }, "strict", true],
  ["shorter array", { type: "array", items: str(5), maxItems: 3 }, { type: "array", items: str(5), maxItems: 2 }, "strict", false],
  ["array items narrow", { type: "array", items: en("a", "b"), maxItems: 2 }, { type: "array", items: en("a"), maxItems: 2 }, "strict", false],
  ["array items change kind", { type: "array", items: en("a"), maxItems: 2 }, { type: "array", items: str(5), maxItems: 2 }, "strict", false, "shape"],
  ["object gains optional field", obj(req("a", str(1))), obj(req("a", str(1)), opt("b", str(1))), "strict", true],
  ["object gains required field", obj(req("a", str(1))), obj(req("a", str(1)), req("b", str(1))), "strict", false],
  ["object loses field, strict", obj(req("a", str(1)), opt("b", str(1))), obj(req("a", str(1))), "strict", false],
  ["object loses field, by name", obj(req("a", str(1)), opt("b", str(1))), obj(req("a", str(1))), "named", true],
  ["receiver field no longer given, by name", obj(req("a", str(1))), obj(req("a", str(1)), opt("b", str(1))), "named", false, "declared"],
  ["receiver field no longer given, strict", obj(req("a", str(1))), obj(req("a", str(1)), opt("b", str(1))), "strict", true],
  ["field becomes required", obj(opt("a", str(1))), obj(req("a", str(1))), "strict", false],
  ["field becomes optional", obj(req("a", str(1))), obj(opt("a", str(1))), "strict", true],
  ["nested field widens", obj(req("t", en("a"))), obj(req("t", en("a", "b"))), "strict", true],
  ["nested field narrows", obj(req("t", en("a", "b"))), obj(req("t", en("a"))), "named", false],
  ["single slot", single(), single(), "strict", true],
  ["single slot into list", single(), list(3), "strict", false],
  ["list into single slot", list(3), single(), "strict", false],
  ["longer list", list(2), list(3), "strict", true],
  ["shorter list", list(3), list(2), "strict", false],
  ["restricted slot into open", single(["core/text@1"]), single(), "strict", true],
  ["open slot into restricted", single(), single(["core/text@1"]), "strict", false],
  ["slot takes fewer contracts", list(2, ["a/x@1", "a/y@1"]), list(2, ["a/x@1"]), "strict", false],
  ["value into slot", str(1), single(), "strict", false],
];

describe("fitIssue against the validators", () => {
  it.each(rows)("%s", (_label, giver, receiver, read, fits, refusal) => {
    expect(fitIssue(giver, receiver, read) === null).toBe(fits);
    const failed = failures(giver, receiver, read);
    if (fits) expect(failed).toBe(0);
    else if (!refusal) expect(failed).toBeGreaterThan(0);
    else expect(fitIssue(giver, receiver, read)).toContain(refusal === "shape" ? "changed shape" : "no longer given");
  });
});

// --- Compatibility, by position -------------------------------------------------

type Position = "prop" | "state-bound prop" | "payload";
type Change = [label: string, before: Field, after: Field];

const changes: Change[] = [
  ["enum gains a value", req("v", en("a")), req("v", en("a", "b"))],
  ["enum loses a value", req("v", en("a", "b")), req("v", en("a"))],
  ["string grows", req("v", str(5)), req("v", str(9))],
  ["string shrinks", req("v", str(9)), req("v", str(5))],
  ["optional becomes required", opt("v", str(5)), req("v", str(5))],
  ["required becomes optional", req("v", str(5)), opt("v", str(5))],
  ["object gains an optional field", req("v", obj(req("a", str(1)))), req("v", obj(req("a", str(1)), opt("b", str(1))))],
  ["object loses an optional field", req("v", obj(req("a", str(1)), opt("b", str(1)))), req("v", obj(req("a", str(1))))],
  ["enum becomes string", req("v", en("a")), req("v", str(9))],
];

/** Expected verdicts: props take wider, payloads give narrower, state-bound props stay put. */
const expected: Record<string, Record<Position, boolean>> = {
  "enum gains a value": { prop: true, "state-bound prop": false, payload: false },
  "enum loses a value": { prop: false, "state-bound prop": false, payload: true },
  "string grows": { prop: true, "state-bound prop": false, payload: false },
  "string shrinks": { prop: false, "state-bound prop": false, payload: true },
  "optional becomes required": { prop: false, "state-bound prop": false, payload: true },
  "required becomes optional": { prop: true, "state-bound prop": false, payload: false },
  "object gains an optional field": { prop: true, "state-bound prop": false, payload: true },
  "object loses an optional field": { prop: false, "state-bound prop": false, payload: false },
  "enum becomes string": { prop: false, "state-bound prop": false, payload: false },
};

function descriptor(position: Position, field: Field) {
  const input: Partial<DescriptorInput> =
    position === "payload"
      ? { props: [], actions: [{ name: "go", payload: [field] }], examples: [{ title: "x", props: {} }] }
      : {
          props: [field],
          stateBindings: position === "state-bound prop" ? ["v"] : [],
          examples: [{ title: "x", props: {} }],
        };
  return descriptorSchema.parse(component("core/c@1", { alias: "C", ...input }));
}

/** Pushes values across a revision in the position's direction; counts refusals. */
function crossFailures(position: Position, before: Field, after: Field): number {
  // Prop positions are optional at the call, so carry optionality inside an object.
  const asObject = (f: Field) => obj(f);
  const push = (from: Field, to: Field, read: ReadMode) =>
    samples(asObject(from)).filter((v) => validateFields([to], v as Record<string, unknown>, "", read).length > 0).length;
  if (position === "prop") return push(before, after, "strict");
  if (position === "payload") return push(after, before, "named");
  return push(before, after, "strict") + push(after, before, "strict");
}

describe("checkCompatibility by position, against the validators", () => {
  const cases = changes.flatMap(([label, before, after]) =>
    (["prop", "state-bound prop", "payload"] as const).map((position) => [label, position, before, after] as const),
  );
  it.each(cases)("%s as a %s", (label, position, before, after) => {
    const ok = checkCompatibility(descriptor(position, before), descriptor(position, after)).length === 0;
    expect(ok).toBe(expected[label]![position]);
    const failed = crossFailures(position, before, after);
    if (ok) expect(failed).toBe(0);
    // Refused without a failing value: a changed shape, or a payload field that must stay declared.
    else if (label !== "enum becomes string" && !(position === "payload" && label === "object loses an optional field")) {
      expect(failed).toBeGreaterThan(0);
    }
  });
});

// --- Recipe projections ---------------------------------------------------------

type Projection = [label: string, own: Field | (Omit<Field, "type"> & { type: PropType }), target: Field | (Omit<Field, "type"> & { type: PropType }), fits: boolean, bound?: { own: boolean; target: boolean }];

const projections: Projection[] = [
  ["shorter string into longer", req("v", str(5)), req("t", str(9)), true],
  ["longer string into shorter", req("v", str(9)), req("t", str(5)), false],
  ["optional input into required prop", opt("v", str(5)), req("t", str(5)), false],
  ["required input into optional prop", req("v", str(5)), opt("t", str(5)), true],
  ["enum into string", req("v", en("a")), req("t", str(9)), false],
  ["single slot into list slot", { name: "v", type: single(), optional: true }, { name: "t", type: list(100), optional: true }, false],
  ["list into longer list", { name: "v", type: list(2), optional: true }, { name: "t", type: list(3), optional: true }, true],
  ["state-bound into state-bound, same type", req("v", en("a")), req("t", en("a")), true, { own: true, target: true }],
  ["state-bound into state-bound, wider", req("v", en("a")), req("t", en("a", "b")), false, { own: true, target: true }],
  ["state-bound into unbound", req("v", en("a")), req("t", en("a")), false, { own: true, target: false }],
  ["unbound into state-bound, wider", req("v", en("a")), req("t", en("a", "b")), true, { own: false, target: true }],
];

describe("recipe projections, against the validators", () => {
  it.each(projections)("%s", (_label, own, target, fits, bound) => {
    const targetPack = pack("core", [
      component("core/t@1", {
        alias: "T",
        props: [target],
        stateBindings: bound?.target ? ["t"] : [],
        examples: [{ title: "x", props: { t: samples(target.type)[0] } as never }],
      }),
    ], { minEngineVersion: "1.1.0" });
    const recipePack = pack("custom", [
      component("custom/r@1", {
        props: [own],
        stateBindings: bound?.own ? ["v"] : [],
        dependencies: ["core/t@1"],
        implementation: {
          kind: "recipe",
          implementationId: "custom.r",
          version: "1.0.0",
          template: { use: "core/t@1", props: { t: { input: "v" } } },
        },
        examples: [{ title: "x", props: (own.optional ? {} : { v: samples(own.type)[0] }) as never }],
      }),
    ], { minEngineVersion: "1.1.0" });
    const result = applyCatalogChanges(emptyCatalog(), [{ op: "install", pack: targetPack }, { op: "install", pack: recipePack }], {
      expectedRevision: 0,
      env: envFor([targetPack]),
    });
    expect(result.ok, JSON.stringify(!result.ok && result.issues)).toBe(fits);
    if (!result.ok) expect(result.issues.map((i) => i.code)).toEqual(["invalid-recipe"]);

    // Expand the projection by hand: each value the recipe accepts lands on the target.
    const expand = (values: Record<string, unknown>) => (Object.hasOwn(values, "v") ? { t: values.v } : {});
    const ownSamples = objectSamples([own as Member]);
    const refusedDown = ownSamples.filter((v) => validateProps([target as never], expand(v), "").length > 0).length;
    // For a state-bound pair, what the target writes back must land on the recipe's prop too.
    const refusedUp = bound?.own
      ? objectSamples([{ ...(target as Member), name: "v" }]).filter((v) => validateProps([own as never], v, "").length > 0).length
      : 0;
    if (fits) expect(refusedDown + refusedUp).toBe(0);
    else if (_label !== "enum into string" && !(bound?.own && !bound.target)) {
      expect(refusedDown + refusedUp).toBeGreaterThan(0);
    }
  });
});

// --- Transitivity ------------------------------------------------------------------

/** Types that differ in every way the rule looks at, for chains of revisions. */
const pool: PropType[] = [
  str(1), str(5), str(9),
  { type: "number" }, { type: "number", min: 0 }, { type: "number", min: 0, max: 10, integer: true },
  { type: "boolean" },
  en("a"), en("a", "b"), en("b", "a"), en("b"),
  { type: "array", items: en("a"), maxItems: 2 }, { type: "array", items: en("a", "b"), maxItems: 3 },
  obj(req("a", str(1))), obj(opt("a", str(1))), obj(req("a", str(5))),
  obj(req("a", str(1)), opt("b", str(1))), obj(opt("b", str(1)), req("a", str(1))), obj(req("a", str(1)), opt("b", en("a"))), obj(req("a", str(1)), opt("b", en("a", "b"))),
  obj(req("a", str(1)), req("b", str(1))), obj(req("a", str(1)), opt("b", str(5))),
  obj(req("a", str(1)), opt("b", obj(opt("c", en("a"))))), obj(req("a", str(1)), opt("b", obj(opt("d", str(1))))),
  single(), single(["core/text@1"]), list(2), list(3), list(3, ["core/text@1"]),
];
const members: Member[] = pool.flatMap((type) => [
  { name: "v", type, optional: false },
  { name: "v", type, optional: true },
]);

describe("the rule is transitive in every direction", () => {
  it.each(["in", "out", "both"] as const)("%s: if A → B and B → C are accepted, so is A → C", (flow) => {
    const step = (a: Member, b: Member) => flowIssue(a, b, flow) === null;
    const broken: string[] = [];
    let chains = 0;
    for (const a of members) {
      for (const b of members) {
        if (a === b || !step(a, b)) continue;
        for (const c of members) {
          if (c === b || !step(b, c)) continue;
          chains++;
          if (!step(a, c)) broken.push([a, b, c].map((m) => JSON.stringify(m)).join(" → "));
        }
      }
    }
    expect(broken.slice(0, 3)).toEqual([]);
    // "both" only links types written differently with the same values.
    expect(chains).toBeGreaterThan(flow === "both" ? 2 : 50);
  });
});
