// Every consumer of the catalog, compared on exact IDs at each state the
// three-pack 100/80 fixture goes through on the production path: files
// imported with the importer, selection and bindings written with the CLI's
// own commands, restarts as a new table, store and service over the same
// database, and every view read the way its consumer reads it.
//
// The views (design §1): V1 resolve, V2 the CLI's lists, V3 the manager's
// rows, V4 the active-set answer as the app receives it, V5 the app's fence
// library and its pre-pass of every example, V6 genui_catalog's pages, V7
// genui_examples, V8 genui_check of each example, V9 the primer's library
// list and V10 genui_prepare's vocabulary.
//
// The fixture's renderer keys are synthetic, so V5 is built with a plain view
// for each of them and V6 to V8 with a context that has those views, as the
// parity test does. Two control rows pin what the shipped views give instead.
import type { PluginCliCommand } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { appearanceFamilies, appearancePaths } from "../appearance/paths";
import { createAppearanceStore } from "../appearance/store";
import { backgroundCopy } from "../background/legacy-copy";
import { MIGRATIONS } from "../migrations";
import { ACTIVE_SET_MAX_BYTES, activeSetAnswerSchema, libraryKeyOf, projectActiveSet, type ActiveSetAnswer } from "./active-answer";
import { agentContextOf, type AgentContext } from "./agent/context";
import { checkAnswer } from "./agent/check";
import { callableLookup, examplesAnswer, writeExample } from "./agent/examples";
import { contributedSection, librariesOf, standingCost } from "./agent/instructions";
import { poolOf, type PoolEntry } from "./agent/pool";
import { missingVocabulary } from "./agent/prepare";
import { searchAnswer } from "./agent/search";
import { readPolicy, updatePolicy } from "./agent/policy";
import { registerAgent } from "./agent/register";
import { genuiAgentTools } from "./agent/tools";
import { genuiCommands } from "./commands";
import { buildFenceLibrary, type FenceLibrary } from "./fence/library";
import { prepass } from "./fence/prepass";
import { FENCE_VIEWS } from "./fence/views";
import { createImporter, type Importer, type ImportSource } from "./import";
import { managerHandlers } from "./manager-rpc";
import { createCatalogTable } from "./persist";
import { NO_REPORTS } from "./reports/host.fixture";
import { reportServer, SUMMARY, type ReportServer } from "./report-world.fixture";
import type { PackInput } from "./schema";
import { createGenuiService, type GenuiService } from "./service";
import { component, envFor, pack, threePackFixture } from "./test-fixtures";

const fixture = threePackFixture();
const pad = (n: number) => String(n).padStart(2, "0");
/** The fourth pack, a test fixture only: 15 distinct IDs to swap Custom with (A4). */
const alt: PackInput = pack("alt", Array.from({ length: 15 }, (_, i) => component(`alt/view-${pad(i)}@1`)));
const env = envFor([...fixture, alt]);
const idsOf = (p: PackInput) => p.components!.map((c) => c.id);
const [core, reports, custom] = fixture as [PackInput, PackInput, PackInput];
const lastTen = [...idsOf(reports).slice(-10), ...idsOf(custom).slice(-10)];
const EXPECTED_80 = [...idsOf(core), ...idsOf(reports).slice(0, 25), ...idsOf(custom).slice(0, 15)].sort();
const STATUS = "custom/status-card@1";
const TABLE = "core/table@1";

const opened: Database.Database[] = [];
const dirs: string[] = [];
const hosts: Array<ReturnType<typeof createFakePluginHost>> = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
  opened.splice(0).forEach((db) => db.close());
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

// ---- the world: production service, importer and commands over one database -------------------

interface World {
  db: Database.Database;
  genui: GenuiService;
  importer: Importer;
}

