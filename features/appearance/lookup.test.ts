import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createPathLookup, type PathFamily } from "./lookup";

const on: PathFamily = { prefix: "g.on.", key: z.string().regex(/^[a-z.]+\/[a-z]+@\d+$/), value: () => z.boolean(), kind: "personal" };

describe("specFor", () => {
  const { specFor, fixed } = createPathLookup(
    [{ path: "g.size", schema: z.number(), default: 1 }],
    [on, { prefix: "g.look.", key: z.string(), value: (key) => (key.endsWith(".size") ? z.enum(["s"]) : z.never()) }],
  );

  it("resolves fixed paths with their default and kind", () => {
    expect(specFor("g.size")).toMatchObject({ path: "g.size", kind: "themed", hasDefault: true, default: 1 });
    expect(fixed.map((spec) => spec.path)).toEqual(["g.size"]);
  });

  it("resolves a family path by its whole key, dots included, with no default", () => {
    expect(specFor("g.on.acme.reports/table@1")).toMatchObject({
      kind: "personal",
      hasDefault: false,
      family: { prefix: "g.on.", key: "acme.reports/table@1" },
    });
    expect(specFor("g.on.acme.reports/table@1")!.schema.safeParse(true).success).toBe(true);
    expect(specFor("g.look.acme/x@1.size")!.schema.safeParse("s").success).toBe(true);
  });

  it("knows nothing else", () => {
    expect(specFor("g.on.Not Valid")).toBeUndefined();
    expect(specFor("g.other")).toBeUndefined();
    expect(specFor("g.on.")).toBeUndefined();
  });

  it("refuses overlapping prefixes and prefixes without a trailing dot", () => {
    expect(() => createPathLookup([], [on, { ...on, prefix: "g.on.more." }])).toThrow(/overlaps/);
    expect(() => createPathLookup([{ path: "g.on.fixed", schema: z.null(), default: null }], [on])).toThrow(/overlaps/);
    expect(() => createPathLookup([], [{ ...on, prefix: "g.on" }])).toThrow(/dot/);
  });
});
