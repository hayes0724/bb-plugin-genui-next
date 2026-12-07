// The tools as a provider calls them: through the SDK's fake host, arguments
// parsed by the registered zod schemas, the gate checked and one read made on
// every call. `genui_prepare` reads reports through a fake report host over a
// temp directory standing for the thread's storage (reports/host.fixture.ts).
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeReportHost, NO_REPORTS } from "../reports/host.fixture";
import { componentPath, DEFAULT_LIBRARIES } from "../paths";
import { agentContextOf } from "./context";
import { viewOf, withBuiltins } from "./scenarios.fixture";
import { encodeCursor } from "./search";
import { bytesOf, TOOL_TEXT_MAX } from "./text";
import { genuiAgentTools, type GenuiToolDeps } from "./tools";

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A thread storage root holding the Tests fixture at reports/vitest.json. */
function threadStorage(): string {
  const dir = mkdtempSync(join(tmpdir(), "gnx-tools-"));
  dirs.push(dir);
  mkdirSync(join(dir, "reports"));
  copyFileSync(new URL("../reports/tests.fixture.json", import.meta.url), join(dir, "reports", "vitest.json"));
  return dir;
}

function setUp(options: { values?: Record<string, unknown>; eligible?: GenuiToolDeps["eligible"] } = {}) {
  let source = viewOf(withBuiltins(), DEFAULT_LIBRARIES, options.values ?? {}).source;
  const read = vi.fn(() => source);
  const eligible = vi.fn(options.eligible ?? (() => true));
  const host = createFakePluginHost({ pluginId: "genui-next" });
  hosts.push(host);
  const reports = fakeReportHost({ storage: { hostId: "host-s", rootPath: threadStorage() } });
  const tools = genuiAgentTools({ read, issues: () => [], eligible, reports: reports.host });
  host.bb.agents.registerTool(tools.catalog);
  host.bb.agents.registerTool(tools.examples);
  host.bb.agents.registerTool(tools.check);
  host.bb.agents.registerTool(tools.prepare);
  const call = (name: string, input: unknown, signal?: AbortSignal) => host.harness.behavior.callAgentTool(name, input, signal === undefined ? undefined : { signal });
  const rev = () => agentContextOf(source, []).rev;
  return { host, read, eligible, call, rev, reads: reports.reads, setValues: (values: Record<string, unknown>) => (source = viewOf(withBuiltins(), DEFAULT_LIBRARIES, values).source) };
}

const textOf = (result: unknown) => (typeof result === "string" ? result : (result as { content: Array<{ text: string }> }).content[0]!.text);