function open(db: Database.Database): World {
  const table = { ...createCatalogTable({ env, builtins: [] }), builtins: [] };
  const store = createAppearanceStore(db, { paths: appearancePaths, families: appearanceFamilies, copy: backgroundCopy, catalog: table });
  store.start();
  const genui = createGenuiService(db, store, table, {});
  return { db, genui, importer: createImporter(genui, async () => { throw new Error("no providers here"); }) };
}

/** A restart: a new table, store and service over the same database. */
const restart = (world: World): World => open(world.db);

async function importFiles(world: World, packs: readonly PackInput[]): Promise<void> {
  const sources: ImportSource[] = packs.map((p) => ({ kind: "file", name: `${p.id}.json`, text: JSON.stringify(p, null, 2) }));
  const shown = await world.importer.preview(sources);
  if (!shown.ok) throw new Error(`import preview refused: ${JSON.stringify(shown)}`);
  const done = await world.importer.commit({ sources, expected: shown.expected, preview: shown.preview, digests: shown.digests });
  if (!done.ok) throw new Error(`import refused: ${JSON.stringify(done)}`);
}

/** One CLI command as the CLI runs it after parsing, with --json; a refusal throws. */
async function cli(world: World, path: string, positionals: Record<string, unknown>, cwd?: string): Promise<Record<string, any>> {
  const command = genuiCommands(world.genui)[path] as PluginCliCommand;
  const run = command.run as (input: unknown, ctx: unknown) => Promise<{ stdout: string }>;
  return JSON.parse((await run({ positionals, options: { json: true } }, cwd === undefined ? {} : { cwd })).stdout);
}

/** A0: the three files in one import, the libraries on and the last ten of Reports and Custom off. */
async function a0(): Promise<World> {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  const world = open(db);
  await importFiles(world, fixture);
  await cli(world, "genui library enable", { packs: ["reports", "custom"] });
  await cli(world, "genui component disable", { ids: lastTen });
  return world;
}

// ---- the views ------------------------------------------------------------------------------------

/** IDs a view can call, with their aliases, and IDs it knows but can't call, with the reason. */
interface Seen {
  callable: Map<string, string>;
  unavailable: Map<string, string>;
}
/** One reason vocabulary: the answer's, with a missing renderer named as the resolver's status. */
const reasonOf = (reason: string) => (reason === "renderer-missing" ? "unavailable" : reason);

/** A plain view for every renderer key the engine has, so the fixture's synthetic keys draw. */
const stubViews = (keys: ReadonlySet<string>): Record<string, (typeof FENCE_VIEWS)[string]> => {
  const Plain = () => createElement("span");
  return Object.fromEntries([...keys].map((key) => [key, FENCE_VIEWS[key] ?? Plain]));
};

interface Views {
  answer: ActiveSetAnswer;
  context: AgentContext;
  pool: PoolEntry[];
  library: FenceLibrary;
  v: Record<"V1" | "V2" | "V3" | "V4" | "V5" | "V6", Seen>;
  /** V7: each callable ID's first example source, and the answer text for each unavailable ID. */
  examples: Map<string, string>;
  /** V7: callable IDs whose first example was not written, with the reason the answer gives. */
  notWritten: Map<string, string>;
  unavailableExamples: Map<string, string>;
  /** V8: each example's check answer's first line. */
  checks: Map<string, string>;
  /** V2's library list (on, with callable counts) and V9's lines. */
  libraries: { cli: Map<string, number>; primer: Map<string, number> };
  /** V10. */
  prepareMissing: string[];
  /** The pre-pass of each example under V5. */
  renders: Map<string, string>;
}

const seen = (callable: Iterable<[string, string]>, unavailable: Iterable<[string, string]>): Seen => ({ callable: new Map(callable), unavailable: new Map(unavailable) });

