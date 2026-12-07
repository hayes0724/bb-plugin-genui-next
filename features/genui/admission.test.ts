// What a catalog change must name and fit before it is admitted: the pack and
// descriptor byte limits, and the pack revision each change was prepared
// against.
import { describe, expect, it } from "vitest";
import { applyCatalogChanges, emptyCatalog, restoreCatalog, type CatalogChange, type CatalogResult, type CatalogSnapshot } from "./catalog";
import { descriptorBytes, packBytes, sizedDescriptor, sizedPack } from "./import-fixtures";
import { canonicalJson } from "./pack";
import { GENUI_LIMITS, packSchema, type PackInput } from "./schema";
import { component, envFor, pack, threePackFixture } from "./test-fixtures";

const MiB = 1_048_576;
const KiB64 = 65_536;

function apply(current: CatalogSnapshot, changes: CatalogChange[], packs: PackInput[] = []): CatalogResult {
  const installs = changes.flatMap((c) => (c.op === "install" ? [c.pack as PackInput] : []));
  return applyCatalogChanges(current, changes, { expectedRevision: current.revision, env: envFor([...installs, ...packs]) });
}

function ok(result: CatalogResult): CatalogSnapshot {
  if (!result.ok) throw new Error(JSON.stringify(result.issues.slice(0, 3), null, 2));
  return result.snapshot;
}

function issues(before: CatalogSnapshot, result: CatalogResult) {
  expect(result.ok).toBe(false);
  expect(result.snapshot).toBe(before);
  return result.ok ? [] : result.issues;
}

describe("the published byte limits", () => {
  it("are 1 MiB per pack and 64 KiB per descriptor", () => {
    expect(GENUI_LIMITS.maxPackBytes).toBe(MiB);
    expect(GENUI_LIMITS.maxDescriptorBytes).toBe(KiB64);
  });
});

describe("a descriptor at the byte limit", () => {
  it("is admitted at exactly 64 KiB", () => {
    const d = sizedDescriptor("big/view@1", KiB64);
    expect(descriptorBytes(d)).toBe(KiB64);
    ok(apply(emptyCatalog(), [{ op: "install", pack: pack("big", [d]) }]));
  });

  it("is refused one byte past it, with its path and both sizes", () => {
    const before = emptyCatalog();
    const found = issues(before, apply(before, [{ op: "install", pack: pack("big", [component("big/a@1"), sizedDescriptor("big/view@1", KiB64 + 1)]) }]));
    expect(found).toEqual([
      expect.objectContaining({
        code: "too-large",
        packId: "big",
        contractId: "big/view@1",
        path: "changes[0].pack.components[1]",
        message: expect.stringMatching(/65537 bytes.*65536/),
      }),
    ]);
  });
});

describe("a pack at the byte limit", () => {
  it("is admitted at exactly 1 MiB", () => {
    const p = sizedPack("big", MiB);
    expect(packBytes(p)).toBe(MiB);
    ok(apply(emptyCatalog(), [{ op: "install", pack: p }]));
  });

  it("is refused one byte past it, at the pack", () => {
    const before = emptyCatalog();
    const found = issues(before, apply(before, [{ op: "install", pack: sizedPack("big", MiB + 1) }]));
    expect(found).toEqual([
      expect.objectContaining({ code: "too-large", packId: "big", path: "changes[0].pack", message: expect.stringMatching(/1048577 bytes.*1048576/) }),
    ]);
  });
});

describe("byte limits apply on admission only", () => {
  const oversized = () => sizedPack("big", MiB + 1);

  it("still restores a stored catalog holding a pack over the limit", () => {
    const p = canonical(oversized());
    const state = {
      revision: 3,
      packs: [p],
      ledger: p.components.map((d) => ({ contractId: d.id, alias: d.alias, packId: p.id, descriptor: d })),
    };
    const restored = ok(restoreCatalog(state, envFor([p])));
    expect(restored.packs.get("big")?.components.length).toBe(p.components.length);
  });

  it("does not re-check an unchanged re-import of an installed pack", () => {
    const p = canonical(oversized());
    const state = { revision: 3, packs: [p], ledger: p.components.map((d) => ({ contractId: d.id, alias: d.alias, packId: p.id, descriptor: d })) };
    const restored = ok(restoreCatalog(state, envFor([p])));
    const result = ok(apply(restored, [{ op: "install", pack: p }], [p]));
    expect(result).toBe(restored);
  });

  it("refuses a new revision of that pack while it is still over", () => {
    const p = canonical(oversized());
    const state = { revision: 3, packs: [p], ledger: p.components.map((d) => ({ contractId: d.id, alias: d.alias, packId: p.id, descriptor: d })) };
    const restored = ok(restoreCatalog(state, envFor([p])));
    const found = issues(restored, apply(restored, [{ op: "install", pack: { ...p, revision: 2 } }], [p]));
    expect(found.map((i) => i.code)).toEqual(["too-large"]);
  });
});

