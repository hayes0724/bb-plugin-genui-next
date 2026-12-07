// Importing packs from files and providers through the production path:
// fetch, preview, then a commit that names what was previewed. On a real
// database.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { appearanceFamilies, appearancePaths } from "../appearance/paths";
import { createAppearanceStore } from "../appearance/store";
import { backgroundCopy } from "../background/legacy-copy";
import { MIGRATIONS } from "../migrations";
import { projectActiveSet } from "./active-answer";
import { createImporter, exportPack, MAX_FILE_TEXT_BYTES, MAX_PROVIDER_BYTES, type CallPacks, type ImportOutcome, type ImportSource } from "./import";
import { sizedDescriptor, sizedPack } from "./import-fixtures";
import { jsonBytes } from "./pack";
import { createCatalogTable, type CatalogTable } from "./persist";
import type { PackInput } from "./schema";
import { createGenuiService, type GenuiService } from "./service";
import { component, envFor, pack, threePackFixture } from "./test-fixtures";

const fixture = threePackFixture();
const extra = pack("extra", [component("extra/a@1"), component("extra/b@1")]);
const extraV2 = { ...extra, revision: 2, components: [...extra.components!, component("extra/c@1")] };
const env = envFor([...fixture, extra, extraV2]);
const MiB = 1_048_576;

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

interface World {
  db: Database.Database;
  genui: GenuiService;
  table: CatalogTable;
  signals: unknown[];
  /** What each provider answers next, by plugin ID; a function throws or computes. */
  providers: Map<string, unknown>;
  importer: ReturnType<typeof createImporter>;
}

function open(db: Database.Database, table: CatalogTable): World {
  const store = createAppearanceStore(db, { paths: appearancePaths, families: appearanceFamilies, copy: backgroundCopy, catalog: table });
  store.start();
  const signals: unknown[] = [];
  const genui = createGenuiService(db, store, table, { publish: (signal) => void signals.push(signal) });
  const providers = new Map<string, unknown>();
  const callPacks: CallPacks = async (pluginId) => {
    const answer = providers.get(pluginId);
    if (typeof answer === "function") return (answer as () => unknown)();
    if (answer === undefined) throw Object.assign(new Error(`${pluginId} is not installed`), { code: "plugin_not_found" });
    return answer;
  };
  return { db, genui, table, signals, providers, importer: createImporter(genui, callPacks) };
}

function start(builtins: readonly PackInput[] = []): World {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  return open(db, { ...createCatalogTable({ env, builtins }), builtins: [] });
}

const file = (name: string, value: unknown): ImportSource => ({ kind: "file", name, text: JSON.stringify(value, null, 2) });
const provider = (pluginId: string): ImportSource => ({ kind: "provider", pluginId });
const okAnswer = (...packs: unknown[]) => ({ envelopeVersion: 1, status: "ok", packs });

/** Previews `sources` and commits exactly what was previewed. */
async function importAll(world: World, sources: ImportSource[]): Promise<ImportOutcome> {
  const shown = await world.importer.preview(sources);
  if (!shown.ok) return shown;
  return world.importer.commit({ sources, expected: shown.expected, preview: shown.preview, digests: shown.digests });
}

const answerOf = (world: World) => projectActiveSet(world.genui.read(), []);
const heads = (world: World) => {
  const { appearance, catalog } = world.genui.read();
  return { catalog: catalog.revision, appearance: appearance.revision, seq: appearance.seq };
};