/** V6: every genui_catalog page from `{}`, following `next:`. */
function pages(context: AgentContext, pool: readonly PoolEntry[]): { lines: string[]; pages: number } {
  const lines: string[] = [];
  let params: { cursor?: string } = {};
  for (let n = 1; n <= 50; n++) {
    const { text } = searchAnswer(context, pool, params);
    const body = text.split("\n");
    expect(body[0]).toBe(`ok ${context.rev}`);
    const next = body.find((line) => line.startsWith("next: "));
    lines.push(...body.slice(2).filter((line) => !line.startsWith("next: ")));
    if (next === undefined) return { lines, pages: n };
    params = { cursor: next.slice("next: ".length) };
  }
  throw new Error("genui_catalog never ended");
}
const PAGE_LINE = /^(\S+) \(([^)]+)\)(?: \[unavailable: ([^\]]+)\])?: /;

/** V7's blocks: `Alias (id): …` then its examples, each `# title` and source lines. */
function exampleBlocks(text: string): Map<string, string> {
  const blocks = new Map<string, string>();
  for (const block of text.split("\n\n").slice(1)) {
    const id = /^\S+ \(([^)]+)\): /.exec(block)?.[1];
    if (id !== undefined) blocks.set(id, block);
  }
  return blocks;
}

async function viewsOf(world: World, views: ReadonlySet<string> = env.nativeRenderers): Promise<Views> {
  const read = world.genui.read();
  // V1
  const entries = [...read.active.entries.values()];
  const V1 = seen(
    entries.filter((e) => e.status === "callable").map((e) => [e.id, e.alias]),
    entries.filter((e) => e.status !== "callable").map((e) => [e.id, e.status]),
  );
  // V2
  const list = await cli(world, "genui component list", {});
  const V2 = seen(
    list.components.filter((c: { callable: boolean }) => c.callable).map((c: { id: string; alias: string }) => [c.id, c.alias]),
    list.components.filter((c: { callable: boolean }) => !c.callable).map((c: { id: string; status: string }) => [c.id, c.status]),
  );
  expect([...list.callable].sort(), "V2: the list's callable IDs are its callable rows").toEqual([...V2.callable.keys()].sort());
  const libraryList = await cli(world, "genui library list", {});
  // V3
  const manager = managerHandlers(world.genui, new Set())["genui.manager"]();
  const V3 = seen(
    manager.components.filter((r) => r.status === "callable").map((r) => [r.id, r.alias]),
    manager.components.filter((r) => r.status !== "callable").map((r) => [r.id, r.status]),
  );
  // V4, as the app receives it
  const answer = activeSetAnswerSchema.parse(JSON.parse(JSON.stringify(projectActiveSet(read, []))));
  const V4 = seen(
    [...answer.callable, ...answer.recipes].map((c) => [c.id, c.alias]),
    answer.unavailable.filter((u) => u.reason !== "removed").map((u) => [u.id, reasonOf(u.reason)]),
  );
  // V5
  const library = buildFenceLibrary(answer, libraryKeyOf(answer), stubViews(views));
  const aliasToId = new Map([...answer.callable, ...answer.recipes, ...answer.unavailable].map((c) => [c.alias, c.id]));
  const V5 = seen(
    [...library.callable].map((alias) => [aliasToId.get(alias)!, alias]),
    [...library.unavailable.keys()].filter((alias) => answer.unavailable.find((u) => u.alias === alias)?.reason !== "removed").map((alias) => [aliasToId.get(alias)!, "stand-in"]),
  );
  // V6
  const context = agentContextOf(read, [], { hasView: (key) => views.has(key) });
  const pool = poolOf(context);
  const listed = pages(context, pool).lines.map((line) => PAGE_LINE.exec(line)).filter((m) => m !== null);
  const V6 = seen(
    listed.filter((m) => m[3] === undefined).map((m) => [m[2]!, m[1]!]),
    listed.filter((m) => m[3] !== undefined && m[3] !== "removed").map((m) => [m[2]!, reasonOf(m[3]!)]),
  );
  // V7 and V8
  const examples = new Map<string, string>();
  const notWritten = new Map<string, string>();
  const ids = [...V1.callable.keys()].sort();
  for (let i = 0; i < ids.length; i += 5) {
    for (const [id, block] of exampleBlocks(examplesAnswer(context, pool, ids.slice(i, i + 5), 1).text)) {
      const [, title = "", ...source] = block.split("\n");
      const skipped = /^# .*: not written \((.*)\)$/.exec(title);
      if (skipped !== null) notWritten.set(id, skipped[1]!);
      else examples.set(id, source.join("\n"));
    }
  }
  const unavailableExamples = new Map([...V1.unavailable.keys()].map((id) => [id, examplesAnswer(context, pool, [id], 1).text]));
  const checks = new Map([...examples].map(([id, source]) => [id, checkAnswer(context, pool, source, context.rev).text.split("\n")[0]!]));
  const renders = new Map([...examples].map(([id, source]) => [id, prepass(source, "closed", library).kind]));
  return {
    answer,
    context,
    pool,
    library,
    v: { V1, V2, V3, V4, V5, V6 },
    examples,
    notWritten,
    unavailableExamples,
    checks,
    libraries: {
      cli: new Map(libraryList.libraries.filter((l: { on: boolean; callable: number }) => l.on && l.callable > 0).map((l: { id: string; callable: number }) => [l.id, l.callable])),
      primer: new Map(librariesOf(context, pool).map((l) => [l.id, l.callable])),
    },
    prepareMissing: missingVocabulary(pool),
    renders,
  };
}