/** The pack as stored: validated, defaults filled. */
const canonical = (p: PackInput) => canonicalJson(packSchema.parse(p));

describe("the pack revision a change was prepared against", () => {
  const fixture = () => ok(apply(emptyCatalog(), threePackFixture().map((p) => ({ op: "install", pack: p }) as CatalogChange)));
  const reports = (revision: number, extra = 0): PackInput => {
    const base = threePackFixture().find((p) => p.id === "reports")!;
    return { ...base, revision, components: [...(base.components ?? []), ...Array.from({ length: extra }, (_, i) => component(`reports/extra-${i}@1`))] };
  };

  it("commits when every named revision matches", () => {
    const after = ok(apply(fixture(), [{ op: "install", pack: reports(2, 1), expected: 1 }, { op: "install", pack: pack("fresh", [component("fresh/a@1")]), expected: null }]));
    expect(after.packs.get("reports")?.revision).toBe(2);
    expect(after.packs.has("fresh")).toBe(true);
  });

  it("is a stale-pack issue when an installed pack moved", () => {
    const before = fixture();
    const found = issues(before, apply(before, [{ op: "install", pack: reports(3, 1), expected: 2 }]));
    expect(found).toEqual([expect.objectContaining({ code: "stale-pack", packId: "reports", path: "changes[0].expected" })]);
  });

  it("is a stale-pack issue when a pack named as new is installed", () => {
    const before = fixture();
    const found = issues(before, apply(before, [{ op: "install", pack: reports(2, 1), expected: null }]));
    expect(found.map((i) => [i.code, i.packId])).toEqual([["stale-pack", "reports"]]);
  });

  it("is a stale-pack issue even when the pack is identical to what is installed", () => {
    const before = fixture();
    const found = issues(before, apply(before, [{ op: "install", pack: reports(1), expected: null }]));
    expect(found.map((i) => i.code)).toEqual(["stale-pack"]);
  });

  it("checks a removal's revision", () => {
    const before = fixture();
    expect(issues(before, apply(before, [{ op: "remove", packId: "reports", expected: 4 }])).map((i) => i.code)).toEqual(["stale-pack"]);
    expect(ok(apply(before, [{ op: "remove", packId: "reports", expected: 1 }])).packs.has("reports")).toBe(false);
  });

  it("checks nothing when a change names no revision (the built-in path)", () => {
    expect(ok(apply(fixture(), [{ op: "install", pack: reports(2, 1) }])).packs.get("reports")?.revision).toBe(2);
  });

  it("refuses two changes for one pack that name different revisions", () => {
    const before = fixture();
    const differ = issues(before, apply(before, [{ op: "remove", packId: "reports", expected: 1 }, { op: "install", pack: reports(2, 1), expected: 2 }]));
    expect(differ).toEqual([expect.objectContaining({ code: "invalid-pack", packId: "reports", path: "changes[1].expected" })]);
    const partly = issues(before, apply(before, [{ op: "remove", packId: "reports", expected: 1 }, { op: "install", pack: reports(2, 1) }]));
    expect(partly).toEqual([expect.objectContaining({ code: "invalid-pack", packId: "reports", path: "changes[1].expected" })]);
  });

  it("accepts a removal and reinstall that name the same revision", () => {
    const after = ok(apply(fixture(), [{ op: "remove", packId: "reports", expected: 1 }, { op: "install", pack: reports(2, 1), expected: 1 }]));
    expect(after.packs.get("reports")?.revision).toBe(2);
  });
});