describe("the genui agent tools", () => {
  it("are four tools with fixed names", () => {
    const tools = genuiAgentTools({ read: () => { throw new Error("unused"); }, issues: () => [], eligible: () => true, reports: NO_REPORTS });
    expect([tools.catalog.name, tools.examples.name, tools.check.name, tools.prepare.name]).toEqual(["genui_catalog", "genui_examples", "genui_check", "genui_prepare"]);
    for (const tool of Object.values(tools)) expect(tool.description).toContain("grants nothing");
  });

  it("answer a lookup, examples and a clean check as plain text", async () => {
    const { call, rev } = setUp();
    const page = await call("genui_catalog", { query: "core" });
    expect(typeof page).toBe("string");
    expect(textOf(page).split("\n")[0]).toBe(`ok ${rev()}`);
    expect(textOf(await call("genui_catalog", { exact: "CoreCardV1" }))).toContain("\nsignature: CoreCardV1(title: string, children?: Component[])");
    expect(textOf(await call("genui_examples", { ids: ["CoreTextV1"] }))).toContain('\nroot = CoreTextV1("Hello.")');
    expect(await call("genui_check", { source: 'root = CoreTextV1("x")', rev: rev() })).toBe(`ok ${rev()}\nroot: CoreTextV1\nuses: CoreTextV1`);
  });

  it("answer a check with problems as plain text, not an error", async () => {
    const { call, rev } = setUp();
    const result = await call("genui_check", { source: "root = Nope()", rev: rev() });
    expect(typeof result).toBe("string");
    expect(textOf(result).startsWith(`diagnostics ${rev()} 1\n`)).toBe(true);
  });

  it("refuse as an error result: stale, bad cursor, stale cursor, unknown", async () => {
    const { call, rev, setValues } = setUp();
    const old = rev();
    setValues({ [componentPath("core/stack@1")]: false });
    const stale = await call("genui_check", { source: 'root = CoreTextV1("x")', rev: old });
    expect(stale).toEqual({ content: [{ type: "text", text: expect.stringMatching(new RegExp(`^refused: stale ${rev().replace(".", "\\.")}\n`)) }], isError: true });
    expect(textOf(await call("genui_catalog", { cursor: "zz" }))).toMatch(/^refused: bad-cursor\n/);
    const staleCursor = await call("genui_catalog", { cursor: encodeCursor({ k: "0".repeat(16), q: "", o: 1, n: 1 }) });
    expect(staleCursor).toMatchObject({ isError: true });
    expect(textOf(staleCursor).split("\n")[0]).toBe(`refused: stale-cursor ${rev()}`);
    expect(await call("genui_catalog", { exact: "Nope" })).toEqual({ content: [{ type: "text", text: "refused: unknown Nope\nNope: unknown." }], isError: true });
    expect(await call("genui_examples", { ids: ["Nope"] })).toMatchObject({ isError: true });
  });

  it("check the gate on every call, before reading", async () => {
    let allowed = false;
    const { call, read, eligible, rev, reads } = setUp({ eligible: () => allowed });
    for (const [name, input] of [
      ["genui_catalog", {}],
      ["genui_examples", { ids: ["CoreTextV1"] }],
      ["genui_check", { source: "", rev: "1.x" }],
      ["genui_prepare", { kind: "tests", path: "$BB_THREAD_STORAGE/reports/vitest.json" }],
    ] as const) {
      expect(await call(name, input)).toEqual({ content: [{ type: "text", text: "refused: not-eligible\nGenerative UI tools are not available in this thread." }], isError: true });
    }
    expect(read).not.toHaveBeenCalled();
    expect(reads).toEqual([]);
    allowed = true;
    expect(textOf(await call("genui_check", { source: 'root = CoreTextV1("x")', rev: rev() })).split("\n")[0]).toBe(`ok ${rev()}`);
    expect(eligible).toHaveBeenCalledTimes(5);
    expect(eligible.mock.calls[0]![0]).toMatchObject({ threadId: "thread-test", projectId: "project-test" });
  });

  it("read the genui service exactly once per call", async () => {
    const { call, read, rev } = setUp();
    const calls: Array<[string, unknown]> = [
      ["genui_catalog", { query: "core", limit: 1 }],
      ["genui_catalog", { exact: "CoreCardV1" }],
      ["genui_examples", { ids: ["CoreCardV1", "CoreTextV1", "Nope"] }],
      ["genui_check", { source: 'root = CoreTextV1("x")', rev: rev() }],
      ["genui_check", { source: "root = Nope()", rev: rev() }],
      ["genui_prepare", { kind: "tests", path: "$BB_THREAD_STORAGE/reports/vitest.json" }],
      ["genui_prepare", { kind: "tests", path: "$BB_THREAD_STORAGE/reports/none.json" }],
    ];
    for (const [name, input] of calls) {
      read.mockClear();
      await call(name, input);
      expect(read, name).toHaveBeenCalledTimes(1);
    }
  });

  it("take each parameter at its bound and refuse it one past", async () => {
    const { call, rev } = setUp();
    const at = async (name: string, input: unknown) => {
      const result = await call(name, input);
      expect(bytesOf(textOf(result))).toBeLessThanOrEqual(TOOL_TEXT_MAX);
      return result;
    };
    const past = (name: string, input: unknown) => expect(call(name, input)).rejects.toThrow();
    await at("genui_catalog", { query: "q".repeat(200), limit: 25 });
    await past("genui_catalog", { query: "q".repeat(201) });
    await past("genui_catalog", { limit: 26 });
    await past("genui_catalog", { limit: 0 });
    await at("genui_catalog", { cursor: "A".repeat(2_048) });
    await past("genui_catalog", { cursor: "A".repeat(2_049) });
    await at("genui_catalog", { exact: "E".repeat(120) });
    await past("genui_catalog", { exact: "E".repeat(121) });
    await past("genui_catalog", { other: 1 });
    await at("genui_examples", { ids: ["a", "b", "c", "d", "e"], max: 4 });
    await past("genui_examples", { ids: ["a", "b", "c", "d", "e", "f"] });
    await past("genui_examples", { ids: [] });
    await past("genui_examples", { ids: ["a"], max: 5 });
    await at("genui_check", { source: "x".repeat(32_768), rev: "r".repeat(64) });
    await past("genui_check", { source: "x".repeat(32_769), rev: rev() });
    await past("genui_check", { source: "", rev: "r".repeat(65) });
    await at("genui_prepare", { kind: "tests", path: `$BB_THREAD_STORAGE/${"p".repeat(1_024 - 19)}` });
    await past("genui_prepare", { kind: "tests", path: `$BB_THREAD_STORAGE/${"p".repeat(1_024 - 18)}` });
    await past("genui_prepare", { kind: "tests", path: "" });
    await past("genui_prepare", { kind: "junit", path: "r.xml" });
    await past("genui_prepare", { path: "r.json" });
    await past("genui_prepare", { kind: "tests", path: "r.json", other: 1 });
  });
});