const sorted = (map: Map<string, string>) => [...map].sort(([a], [b]) => (a < b ? -1 : 1));

/** §1: every view agrees with V1. A failure names the view. */
function expectAgreement(views: Views): void {
  const { V1 } = views.v;
  for (const name of ["V2", "V3", "V4", "V5", "V6"] as const) {
    expect(sorted(views.v[name].callable), `${name}: callable IDs and aliases`).toEqual(sorted(V1.callable));
  }
  for (const name of ["V2", "V3", "V4", "V6"] as const) {
    expect(sorted(views.v[name].unavailable), `${name}: unavailable IDs and reasons`).toEqual(sorted(V1.unavailable));
  }
  expect([...views.v.V5.unavailable.keys()].sort(), "V5: stand-ins are the unavailable IDs").toEqual([...V1.unavailable.keys()].sort());
  expect([...views.examples.keys(), ...views.notWritten.keys()].sort(), "V7: one answer per callable ID").toEqual([...V1.callable.keys()].sort());
  for (const [id, reason] of views.notWritten) {
    const uses = /^it uses (\S+), which is not callable$/.exec(reason)?.[1];
    expect(uses !== undefined && !V1.callable.has(uses), `V7: ${id}'s example is held back only for a component that is not callable (${reason})`).toBe(true);
  }
  for (const [id, text] of views.unavailableExamples) expect(text, `V7: ${id} is answered unavailable`).toMatch(new RegExp(`\\(${id.replace(/[/@]/g, "\\$&")}\\): unavailable: `));
  for (const [id, line] of views.checks) expect(line, `V8: ${id}'s example checks`).toBe(`ok ${views.context.rev}`);
  for (const [id, kind] of views.renders) expect(kind, `V5: ${id}'s example renders`).toBe("render");
  expect(views.libraries.primer, "V9: the primer's counts are the CLI's").toEqual(views.libraries.cli);
  expect([...views.libraries.primer.values()].reduce((a, b) => a + b, 0), "V9: the counts sum to the callable count").toBe(V1.callable.size);
  const prepareIds = ["core/card@1", "core/text@1", "core/table@1"];
  expect(views.prepareMissing.length === 0, "V10: prepare is available exactly when Card, Text and Table are callable").toBe(prepareIds.every((id) => V1.callable.has(id)));
}

const callableIds = (views: Views) => [...views.v.V1.callable.keys()].sort();

