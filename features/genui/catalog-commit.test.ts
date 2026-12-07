// A catalog commit names what it was prepared against: the effect the person
// confirmed (contracts added, removed and updated, and each pack's revision
// from and to) and the revision of every pack it touches. On a real database.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { appearanceFamilies, appearancePaths } from "../appearance/paths";
import { createAppearanceStore } from "../appearance/store";
import { backgroundCopy } from "../background/legacy-copy";
import { MIGRATIONS } from "../migrations";
import type { CatalogChange } from "./catalog";
import { createCatalogTable } from "./persist";
import type { PackInput } from "./schema";
import { createGenuiService, type CatalogPreview, type GenuiService } from "./service";
import { component, envFor, pack, threePackFixture } from "./test-fixtures";

const fixture = threePackFixture();
const extra = pack("extra", [component("extra/a@1"), component("extra/b@1")]);
const extraV2 = { ...extra, revision: 2, components: [component("extra/a@1", { purpose: "Show a, refreshed." }), component("extra/b@1")] };
const extraV3 = { ...extra, revision: 3, components: [...extra.components!, component("extra/c@1")] };
const fresh = pack("fresh", [component("fresh/a@1")]);
const freshV2 = { ...fresh, revision: 2, components: [component("fresh/b@1")] };
const env = envFor([...fixture, extra, extraV3, fresh, freshV2]);

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

function start(builtins: readonly PackInput[] = fixture) {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  const table = { ...createCatalogTable({ env, builtins }), builtins: [] };
  const store = createAppearanceStore(db, { paths: appearancePaths, families: appearanceFamilies, copy: backgroundCopy, catalog: table });
  store.start();
  const signals: unknown[] = [];
  const genui = createGenuiService(db, store, table, { publish: (signal) => void signals.push(signal) });
  return { genui, signals };
}

function shown(genui: GenuiService, changes: CatalogChange[]) {
  const outcome = genui.previewCatalog(changes);
  if (!outcome.ok) throw new Error(JSON.stringify(outcome));
  return outcome as typeof outcome & { preview: CatalogPreview; expected: Record<string, number | null> };
}

describe("a catalog preview", () => {
  it("lists updated contracts and each touched pack's revisions", () => {
    const { genui } = start([...fixture, extra]);
    const outcome = shown(genui, [{ op: "install", pack: extraV2 }]);
    expect(outcome.preview).toEqual({ added: [], removed: [], updated: ["extra/a@1"], packs: [{ id: "extra", from: 1, to: 2 }] });
  });

  it("shows a new pack from nothing and a removed one to nothing", () => {
    const { genui } = start([...fixture, extra]);
    const outcome = shown(genui, [{ op: "install", pack: fresh }, { op: "remove", packId: "extra" }]);
    expect(outcome.preview).toEqual({
      added: ["fresh/a@1"],
      removed: ["extra/a@1", "extra/b@1"],
      updated: [],
      packs: [
        { id: "extra", from: 1, to: null },
        { id: "fresh", from: null, to: 1 },
      ],
    });
  });

  it("names the installed revision of every pack the changes name, untouched ones too", () => {
    const { genui } = start([...fixture, extra]);
    const outcome = shown(genui, [{ op: "install", pack: extra }, { op: "install", pack: fresh }]);
    expect(outcome.expected).toEqual({ extra: 1, fresh: null });
    expect(outcome.preview.packs).toEqual([{ id: "fresh", from: null, to: 1 }]);
  });
});

