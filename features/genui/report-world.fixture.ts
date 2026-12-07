// The shipped Reports pack and Custom Tests summary through the whole plugin
// on a fake host: the production CLI, RPCs and agent tools, a thread whose
// storage holds the Tests fixture, and a restart over the same database.
// The reply is written from `genui_prepare`'s answer the way an agent would:
// the counts from its second line, the rows from its `rows = ` line.
// Test only.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../../server";
import type { ActiveSetAnswer } from "./active-answer";
import type { CustomDefinition } from "./custom";
import type { PackInput } from "./schema";

/** The repo root: the CLI's working directory for the shipped files. */
// Paths from the module's own file, never `new URL`: under jsdom the global URL is jsdom's, which node:fs refuses.
const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, "../../");
const read = (path: string) => JSON.parse(readFileSync(join(REPO_ROOT, path), "utf8")) as unknown;
export const REPORTS_FILE = "packs/reports.json";
export const SUMMARY_FILE = "packs/tests-summary.json";
export const reportsPack = () => read(REPORTS_FILE) as PackInput & { components: NonNullable<PackInput["components"]> };
export const summaryDefinition = () => read(SUMMARY_FILE) as CustomDefinition & { props: NonNullable<CustomDefinition["props"]> };

export const SUMMARY = "custom/tests-summary@1";
export const COUNTS = "reports/test-counts@1";
export const TABLE = "reports/test-table@1";
const FIXTURE = readFileSync(join(HERE, "reports/tests.fixture.json"), "utf8");
const STORAGE = "/bb/threads/t1";
export const REPORT_PATH = "$BB_THREAD_STORAGE/reports/vitest.json";

// --- The edits the tests make, as definitions and packs.

type Template = { use: string; props: Record<string, unknown> };
const children = (d: CustomDefinition) => ((d.template as Template).props.children as { nodes: Template[] }).nodes;

/** R2, compatible: the Button's label literal, and a trailing optional `layout` for the details stack. */
export function revisedSummary(): CustomDefinition {
  const d = summaryDefinition();
  const nodes = children(d);
  nodes[1]!.props.direction = { input: "layout" };
  nodes[2]!.props.label = { value: "Ask for a rerun of the failures" };
  d.props.push({ name: "layout", type: { type: "enum", values: ["vertical", "horizontal"] }, optional: true });
  return d;
}
/** Breaking under the same ID: `failed` becomes a string. */
export function breakingSummary(): CustomDefinition {
  const d = summaryDefinition();
  d.props[1] = { ...d.props[1]!, type: { type: "string", maxLength: 20 } };
  children(d)[0]!.use = "core/text@1";
  children(d)[0]!.props = { value: { input: "failed" } };
  d.examples = d.examples.map((e) => ({ ...e, props: { ...e.props, failed: String(e.props.failed) } }));
  return d;
}
/** The breaking change under a new major that keeps the old alias: never allowed. */
export const reusedAlias = (): CustomDefinition => ({ ...breakingSummary(), major: 2 });
/** The breaking change under a new major and alias. */
export const majorTwo = (): CustomDefinition => ({ ...breakingSummary(), major: 2, alias: "CustomTestsSummaryV2" });
/** `details` optional, forwarded into the Stack's required children: the catalog refuses it. */
export function optionalDetails(): CustomDefinition {
  const d = summaryDefinition();
  d.props[4] = { ...d.props[4]!, optional: true };
  return d;
}
/** Reports revision 2, compatible: a trailing optional footer slot on the table. */
export function reportsTwo(): PackInput {
  const p = reportsPack();
  const table = p.components[1]!;
  return {
    ...p,
    version: "1.1.0",
    revision: 2,
    components: [
      p.components[0]!,
      {
        ...table,
        props: [...table.props, { name: "footer", type: { type: "slot", multiple: false }, optional: true }],
        implementation: {
          ...(table.implementation as Extract<typeof table.implementation, { kind: "recipe" }>),
          version: "1.1.0",
          template: { use: "core/table@1", props: { ...(table.implementation as { template: Template }).template.props, footer: { input: "footer" } } } as never,
        },
      },
    ],
  };
}
/** Reports revision 2 that swaps the table's two props: breaking under the same ID. */
export function reportsReordered(): PackInput {
  const p = reportsTwo();
  const table = p.components![1]!;
  return { ...p, components: [p.components![0]!, { ...table, props: [table.props[1]!, table.props[0]!, table.props[2]!] }] };
}

// --- The prepared reply.

export interface Prepared {
  counts: { failed: number; passed: number; skipped: number; total: number };
  caption: string;
  source: string;
  rowsLine: string;
  rows: string[][];
}