// ---- row A: the states ----------------------------------------------------------------------------

describe("row A: every view agrees at each state of the 100/80 fixture", () => {
  it("A0 to A3: the import and ten off, a restart, the Table binding, a restart", async () => {
    const world = await a0();
    const at0 = await viewsOf(world);
    expectAgreement(at0);
    expect(world.genui.read().active.counts).toMatchObject({ installed: 100, callable: 80 });
    expect(callableIds(at0)).toEqual(EXPECTED_80);

    const at1 = await viewsOf(restart(world));
    expectAgreement(at1);
    expect(callableIds(at1)).toEqual(EXPECTED_80);
    expect(at1.context.rev, "A1: the rev is the same string after a restart").toBe(at0.context.rev);

    await cli(world, "genui component bind", { id: TABLE, implementation: "reports.table" });
    const at2 = await viewsOf(world);
    expectAgreement(at2);
    expect(callableIds(at2)).toEqual(EXPECTED_80);
    const table = at2.answer.callable.find((c) => c.id === TABLE)!;
    expect({ alias: table.alias, key: table.rendererKey }).toEqual({ alias: "Table", key: "reports.table" });
    expect(at2.context.rev).not.toBe(at0.context.rev);

    const at3 = await viewsOf(restart(world));
    expectAgreement(at3);
    expect(at3.answer.callable.find((c) => c.id === TABLE)!.rendererKey).toBe("reports.table");
    expect(at3.context.rev).toBe(at2.context.rev);
  });

  it("A4 and A5: a library swap to a pack of distinct IDs and back keeps the Custom choices", async () => {
    let world = await a0();
    await importFiles(world, [alt]);
    const before = await viewsOf(world);
    const swapped = await cli(world, "genui library swap", { old: "custom", new: "alt" });
    expect([...swapped.preview.lost].sort()).toEqual(idsOf(custom).slice(0, 15).sort());
    expect([...swapped.preview.gained].sort()).toEqual(idsOf(alt).sort());
    const at4 = await viewsOf(world);
    expectAgreement(at4);
    expect(callableIds(at4)).toEqual([...idsOf(core), ...idsOf(reports).slice(0, 25), ...idsOf(alt)].sort());

    await cli(world, "genui library swap", { old: "alt", new: "custom" });
    world = restart(world);
    const at5 = await viewsOf(world);
    expectAgreement(at5);
    expect(callableIds(at5)).toEqual(EXPECTED_80);
    expect(at5.v.V1.unavailable.get("custom/view-24@1"), "A5: the ten Custom choices are kept").toBe("component-off");
    expect(callableIds(at5)).toEqual(callableIds(before));
  });

  it("A6: a compatible save of the user recipe keeps its ID and alias and moves the rev", async () => {
    const world = await a0();
    const before = await viewsOf(world);
    const dir = mkdtempSync(join(tmpdir(), "gnx-agreement-"));
    dirs.push(dir);
    const descriptor = world.genui.read().catalog.contracts.get(STATUS)!.descriptor;
    writeFileSync(join(dir, "status-card.json"), JSON.stringify({
      name: "status-card",
      alias: descriptor.alias,
      purpose: descriptor.purpose,
      props: [...descriptor.props, { name: "note", type: { type: "string", maxLength: 100 }, optional: true }],
      template: { use: "core/card@1", props: { title: { input: "heading" }, children: { nodes: [{ use: "core/text@1", props: { label: { value: "Details" } } }] } } },
      examples: [{ title: "Basic", props: { heading: "Build" } }],
    }));
    expect(await cli(world, "genui component save", { file: "status-card.json" }, dir)).toMatchObject({ ok: true, changed: true });
    const after = await viewsOf(world);
    expectAgreement(after);
    expect(callableIds(after)).toEqual(EXPECTED_80);
    expect(after.v.V1.callable.get(STATUS)).toBe(before.v.V1.callable.get(STATUS));
    expect(after.context.rev).not.toBe(before.context.rev);
  });
});

