// The shipped Reports pack and Custom Tests summary through the production
// CLI, RPCs and agent tools of the whole plugin on a fake host: import, save,
// the compatible and breaking edits, removal, a restart, and every consumer
// agreeing on the exact callable IDs. The reply is written from the Tests
// fixture's prepared rows.
import { afterEach, describe, expect, it } from "vitest";
import { COLUMNS, ROW_LIMITS } from "./reports/rows";
import {
  breakingSummary,
  COUNTS,
  liftPrepared,
  majorTwo,
  mixedReply,
  optionalDetails,
  reportServer,
  reportsPack,
  reportsReordered,
  reportsTwo,
  reusedAlias,
  revisedSummary,
  SUMMARY,
  summaryDefinition,
  TABLE,
  type ReportServer,
} from "./report-world.fixture";

const servers: ReportServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.dispose()));
});
async function started(install = true) {
  const server = await reportServer();
  servers.push(server);
  if (install) await server.install();
  return server;
}

/** The callable IDs each consumer reports, sorted. */
async function consumers(server: ReportServer) {
  const sorted = (ids: Iterable<string>) => [...ids].sort();
  const answer = await server.answer();
  const listed = await server.cli("component", "list", "--callable");
  const manager = await server.rpc<{ components: Array<{ id: string; status: string }> }>("genui.manager");
  const catalog: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    pages += 1;
    // Three to a page, so the IDs span pages and each next cursor is followed.
    const page = await server.tool("genui_catalog", cursor === undefined ? { query: "", limit: 3 } : { cursor });
    catalog.push(...[...page.matchAll(/^(?:- )?\S+ \(([a-z][a-z0-9.-]*\/[a-z0-9-]+@\d+)\)/gm)].map((m) => m[1]!));
    cursor = /^next: (\S+)$/m.exec(page)?.[1];
  } while (cursor !== undefined);
  return {
    answer: sorted([...answer.callable, ...answer.recipes].map((c) => c.id)),
    cli: sorted((listed.value!.components as Array<{ id: string }>).map((c) => c.id)),
    manager: sorted(manager.components.filter((c) => c.status === "callable").map((c) => c.id)),
    catalog: sorted(catalog),
    pages,
  };
}

describe("the shipped Reports pack and Tests summary", () => {
  it("fixes the Tests report's columns and row bounds, so every prepared row fits", () => {
    const table = reportsPack().components.find((c) => c.id === TABLE)!;
    const template = (table.implementation as { template: { props: Record<string, { value?: unknown }> } }).template;
    expect(template.props.columns!.value).toEqual([...COLUMNS]);
    expect(table.props[0]!.type).toEqual({ type: "array", items: { type: "array", items: { type: "string", maxLength: 200 }, maxItems: COLUMNS.length }, maxItems: ROW_LIMITS.rows });
  });

  it("imports Reports and saves the summary through the CLI, and every consumer lists the same callable IDs, after a restart too", async () => {
    const server = await started();
    const expected = ["core/card@1", "core/stack@1", "core/table@1", "core/text@1", COUNTS, TABLE, SUMMARY, "interactive/button@1", "interactive/metric@1", "interactive/slider@1"].sort();
    const before = await consumers(server);
    expect(before).toEqual({ answer: expected, cli: expected, manager: expected, catalog: expected, pages: Math.ceil(expected.length / 3) });
    const revision = (await server.answer()).catalogRev;

    await server.restart();
    expect(await consumers(server)).toEqual(before);
    expect((await server.answer()).catalogRev).toBe(revision);
  });

  it("writes and checks each new component's own examples", async () => {
    const server = await started();
    const text = await server.tool("genui_examples", { ids: [COUNTS, TABLE, SUMMARY] });
    expect(text).toMatch(/^ok /);
    for (const alias of ["ReportsTestCountsV1", "ReportsTestTableV1", "CustomTestsSummaryV1"]) expect(text).toContain(`root = ${alias}(`);
  });

  it("writes the mixed reply from the prepared rows, and genui_check passes it at the current rev", async () => {
    const server = await started();
    const prepared = liftPrepared(await server.prepare());
    expect(prepared.counts).toEqual({ failed: 4, passed: 32, skipped: 2, total: 38 });
    expect(prepared.rows).toHaveLength(38);
    expect(prepared.rows.every((row) => row.length === COLUMNS.length)).toBe(true);
    const rev = (await server.prepare()).split("\n")[0]!.slice(3);
    const checked = await server.tool("genui_check", { source: mixedReply(prepared), rev });
    expect(checked.split("\n")).toEqual([`ok ${rev}`, "root: CustomTestsSummaryV1", "uses: CoreTextV1, CustomTestsSummaryV1, ReportsTestTableV1"]);
  });
});