describe("the scale fixture through the production import", () => {
  it("imports three files as one revision, restores after a restart and round-trips through export", async () => {
    const world = start();
    const sources = fixture.map((p) => file(`${p.id}.json`, p));
    const outcome = await importAll(world, sources);
    expect(outcome).toMatchObject({ ok: true, changed: true, revision: 2, preview: { removed: [], updated: [] } });
    if (!outcome.ok) return;
    expect(outcome.preview.added).toHaveLength(100);
    expect(outcome.preview.packs).toEqual([
      { id: "core", from: null, to: 1 },
      { id: "custom", from: null, to: 1 },
      { id: "reports", from: null, to: 1 },
    ]);
    const before = world.genui.read().catalog;
    expect(before.contracts.get("core/table@1")!.implementations.map((i) => i.implementationId)).toEqual(["core.table", "reports.table"]);
    expect(before.contracts.get("custom/status-card@1")!.implementations[0]!.kind).toBe("recipe");

    // A restart: a new table, store and service over the same database.
    const again = open(world.db, { ...createCatalogTable({ env, builtins: [] }), builtins: [] });
    const after = again.genui.read().catalog;
    expect(after.revision).toBe(before.revision);
    expect(after.state).toEqual(before.state);

    // Export each pack and import the exports: nothing changes.
    const exported = fixture.map((p) => ({ kind: "file" as const, name: `${p.id}.json`, text: exportPack(after, p.id)! }));
    for (const source of exported) expect(JSON.parse(source.text)).toEqual(after.packs.get(JSON.parse(source.text).id));
    expect(await importAll(again, exported)).toMatchObject({ ok: true, changed: false, revision: 2 });
  });

  it("has nothing to export for a pack that is not installed", () => {
    expect(exportPack(start().genui.read().catalog, "missing")).toBeNull();
  });
});

describe("refused imports", () => {
  const refusedBy = async (world: World, sources: ImportSource[]) => {
    const before = { heads: heads(world), answer: answerOf(world) };
    world.signals.length = 0;
    const outcome = await importAll(world, sources);
    expect(outcome.ok).toBe(false);
    expect(heads(world)).toEqual(before.heads);
    expect(answerOf(world)).toEqual(before.answer);
    expect(world.signals).toEqual([]);
    return outcome.ok ? [] : "issues" in outcome ? outcome.issues : [];
  };

  it("refuses a duplicate alias across two imported packs", async () => {
    const world = start();
    const twin = pack("twin", [component("twin/a@1", { alias: "ExtraAV1" })]);
    const issues = await refusedBy(world, [file("extra.json", extra), file("twin.json", twin)]);
    expect(issues.map((i) => i.code)).toContain("duplicate-alias");
  });

  it("refuses an unknown renderer and keeps the earlier revision answering", async () => {
    const world = start();
    await importAll(world, [file("extra.json", extra)]);
    const broken = { ...extra, revision: 2, components: [component("extra/a@1", { implementation: { kind: "native", implementationId: "extra.a", rendererKey: "nowhere.view", version: "1.0.0" } }), component("extra/b@1")] };
    const issues = await refusedBy(world, [file("extra.json", broken)]);
    expect(issues.map((i) => i.code)).toEqual(["unknown-native-key"]);
    expect(world.genui.read().catalog.packs.get("extra")).toMatchObject({ revision: 1, components: [{ implementation: { rendererKey: "extra.a" } }, {}] });
  });

  it("refuses a cyclic recipe", async () => {
    const world = start();
    const loop = pack("loop", [
      component("loop/a@1", { props: [], dependencies: ["loop/b@1"], implementation: { kind: "recipe", implementationId: "loop.a", version: "1.0.0", template: { use: "loop/b@1", props: {} } }, examples: [{ title: "A", props: {} }] }),
      component("loop/b@1", { props: [], dependencies: ["loop/a@1"], implementation: { kind: "recipe", implementationId: "loop.b", version: "1.0.0", template: { use: "loop/a@1", props: {} } }, examples: [{ title: "B", props: {} }] }),
    ]);
    expect((await refusedBy(world, [file("loop.json", loop)])).map((i) => i.code)).toContain("cycle");
  });

  it("refuses a pack over 1 MiB and a descriptor over 64 KiB", async () => {
    const world = start();
    expect((await refusedBy(world, [file("big.json", sizedPack("big", MiB + 1))])).map((i) => i.code)).toEqual(["too-large"]);
    expect((await refusedBy(world, [file("wide.json", pack("wide", [sizedDescriptor("wide/a@1", 65_537)]))])).map((i) => i.code)).toEqual(["too-large"]);
  });

  it("refuses a file that is not JSON, naming it and the parser's position", async () => {
    const world = start();
    const issues = await refusedBy(world, [{ kind: "file", name: "bad.json", text: '{"format": 1,' }]);
    expect(issues).toEqual([expect.objectContaining({ code: "invalid-json", path: "bad.json", message: expect.stringMatching(/^bad\.json is not JSON: .*position|JSON/) })]);
  });

  it("refuses a file over the raw text guard before parsing it", async () => {
    const world = start();
    const text = " ".repeat(MAX_FILE_TEXT_BYTES + 1);
    expect(await refusedBy(world, [{ kind: "file", name: "huge.json", text }])).toEqual([expect.objectContaining({ code: "too-large", path: "huge.json" })]);
  });
});