describe("row A7: a dependency turned off by a pack update", () => {
  it("makes the recipe that uses it dependency-off in every view, and turning it back on restores the 80", async () => {
    const world = await a0();
    // A Core update that ships Text off by default, imported as a file: the recipe's dependency turns off.
    await importFiles(world, [{ ...core, revision: 2, components: core.components!.map((c) => (c.id === "core/text@1" ? { ...c, enabledByDefault: false } : c)) }]);
    const off = await viewsOf(world);
    expectAgreement(off);
    expect(off.v.V1.unavailable.get(STATUS)).toBe("dependency-off");
    expect(off.v.V1.unavailable.get("core/text@1")).toBe("component-off");
    expect(off.prepareMissing, "V10: prepare needs Text").toEqual(["Text (core/text@1)"]);
    expect(off.notWritten.get("core/card@1"), "V7 holds back Card's example, which uses Text").toBe("it uses core/text@1, which is not callable");
    await cli(world, "genui component enable", { ids: ["core/text@1"] });
    const on = await viewsOf(world);
    expectAgreement(on);
    expect(callableIds(on)).toEqual(EXPECTED_80);
  });
});

// ---- rows B and C: a stale session, and Source in an old reply ------------------------------------

/** One fence per library, each rooted in one of its callable aliases, written at A0. */
const REPLY = { core: 'root = Card("Status", [])', reports: 'root = ReportsView00V1("ok")', custom: 'root = CustomStatusCardV1("Build")' };
const rendered = (views: Views) => Object.fromEntries(Object.entries(REPLY).map(([lib, source]) => {
  const result = prepass(source, "closed", views.library);
  return [lib, result.kind === "render" ? "render" : result.kind === "refused" ? result.diagnostics.map((d) => d.message).join(" ") : result.kind];
}));

