// The tools as a provider calls them: through the SDK's fake host, arguments
// parsed by the registered zod schemas, the gate checked and one read made on
// every call.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { componentPath, DEFAULT_LIBRARIES } from "../paths";
import { agentContextOf } from "./context";
import { viewOf, withBuiltins } from "./scenarios.fixture";
import { encodeCursor } from "./search";
import { bytesOf, TOOL_TEXT_MAX } from "./text";
import { genuiAgentTools, type GenuiToolDeps } from "./tools";

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

function setUp(options: { values?: Record<string, unknown>; eligible?: GenuiToolDeps["eligible"] } = {}) {
  let source = viewOf(withBuiltins(), DEFAULT_LIBRARIES, options.values ?? {}).source;
  const read = vi.fn(() => source);
  const eligible = vi.fn(options.eligible ?? (() => true));
  const host = createFakePluginHost({ pluginId: "genui-next" });
  hosts.push(host);
  const tools = genuiAgentTools({ read, issues: () => [], eligible });
  host.bb.agents.registerTool(tools.catalog);
  host.bb.agents.registerTool(tools.examples);
  host.bb.agents.registerTool(tools.check);
  const call = (name: string, input: unknown) => host.harness.behavior.callAgentTool(name, input);
  const rev = () => agentContextOf(source, []).rev;
  return { host, read, eligible, call, rev, setValues: (values: Record<string, unknown>) => (source = viewOf(withBuiltins(), DEFAULT_LIBRARIES, values).source) };
}

const textOf = (result: unknown) => (typeof result === "string" ? result : (result as { content: Array<{ text: string }> }).content[0]!.text);

describe("the genui agent tools", () => {
  it("are three tools with fixed names", () => {
    const tools = genuiAgentTools({ read: () => { throw new Error("unused"); }, issues: () => [], eligible: () => true });
    expect([tools.catalog.name, tools.examples.name, tools.check.name]).toEqual(["genui_catalog", "genui_examples", "genui_check"]);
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
    const { call, read, eligible, rev } = setUp({ eligible: () => allowed });
    for (const [name, input] of [
      ["genui_catalog", {}],
      ["genui_examples", { ids: ["CoreTextV1"] }],
      ["genui_check", { source: "", rev: "1.x" }],
    ] as const) {
      expect(await call(name, input)).toEqual({ content: [{ type: "text", text: "refused: not-eligible\nGenerative UI tools are not available in this thread." }], isError: true });
    }
    expect(read).not.toHaveBeenCalled();
    allowed = true;
    expect(textOf(await call("genui_check", { source: 'root = CoreTextV1("x")', rev: rev() })).split("\n")[0]).toBe(`ok ${rev()}`);
    expect(eligible).toHaveBeenCalledTimes(4);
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
  });
});