/** Reads `genui_prepare`'s ok answer as the design's stub does: line 2's counts, the caption and Source, and `rows = `. */
export function liftPrepared(text: string): Prepared {
  const lines = text.split("\n");
  const head = /^tests (.*) \((\d+)\)(?:, at least)?; \d+ rows inline$/.exec(lines[1] ?? "");
  if (!lines[0]?.startsWith("ok ") || head === null) throw new Error(`not a prepared answer: ${text.slice(0, 200)}`);
  const count = (word: string) => Number(new RegExp(`(\\d+) ${word}`).exec(head[1]!)?.[1] ?? 0);
  const rowsLine = lines.find((line) => line.startsWith("rows = "));
  const table = lines.find((line) => /^n\d+ = CoreTableV1\(/.test(line));
  const caption = table === undefined ? null : /, rows, ("(?:[^"\\]|\\.)*"), n\d+\)$/.exec(table)?.[1];
  if (rowsLine === undefined || caption == null) throw new Error("the prepared block has no rows statement or caption");
  return {
    counts: { failed: count("failed"), passed: count("passed"), skipped: count("skipped"), total: Number(head[2]) },
    caption: JSON.parse(caption) as string,
    source: lines[2]!,
    rowsLine,
    rows: JSON.parse(rowsLine.slice("rows = ".length)) as string[][],
  };
}

/** The mixed-pack reply: Custom at the root, a handwritten Reports table and Core text in its slot. */
export function mixedReply(p: Prepared, alias = "CustomTestsSummaryV1"): string {
  const { failed, passed, skipped } = p.counts;
  return [
    `root = ${alias}("Tests", ${failed}, ${passed}, ${skipped}, [table, source], ${JSON.stringify(`Please rerun the ${failed} failing tests.`)})`,
    `table = ReportsTestTableV1(rows, ${JSON.stringify(p.caption)})`,
    `source = CoreTextV1(${JSON.stringify(p.source)})`,
    p.rowsLine,
  ].join("\n");
}

// --- The plugin on a fake host.

export interface CliResult {
  exitCode: number;
  value: Record<string, unknown> | null;
  stderr: string;
}

export async function reportServer() {
  const scratch = mkdtempSync(join(tmpdir(), "gnx-reports-"));
  const files: Record<string, string> = { [`h-store:${STORAGE}/reports/vitest.json`]: FIXTURE };
  const sdk = {
    threads: {
      get: async ({ threadId }: { threadId: string }) => ({ id: threadId, projectId: "p", parentThreadId: null, originKind: null, originPluginId: null }),
      getPluginMetadata: async () => ({}),
      storageLocation: async () => ({ hostId: "h-store", storageRootPath: STORAGE }),
    },
    files: {
      read: async ({ hostId, path }: { hostId?: string; path: string }) => {
        const content = files[`${hostId}:${path}`];
        if (content === undefined) throw Object.assign(new Error("Path does not exist"), { code: "ENOENT", body: { code: "ENOENT", message: `Path does not exist: ${path}` } });
        return { content, contentEncoding: "utf8", sizeBytes: Buffer.byteLength(content), sha256: "x", path };
      },
    },
    plugins: { list: async () => ({ plugins: [] }) },
    projects: { list: async () => [{ id: "p", name: "Payroll" }] },
  };
  let host = createFakePluginHost({ pluginId: "genui-next", sdk: sdk as never });
  await plugin(host.bb);

  const cliIn = async (cwd: string, argv: string[]): Promise<CliResult> => {
    const result = await host.harness.behavior.runCli(["genui", ...argv, "--json"], { cwd });
    let value: Record<string, unknown> | null = null;
    try {
      value = JSON.parse(result.stdout) as Record<string, unknown>;
    } catch {}
    return { exitCode: result.exitCode, value, stderr: result.stderr };
  };
  /** Writes `value` as `name` in a scratch directory and runs `argv` (ending in that name) there. */
  const cliWith = async (name: string, value: unknown, ...argv: string[]) => {
    writeFileSync(join(scratch, name), JSON.stringify(value, null, 2));
    return cliIn(scratch, [...argv, name]);
  };
  const server = {
    cli: (...argv: string[]) => cliIn(REPO_ROOT, argv),
    cliWith,
    rpc: <T = unknown>(method: string, input: unknown = null) => host.harness.behavior.callRpc(method, input) as Promise<T>,
    tool: async (name: string, input: unknown) => {
      const result = (await host.harness.behavior.callAgentTool(name, input, { threadId: "t1", projectId: "p" })) as string | { content: Array<{ text: string }> };
      return typeof result === "string" ? result : result.content.map((c) => c.text).join("\n");
    },
    /** The active set, as JSON over the RPC: what the app admits. */
    answer: async () => JSON.parse(JSON.stringify(await server.rpc("genui.activeSet"))) as ActiveSetAnswer,
    /** A restart: the plugin loaded again over the same database. */
    restart: async () => {
      host = await host.harness.lifecycle.reload(plugin);
    },
    /** Imports Reports, saves the summary, turns both libraries on and allows the project, through the CLI, as a person would. */
    install: async () => {
      for (const argv of [["library", "import", REPORTS_FILE], ["component", "save", SUMMARY_FILE], ["library", "enable", "reports", "custom"], ["enable", "--project", "p"]]) {
        const ran = await server.cli(...argv);
        if (ran.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${ran.stderr}`);
      }
    },
    /** `genui_prepare` on the thread's Tests fixture (the project is allowed by `install`). */
    prepare: () => server.tool("genui_prepare", { kind: "tests", path: REPORT_PATH }),
    dispose: async () => {
      await host.harness.lifecycle.dispose();
      rmSync(scratch, { recursive: true, force: true });
    },
  };
  return server;
}
export type ReportServer = Awaited<ReturnType<typeof reportServer>>;