describe("a commit names what was previewed", () => {
  it("conflicts when a file's content changed between preview and commit", async () => {
    const world = start();
    const first = file("extra.json", extra);
    const shown = await world.importer.preview([first]);
    if (!shown.ok) throw new Error("preview failed");
    const edited = file("extra.json", { ...extra, components: [component("extra/a@1", { purpose: "Show a, edited." }), component("extra/b@1")] });
    expect(await world.importer.commit({ sources: [edited], expected: shown.expected, preview: shown.preview, digests: shown.digests })).toMatchObject({
      ok: false,
      code: "conflict",
      reason: "source-changed",
      sources: [0],
    });
    expect(heads(world).catalog).toBe(1);
  });

  it("conflicts when a provider answers differently at commit", async () => {
    const world = start();
    world.providers.set("acme", okAnswer(extra));
    const shown = await world.importer.preview([provider("acme")]);
    if (!shown.ok) throw new Error("preview failed");
    world.providers.set("acme", okAnswer(extraV2));
    expect(await world.importer.commit({ sources: [provider("acme")], expected: shown.expected, preview: shown.preview, digests: shown.digests })).toMatchObject({
      ok: false,
      reason: "source-changed",
      sources: [0],
      preview: { added: ["extra/a@1", "extra/b@1", "extra/c@1"] },
    });
  });

  it("conflicts when the confirmed preview is not what the head gives", async () => {
    const world = start();
    const shown = await world.importer.preview([file("extra.json", extra)]);
    if (!shown.ok) throw new Error("preview failed");
    const doctored = { ...shown.preview, added: ["extra/a@1"] };
    expect(await world.importer.commit({ sources: [file("extra.json", extra)], expected: shown.expected, preview: doctored, digests: shown.digests })).toMatchObject({
      ok: false,
      code: "conflict",
      reason: "preview",
      preview: { added: ["extra/a@1", "extra/b@1"] },
    });
    expect(heads(world).catalog).toBe(1);
  });

  it("refuses a commit that names no previewed revision for a pack", async () => {
    const world = start();
    const shown = await world.importer.preview([file("extra.json", extra)]);
    if (!shown.ok) throw new Error("preview failed");
    expect(await world.importer.commit({ sources: [file("extra.json", extra)], expected: {}, preview: shown.preview, digests: shown.digests })).toMatchObject({
      ok: false,
      code: "invalid",
      issues: [{ code: "invalid-pack", path: "changes[0].expected" }],
    });
  });

  it("conflicts with reason revision when the pack moved since the preview", async () => {
    const world = start();
    await importAll(world, [file("extra.json", extra)]);
    const v2 = extraV2;
    const shown = await world.importer.preview([file("extra.json", v2)]);
    if (!shown.ok) throw new Error("preview failed");
    world.genui.changeCatalog([{ op: "remove", packId: "extra" }]);
    expect(await world.importer.commit({ sources: [file("extra.json", v2)], expected: shown.expected, preview: shown.preview, digests: shown.digests })).toMatchObject({
      ok: false,
      code: "conflict",
      reason: "revision",
      packs: [{ id: "extra", expected: 1, actual: null }],
    });
  });

  it("rolls back a commit that throws after the catalog row is written, announcing nothing", async () => {
    const db = new Database(":memory:");
    opened.push(db);
    for (const statement of MIGRATIONS) db.exec(statement);
    const base = { ...createCatalogTable({ env, builtins: [] }), builtins: [] };
    let fail = false;
    const world = open(db, {
      ...base,
      insert(handle, snapshot) {
        base.insert(handle, snapshot);
        if (fail) throw new Error("disk full");
      },
    });
    const before = heads(world);
    fail = true;
    await expect(importAll(world, [file("extra.json", extra)])).rejects.toThrow("disk full");
    expect(heads(world)).toEqual(before);
    expect(world.signals).toEqual([]);
  });
});