describe("genui_prepare", () => {
  const path = "$BB_THREAD_STORAGE/reports/vitest.json";

  it("answers a report in thread storage with a block holding its rows, as plain text", async () => {
    const { call, rev, reads } = setUp();
    const result = await call("genui_prepare", { kind: "tests", path });
    expect(typeof result).toBe("string");
    const lines = textOf(result).split("\n");
    expect(lines.slice(0, 3)).toEqual([`ok ${rev()}`, "tests 4 failed, 32 passed, 2 skipped (38); 38 rows inline", "Source: thread storage reports/vitest.json"]);
    expect(lines[4]).toBe('root = CoreCardV1("Tests", [n1, n2])');
    expect(bytesOf(textOf(result))).toBeLessThanOrEqual(TOOL_TEXT_MAX);
    expect(reads).toHaveLength(1);
    // The rows' paths are shown inside the report's folder: the fixture's /work/acme is no root here.
    expect(textOf(result)).toContain('"src/invoice.test.ts:33"');
  });

  it("answers a report that cannot be shown with its reason, not as an error", async () => {
    const { call, rev } = setUp();
    const missing = await call("genui_prepare", { kind: "tests", path: "$BB_THREAD_STORAGE/reports/none.json" });
    expect(typeof missing).toBe("string");
    expect(textOf(missing).split("\n").slice(0, 2)).toEqual([`unavailable ${rev()} not-found`, "Source: thread storage reports/none.json"]);
    expect(textOf(await call("genui_prepare", { kind: "tests", path: "../escape.json" })).split("\n")[0]).toBe(`unavailable ${rev()} unknown-environment`);
    expect(textOf(await call("genui_prepare", { kind: "tests", path: "$BB_THREAD_STORAGE/../escape.json" })).split("\n")[0]).toBe(`unavailable ${rev()} outside-root`);
  });

  it("answers a file that is no report with its reason", async () => {
    const { call, rev } = setUp();
    expect(textOf(await call("genui_prepare", { kind: "tests", path: "$BB_THREAD_STORAGE/reports" })).split("\n")[0]).toBe(`unavailable ${rev()} not-a-file`);
  });

  it("refuses, before reading the file, when a component the block needs is off", async () => {
    const { call, setValues, reads } = setUp();
    setValues({ [componentPath("core/table@1")]: false });
    const result = await call("genui_prepare", { kind: "tests", path });
    expect(result).toMatchObject({ isError: true });
    expect(textOf(result)).toBe("refused: vocabulary-missing\nCoreTableV1 (core/table@1)\nA prepared block is written with these components; turn them on to prepare one.");
    expect(reads).toEqual([]);
  });

  it("refuses a cancelled call", async () => {
    const { call } = setUp();
    const controller = new AbortController();
    controller.abort();
    const result = await call("genui_prepare", { kind: "tests", path }, controller.signal);
    expect(result).toEqual({ content: [{ type: "text", text: "refused: cancelled\nThe call was cancelled; nothing was read." }], isError: true });
  });
});