describe("editing the summary", () => {
  it("saves a compatible revision under the same ID and alias, as definition revision 2", async () => {
    const server = await started();
    const saved = await server.cliWith("summary-r2.json", revisedSummary(), "component", "save");
    expect(saved.value).toMatchObject({ ok: true, changed: true, contractId: SUMMARY, definitionRevision: 2, preview: { added: [], updated: [SUMMARY] } });
    const recipe = (await server.answer()).recipes.find((r) => r.id === SUMMARY)!;
    expect(recipe.alias).toBe("CustomTestsSummaryV1");
    expect(recipe.signature.params.map((p) => p.name)).toEqual(["title", "failed", "passed", "skipped", "details", "rerun", "layout"]);
  });

  it.each([
    ["a breaking change under the same ID", "summary-breaking.json", breakingSummary, "incompatible-change"],
    ["a new major that keeps the old alias", "summary-alias.json", reusedAlias, "duplicate-alias"],
    ["an optional details slot forwarded into the Stack's required children", "summary-optional.json", optionalDetails, "invalid-recipe"],
  ])("refuses %s, committing nothing", async (_, name, definition, code) => {
    const server = await started();
    const before = (await server.answer()).catalogRev;
    const refused = await server.cliWith(name, definition(), "component", "save");
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(`- ${code} at `);
    if (code === "duplicate-alias") expect(refused.stderr).toContain("Alias CustomTestsSummaryV1 is declared more than once");
    expect((await server.answer()).catalogRev).toBe(before);
    expect((await server.answer()).recipes.find((r) => r.id === SUMMARY)!.signature.params[1]!.type).toMatchObject({ type: "number" });
  });

  it("saves the breaking change as a new major and alias, leaving the first installed", async () => {
    const server = await started();
    const saved = await server.cliWith("summary-v2.json", majorTwo(), "component", "save");
    expect(saved.value).toMatchObject({ ok: true, contractId: "custom/tests-summary@2", definitionRevision: 1 });
    const recipes = (await server.answer()).recipes.map((r) => [r.id, r.alias]);
    expect(recipes).toEqual(expect.arrayContaining([[SUMMARY, "CustomTestsSummaryV1"], ["custom/tests-summary@2", "CustomTestsSummaryV2"]]));
  });

  it("never lets the removed summary's alias name its new major", async () => {
    const server = await started();
    expect((await server.cli("component", "remove", SUMMARY)).exitCode).toBe(0);
    const refused = await server.cliWith("summary-alias.json", reusedAlias(), "component", "save");
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("- alias-rebound at ");
    expect(refused.stderr).toContain(`Alias CustomTestsSummaryV1 has named ${SUMMARY}`);
  });

  it("removes the summary and restores it unchanged from its definition file", async () => {
    const server = await started();
    expect((await server.cli("component", "remove", SUMMARY)).exitCode).toBe(0);
    expect((await server.answer()).recipes.map((r) => r.id)).not.toContain(SUMMARY);
    expect((await server.answer()).unavailable.find((u) => u.id === SUMMARY)).toMatchObject({ reason: "removed", alias: "CustomTestsSummaryV1" });
    const again = await server.cli("component", "save", "packs/tests-summary.json");
    expect(again.value).toMatchObject({ ok: true, contractId: SUMMARY, definitionRevision: 1 });
    expect((await server.answer()).recipes.map((r) => r.id)).toContain(SUMMARY);
    expect(summaryDefinition().alias).toBe("CustomTestsSummaryV1");
  });

  it("saves a removed summary back only compatibly with its last revision: not the first file after revision 2", async () => {
    const server = await started();
    await server.cliWith("summary-r2.json", revisedSummary(), "component", "save");
    expect((await server.cli("component", "remove", SUMMARY)).exitCode).toBe(0);
    const before = (await server.answer()).catalogRev;
    const first = await server.cli("component", "save", "packs/tests-summary.json");
    expect(first.exitCode).toBe(1);
    expect(first.stderr).toContain("- incompatible-change at ");
    expect(first.stderr).toContain("prop layout was removed");
    expect((await server.answer()).catalogRev).toBe(before);
    const back = await server.cliWith("summary-r2.json", revisedSummary(), "component", "save");
    expect(back.value).toMatchObject({ ok: true, contractId: SUMMARY });
    expect((await server.answer()).recipes.find((r) => r.id === SUMMARY)!.signature.params.map((p) => p.name)).toContain("layout");
  });
});

describe("revising and removing Reports", () => {
  it("imports a compatible revision 2, and refuses one that reorders the table's props", async () => {
    const server = await started();
    const refused = await server.cliWith("reports-reordered.json", reportsReordered(), "library", "import");
    expect(refused.exitCode).toBe(1);
    const two = await server.cliWith("reports-2.json", reportsTwo(), "library", "import");
    expect(two.value).toMatchObject({ outcome: { ok: true, changed: true, preview: { added: [], removed: [], updated: [TABLE], packs: [{ id: "reports", from: 1, to: 2 }] } } });
    expect((await server.answer()).recipes.find((r) => r.id === TABLE)!.signature.params.map((p) => p.name)).toEqual(["rows", "caption", "footer"]);
  });

  it("refuses to remove Reports while the summary uses it, naming the dependants, and removes it once they are gone", async () => {
    const server = await started();
    await server.cliWith("summary-v2.json", majorTwo(), "component", "save");
    const refused = await server.cli("library", "remove", "reports");
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(SUMMARY);
    expect((await server.answer()).recipes.map((r) => r.id)).toContain(COUNTS);
    for (const id of [SUMMARY, "custom/tests-summary@2"]) expect((await server.cli("component", "remove", id)).exitCode).toBe(0);
    expect((await server.cli("library", "remove", "reports")).exitCode).toBe(0);
    const answer = await server.answer();
    expect(answer.unavailable.filter((u) => u.reason === "removed").map((u) => u.id).sort()).toEqual([COUNTS, TABLE, SUMMARY, "custom/tests-summary@2"].sort());
  });
});