describe("rows B and C: an open session's rev goes stale, and an old reply shows Source where its alias went", () => {
  it("after a removal, then after a library is turned off, each step on its own", async () => {
    const world = await a0();
    const at0 = await viewsOf(world);
    expect(rendered(at0)).toEqual({ core: "render", reports: "render", custom: "render" });
    const fence = 'root = Card("Status", [a, b])\na = ReportsView00V1("ok")\nb = CustomStatusCardV1("Build")';
    expect(checkAnswer(at0.context, at0.pool, fence, at0.context.rev).text.split("\n")[0]).toBe(`ok ${at0.context.rev}`);

    // B1: the user recipe is removed.
    await cli(world, "genui component remove", { id: STATUS });
    const at1 = await viewsOf(world);
    expectAgreement(at1);
    expect(at1.context.rev).not.toBe(at0.context.rev);
    expect(checkAnswer(at1.context, at1.pool, fence, at0.context.rev).text.split("\n")[0]).toBe(`refused: stale ${at1.context.rev}`);
    const removedCheck = checkAnswer(at1.context, at1.pool, fence, at1.context.rev).text;
    expect(removedCheck).toMatch(/^diagnostics /);
    expect(removedCheck).toContain("CustomStatusCardV1");
    expect(removedCheck).not.toContain("ReportsView00V1");
    expect(at1.v.V1.callable.has(STATUS)).toBe(false);
    expect(at1.answer.unavailable.find((u) => u.id === STATUS)?.reason, "V4 names the removal").toBe("removed");
    expect(pages(at1.context, at1.pool).lines.find((line) => line.includes(`(${STATUS})`)), "V6 names the removal").toMatch(/\[unavailable: removed\]/);
    const c1 = rendered(at1);
    expect({ core: c1.core, reports: c1.reports }).toEqual({ core: "render", reports: "render" });
    expect(c1.custom).toMatch(/^CustomStatusCardV1 /);

    // B2: Reports is turned off.
    await cli(world, "genui library disable", { packs: ["reports"] });
    const at2 = await viewsOf(world);
    expectAgreement(at2);
    expect(at2.context.rev).not.toBe(at1.context.rev);
    expect(checkAnswer(at2.context, at2.pool, fence, at1.context.rev).text.split("\n")[0]).toBe(`refused: stale ${at2.context.rev}`);
    expect(checkAnswer(at2.context, at2.pool, fence, at2.context.rev).text).toContain("ReportsView00V1");
    expect(at2.v.V1.unavailable.get("reports/view-00@1")).toBe("pack-off");
    expect(at2.unavailableExamples.get("reports/view-00@1")).toBe(
      `ok ${at2.context.rev}\n\nReportsView00V1 (reports/view-00@1): unavailable: ReportsView00V1 is unavailable because the reports library is turned off. To turn on the library, use \`bb genui-next genui library enable reports\`. Did you mean CoreView03V1, CoreView04V1 or CoreView05V1?`,
    );
    const c2 = rendered(at2);
    expect(c2.core).toBe("render");
    expect(c2.reports).toMatch(/^ReportsView00V1 /);

    // The restore: Reports on again, and the recipe saved back under its ID and alias.
    await cli(world, "genui library enable", { packs: ["reports"] });
    const dir = mkdtempSync(join(tmpdir(), "gnx-agreement-"));
    dirs.push(dir);
    const original = custom.components!.find((c) => c.id === STATUS)!;
    writeFileSync(join(dir, "status-card.json"), JSON.stringify({
      name: "status-card",
      alias: at0.v.V1.callable.get(STATUS),
      purpose: "Show a status.",
      props: original.props,
      template: { use: "core/card@1", props: { title: { input: "heading" }, children: { nodes: [{ use: "core/text@1", props: { label: { value: "Details" } } }] } } },
      examples: [{ title: "Basic", props: { heading: "Build" } }],
    }));
    await cli(world, "genui component save", { file: "status-card.json" }, dir);
    const at3 = await viewsOf(world);
    expectAgreement(at3);
    expect(callableIds(at3)).toEqual(EXPECTED_80);
    expect(rendered(at3)).toEqual({ core: "render", reports: "render", custom: "render" });
  });

  it("pins V7's whole answer for a component turned off", async () => {
    const at0 = await viewsOf(await a0());
    expect(at0.unavailableExamples.get("reports/view-25@1")).toBe(
      `ok ${at0.context.rev}\n\nReportsView25V1 (reports/view-25@1): unavailable: ReportsView25V1 is turned off. Did you mean ReportsView05V1, ReportsView15V1 or ReportsView20V1?`,
    );
  });
});

// ---- controls: what the shipped views give the fixture --------------------------------------------