describe("a confirmed catalog commit", () => {
  it("commits when the named revisions and the effect still hold", () => {
    const { genui } = start([...fixture, extra]);
    const { preview, expected } = shown(genui, [{ op: "install", pack: extraV2 }]);
    expect(genui.changeCatalog([{ op: "install", pack: extraV2, expected: expected.extra }], preview)).toMatchObject({ ok: true, changed: true, revision: 2 });
  });

  it("conflicts on a descriptor-only refresh whose content changed since the preview", () => {
    const { genui } = start([...fixture, extra]);
    const { preview } = shown(genui, [{ op: "install", pack: extraV2 }]);
    const edited = { ...extraV2, components: [component("extra/a@1"), component("extra/b@1", { purpose: "Show b, edited." })] };
    expect(genui.changeCatalog([{ op: "install", pack: edited, expected: 1 }], preview)).toMatchObject({
      ok: false,
      code: "conflict",
      reason: "preview",
      preview: { updated: ["extra/b@1"] },
    });
  });

  it("conflicts when only a pack's revisions differ from the preview", () => {
    const { genui } = start([...fixture, extra]);
    const { preview } = shown(genui, [{ op: "install", pack: extraV3 }]);
    expect(preview.packs).toEqual([{ id: "extra", from: 1, to: 3 }]);
    // Renamed only: no contract changes, so added, removed and updated stay the same.
    expect(genui.changeCatalog([{ op: "install", pack: { ...extra, revision: 2, name: "Extra, renamed" } }])).toMatchObject({ ok: true, changed: true });
    expect(genui.changeCatalog([{ op: "install", pack: extraV3 }], preview)).toMatchObject({
      ok: false,
      code: "conflict",
      reason: "preview",
      preview: { added: ["extra/c@1"], updated: [], packs: [{ id: "extra", from: 2, to: 3 }] },
    });
  });

  it("conflicts when a confirmation leaves out the updated or packs fields", () => {
    const { genui } = start([...fixture, extra]);
    const { preview } = shown(genui, [{ op: "install", pack: extraV3 }]);
    const { updated: _u, ...noUpdated } = preview;
    const { packs: _p, ...noPacks } = preview;
    expect(genui.changeCatalog([{ op: "install", pack: extraV3 }], noUpdated as CatalogPreview)).toMatchObject({ ok: false, reason: "preview" });
    expect(genui.changeCatalog([{ op: "install", pack: extraV3 }], noPacks as CatalogPreview)).toMatchObject({ ok: false, reason: "preview" });
  });

  it("conflicts with reason revision when a named pack moved, and commits nothing", () => {
    const { genui, signals } = start([...fixture, extra]);
    const { preview, expected } = shown(genui, [{ op: "install", pack: extraV3 }]);
    expect(genui.changeCatalog([{ op: "install", pack: extraV2 }])).toMatchObject({ ok: true, changed: true, revision: 2 });
    signals.length = 0;
    const outcome = genui.changeCatalog([{ op: "install", pack: extraV3, expected: expected.extra }], preview);
    expect(outcome).toEqual({
      ok: false,
      code: "conflict",
      reason: "revision",
      packs: [{ id: "extra", expected: 1, actual: 2 }],
      preview: { added: ["extra/c@1"], removed: [], updated: ["extra/a@1"], packs: [{ id: "extra", from: 2, to: 3 }] },
      revision: 2,
    });
    expect(genui.read().catalog.revision).toBe(2);
    expect(signals).toEqual([]);
  });

  it("conflicts with reason revision on an unchanged re-import from a stale revision", () => {
    const { genui } = start([...fixture, extra]);
    genui.changeCatalog([{ op: "install", pack: extraV2 }]);
    expect(genui.changeCatalog([{ op: "install", pack: extraV2, expected: 1 }])).toMatchObject({
      ok: false,
      code: "conflict",
      reason: "revision",
      packs: [{ id: "extra", expected: 1, actual: 2 }],
    });
  });

  it("lets the second of two first installs of one pack conflict", () => {
    const { genui } = start();
    const first = shown(genui, [{ op: "install", pack: fresh }]);
    const second = shown(genui, [{ op: "install", pack: freshV2 }]);
    expect(genui.changeCatalog([{ op: "install", pack: fresh, expected: first.expected.fresh }], first.preview)).toMatchObject({ ok: true });
    expect(
      genui.changeCatalog([{ op: "install", pack: freshV2, expected: second.expected.fresh }], second.preview),
    ).toMatchObject({ ok: false, code: "conflict", reason: "revision", packs: [{ id: "fresh", expected: null, actual: 1 }] });
  });

  it("reports a stale change that the head would refuse anyway as invalid", () => {
    const { genui } = start([...fixture, extra]);
    genui.changeCatalog([{ op: "install", pack: extraV2 }]);
    const outcome = genui.changeCatalog([{ op: "install", pack: extra, expected: 1 }]);
    expect(outcome).toMatchObject({ ok: false, code: "invalid", issues: [{ code: "invalid-revision", packId: "extra" }] });
  });
});