describe("provider imports", () => {
  it("imports what a provider serves", async () => {
    const world = start();
    world.providers.set("acme", okAnswer(extra));
    expect(await importAll(world, [provider("acme")])).toMatchObject({ ok: true, changed: true, preview: { added: ["extra/a@1", "extra/b@1"] } });
  });

  it.each([
    ["none", { envelopeVersion: 1, status: "none" }, "provider-none"],
    ["unsupported_format", { envelopeVersion: 1, status: "unavailable", reason: "unsupported_format" }, "provider-unavailable"],
    ["a newer envelope", { envelopeVersion: 2, status: "ok", packs: [] }, "invalid-provider-answer"],
    ["no method", () => Promise.reject(Object.assign(new Error("no packs.get"), { code: "unknown_method" })), "no-provider-method"],
    ["a refusal", () => Promise.reject(Object.assign(new Error("forbidden"), { code: "forbidden" })), "provider-refused"],
  ])("reports %s as %s", async (_, answer, code) => {
    const world = start();
    world.providers.set("acme", answer);
    expect(await importAll(world, [provider("acme")])).toMatchObject({ ok: false, code: "invalid", issues: [{ code }] });
  });

  it("reports a provider that is not installed as unreachable", async () => {
    expect(await importAll(start(), [provider("gone")])).toMatchObject({ ok: false, issues: [{ code: "provider-unreachable" }] });
  });

  it("reports the provider's own reason in the message", async () => {
    const world = start();
    world.providers.set("acme", { envelopeVersion: 1, status: "unavailable", reason: "unsupported_format", message: "Only format 2." });
    expect(await importAll(world, [provider("acme")])).toMatchObject({ issues: [{ message: expect.stringMatching(/Only format 2\..*unsupported_format/) }] });
  });

  it("never lets a provider install the local Custom pack", async () => {
    const world = start();
    world.providers.set("acme", okAnswer(fixture.find((p) => p.id === "custom")));
    expect(await importAll(world, [provider("acme")])).toMatchObject({ ok: false, issues: [{ code: "local-pack", packId: "custom" }] });
  });

  it("refuses an answer over sixteen times the pack limit before validating it, and lets one at the limit through", async () => {
    expect(MAX_PROVIDER_BYTES).toBe(16 * MiB);
    // The custom pack is refused right after the size guard, so reaching that refusal shows the guard passed.
    const answerOf = (bytes: number) => {
      const packs = [{ id: "custom", pad: "" }];
      packs[0]!.pad = "x".repeat(bytes - jsonBytes(packs));
      expect(jsonBytes(packs)).toBe(bytes);
      return okAnswer(...packs);
    };
    const world = start();
    world.providers.set("acme", answerOf(MAX_PROVIDER_BYTES));
    expect(await importAll(world, [provider("acme")])).toMatchObject({ ok: false, issues: [{ code: "local-pack" }] });
    world.providers.set("acme", answerOf(MAX_PROVIDER_BYTES + 1));
    expect(await importAll(world, [provider("acme")])).toMatchObject({
      ok: false,
      issues: [{ code: "too-large", message: `acme answered ${MAX_PROVIDER_BYTES + 1} bytes of packs; the most is ${MAX_PROVIDER_BYTES}` }],
    });
  });

  it("refuses an empty import", async () => {
    expect(await importAll(start(), [])).toMatchObject({ ok: false, code: "invalid" });
  });
});