describe("controls: the stub views are why the synthetic keys draw, and a missing view still shows", () => {
  it("V5 with one key's view missing makes that alias a stand-in, while V1, V4 and V6 still call it", async () => {
    const world = await a0();
    const views = new Set([...env.nativeRenderers].filter((key) => key !== "core.view-03"));
    const library = buildFenceLibrary((await viewsOf(world)).answer, "k", stubViews(views));
    expect(library.callable.has("CoreView03V1")).toBe(false);
    expect(library.unavailable.has("CoreView03V1")).toBe(true);
    expect(prepass('root = CoreView03V1("x")', "closed", library).kind).toBe("refused");
    const full = await viewsOf(world);
    expect(full.v.V1.callable.has("core/view-03@1") && full.v.V4.callable.has("core/view-03@1") && full.v.V6.callable.has("core/view-03@1")).toBe(true);
  });

  it("the registered genui_catalog handler, on the shipped views, names the synthetic keys renderer-missing and keeps Card callable", async () => {
    const world = await a0();
    // The plugin's own registration over this world: registerAgent on a fake host, the policy allowing the project.
    const host = createFakePluginHost({
      pluginId: "genui-next",
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) => ({ id: threadId, projectId: "p", parentThreadId: null, originKind: null, originPluginId: null }),
          getPluginMetadata: async () => ({}),
        },
      } as never,
    });
    hosts.push(host);
    expect(updatePolicy(world.db, readPolicy(world.db).revision, { enabled: true })).toMatchObject({ ok: true });
    expect(updatePolicy(world.db, readPolicy(world.db).revision, { project: "p", on: true })).toMatchObject({ ok: true });
    registerAgent(host.bb, { db: world.db, read: () => world.genui.read(), issues: () => [] });
    const result: unknown = await host.harness.behavior.callAgentTool("genui_catalog", {}, { threadId: "t1", projectId: "p" });
    // A plain answer comes back as text, a refusal as a content envelope.
    const text = typeof result === "string" ? result : (result as { content: Array<{ text: string }> }).content[0]!.text;
    const lines = text.split("\n");
    expect(lines[0]).toMatch(/^ok /);
    expect(lines.find((line) => line.startsWith("Card (core/card@1)"))).not.toMatch(/unavailable/);
    expect(lines.find((line) => line.startsWith("CoreView03V1 (core/view-03@1)"))).toMatch(/\[unavailable: renderer-missing\]/);
  });
});

// ---- row D: budgets at A0 -------------------------------------------------------------------------

describe("row D: the budgets at the 100/80 state", () => {
  it("keeps the standing cost with all four tools under the target and the cap, and the answer under its bound", async () => {
    const at0 = await viewsOf(await a0());
    const tools = genuiAgentTools({ read: () => { throw new Error("unused"); }, issues: () => [], eligible: () => true, reports: NO_REPORTS });
    expect(Object.keys(tools)).toEqual(["catalog", "examples", "check", "prepare"]);
    const cost = standingCost(tools, contributedSection(at0.context, at0.pool));
    expect(cost.tokens).toBeLessThan(5_000);
    expect(cost.pessimistic).toBeLessThan(6_432);
    expect(Buffer.byteLength(JSON.stringify(at0.answer))).toBeLessThan(ACTIVE_SET_MAX_BYTES);
  });
});

// The small real state: the built-in Core and Interactive, with the shipped Reports pack and
// Custom summary brought in through the CLI as a person would (packs/README.md).
describe("row D: the budgets at the small real state", () => {
  let server: ReportServer | null = null;
  afterEach(async () => {
    await server?.dispose();
    server = null;
  });

  it("keeps the plugin's own estimate with all four tools under the target and the cap", async () => {
    server = await reportServer();
    await server.install();
    const answer = await server.answer();
    const callable = [...answer.callable, ...answer.recipes].map((c) => c.id).sort();
    expect(callable).toEqual([
      "core/card@1", "core/stack@1", "core/table@1", "core/text@1", SUMMARY,
      "interactive/button@1", "interactive/metric@1", "interactive/slider@1", "reports/test-counts@1", "reports/test-table@1",
    ]);
    expect(answer.unavailable).toEqual([]);
    const { estimate } = await server.rpc<{ estimate: { chars: number; tokens: number } }>("genui.agent.get");
    expect(estimate.tokens).toBeLessThan(5_000);
    expect(Math.ceil(estimate.chars / 3)).toBeLessThan(6_432);
    expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThan(ACTIVE_SET_MAX_BYTES);
  });
});

// The written examples come from the pool the context gives, as genui_examples writes them.
it("V7's examples are what writeExample gives for each callable descriptor", async () => {
  const at0 = await viewsOf(await a0());
  const lookup = callableLookup(at0.pool);
  for (const entry of at0.pool.filter((e) => e.kind === "callable")) {
    const written = writeExample(entry.descriptor, entry.descriptor.examples[0]!, lookup);
    if (written.ok) expect(at0.examples.get(entry.id), entry.id).toBe(written.source);
  }
});
