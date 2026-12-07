// Where agents may use generative UI, through the whole plugin on a fake
// host: configure and contributeInstructions as BB calls them, the tools'
// recheck on every call, and the genui.agent.* RPCs and `genui status`,
// `genui enable` and `genui disable` commands, and `genui check` and `genui
// examples`, which answer as the genui_check and genui_examples tools do.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginAgentConfigurationContext } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../../server";
import { COEXISTENCE_NOTICE } from "./agent/register";
import { CHECK_INSTRUCTIONS, EXAMPLES_INSTRUCTIONS, PRIMER } from "./agent/instructions";

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

interface World {
  threads: Record<string, { projectId: string; parentThreadId: string | null; originKind: string | null; originPluginId: string | null }>;
  metadata: Record<string, Record<string, unknown>>;
  plugins: Array<{ id: string; enabled: boolean }>;
  /** threads.storageLocation, by thread. */
  storage: Record<string, { hostId: string; storageRootPath: string }>;
  /** The environment threads.get includes, by thread. */
  environments: Record<string, Record<string, unknown> | null>;
  /** Files files.read finds, by host and absolute path. */
  files: Record<string, string>;
  fileReads: Array<{ hostId?: string; rootPath?: string; path: string }>;
}

async function load(world: Partial<World> = {}) {
  const w: World = { threads: { t1: { projectId: "p", parentThreadId: null, originKind: null, originPluginId: null } }, metadata: {}, plugins: [], storage: {}, environments: {}, files: {}, fileReads: [], ...world };
  const host = createFakePluginHost({
    pluginId: "genui-next",
    sdk: {
      threads: {
        get: async ({ threadId, include }: { threadId: string; include?: string }) => {
          const thread = w.threads[threadId];
          if (thread === undefined) throw new Error("not found");
          return { id: threadId, ...thread, ...(include === "environment" ? { environment: w.environments[threadId] ?? null } : {}) };
        },
        getPluginMetadata: async ({ threadId }: { threadId: string }) => w.metadata[threadId] ?? {},
        storageLocation: async ({ threadId }: { threadId: string }) => {
          const location = w.storage[threadId];
          if (location === undefined) throw new Error("no storage");
          return location;
        },
      },
      files: {
        read: async ({ hostId, rootPath, path }: { hostId?: string; rootPath?: string; path: string }) => {
          w.fileReads.push({ hostId, rootPath, path });
          const content = w.files[`${hostId}:${path}`];
          if (content === undefined) throw Object.assign(new Error("Path does not exist"), { code: "ENOENT", body: { code: "ENOENT", message: `Path does not exist: ${path}` } });
          return { content, contentEncoding: "utf8", sizeBytes: Buffer.byteLength(content), sha256: "x", path };
        },
      },
      plugins: { list: async () => ({ plugins: w.plugins }) },
      projects: { list: async () => [{ id: "p", name: "Payroll" }, { id: "q", name: "Quarterly" }] },
    } as never,
  });
  hosts.push(host);
  await plugin(host.bb);
  const behavior = host.harness.behavior;
  const cli = (...argv: string[]) => behavior.runCli(["genui", ...argv]);
  const rpc = (method: string, input: unknown = null) => behavior.callRpc(method, input);
  const context = (threadId: string, projectId = "p", parentThreadId: string | null = null): PluginAgentConfigurationContext => ({
    pluginMetadata: {},
    thread: { id: threadId, title: null, parentThreadId, sourceThreadId: null },
    project: { id: projectId, kind: "standard", name: "P", gitRemoteUrl: null },
    environment: { id: "e", name: null, path: null, branchName: null, workspaceProvisionType: null },
    host: { id: "h", name: "h" },
    provider: { id: "x", model: "m", capabilities: { supportsNativeUserQuestion: false } },
    origin: { kind: null, pluginId: null },
  });
  const configure = (threadId: string, projectId = "p", parent: string | null = null) => behavior.resolveAgentConfiguration(context(threadId, projectId, parent));
  const contribute = (threadId: string, projectId = "p") => host.harness.inspection.registrations.instructionProvider!({ threadId, projectId });
  const tool = (name: string, input: unknown, threadId = "t1", projectId = "p") => behavior.callAgentTool(name, input, { threadId, projectId });
  return { host, world: w, cli, rpc, configure, contribute, tool };
}

const textOf = (result: unknown) => (typeof result === "string" ? result : (result as { content: Array<{ text: string }> }).content[0]!.text);

describe("agent availability", () => {
  it("is silent on a fresh install: no project is listed", async () => {
    const { configure, contribute } = await load();
    expect(await configure("t1")).toEqual({ tools: [], skills: [], instructions: null });
    expect(contribute("t1")).toBeNull();
  });

  it("gives a listed project's top-level thread the tools, the primer and the library list", async () => {
    const { cli, configure, contribute } = await load();
    expect((await cli("enable", "--project", "p")).exitCode).toBe(0);
    const resolved = await configure("t1");
    expect(resolved.tools.map((t) => t.name)).toEqual(["genui_catalog", "genui_examples", "genui_check", "genui_prepare"]);
    expect(resolved.instructions).toBe(PRIMER);
    expect(contribute("t1")).toContain('- "Core" (core): 4 callable');
  });

  it("gives a nested thread and an unlisted project nothing", async () => {
    const { cli, configure, contribute } = await load();
    await cli("enable", "--project", "p");
    expect((await configure("t2", "p", "t1")).tools).toEqual([]);
    expect(contribute("t2")).toBeNull();
    expect((await configure("t3", "q")).tools).toEqual([]);
    expect(contribute("t3", "q")).toBeNull();
  });

  it("refuses an open session's next tool call once its project is turned off, without reading the catalog", async () => {
    const { cli, configure, tool } = await load();
    await cli("enable", "--project", "p");
    await configure("t1");
    expect(textOf(await tool("genui_catalog", { query: "core" }))).toMatch(/^ok /);
    await cli("disable", "--project", "p");
    expect(await tool("genui_catalog", { query: "core" })).toEqual({ content: [{ type: "text", text: "refused: not-eligible\nGenerative UI tools are not available in this thread." }], isError: true });
  });

  it("judges a call by the thread as BB has it now, with no configure on this load", async () => {
    const { cli, tool, world } = await load({ threads: { child: { projectId: "p", parentThreadId: "t1", originKind: null, originPluginId: null } } });
    await cli("enable", "--project", "p");
    expect(await tool("genui_catalog", {}, "child")).toMatchObject({ isError: true });
    world.metadata.child = { audience: "person" };
    expect(textOf(await tool("genui_catalog", {}, "child"))).toMatch(/^ok /);
    expect(await tool("genui_catalog", {}, "missing")).toMatchObject({ isError: true });
  });
});

describe("genui_prepare through BB", () => {
  const FIXTURE = readFileSync(new URL("./reports/tests.fixture.json", import.meta.url), "utf8");
  const environment = (overrides: Record<string, unknown> = {}) => ({ path: "/w/acme", hostId: "h-work", projectId: "p", status: "ready", lifecycle: { phase: "active" }, hostLifecycle: "active", ...overrides });

  it("reads thread storage on its own host, with an absolute path inside an absolute root", async () => {
    const { cli, tool, world } = await load({ storage: { t1: { hostId: "h-store", storageRootPath: "/bb/threads/t1" } }, files: { "h-store:/bb/threads/t1/reports/vitest.json": FIXTURE } });
    await cli("enable", "--project", "p");
    const result = textOf(await tool("genui_prepare", { kind: "tests", path: "$BB_THREAD_STORAGE/reports/vitest.json" }));
    expect(result.split("\n").slice(1, 3)).toEqual(["tests 4 failed, 32 passed, 2 skipped (38); 38 rows inline", "Source: thread storage reports/vitest.json"]);
    expect(world.fileReads).toEqual([{ hostId: "h-store", rootPath: "/bb/threads/t1", path: "/bb/threads/t1/reports/vitest.json" }]);
  });

  it("reads the workspace on the environment's host, and refuses one that is not ready without reading", async () => {
    const { cli, tool, world } = await load({ storage: { t1: { hostId: "h-store", storageRootPath: "/bb/threads/t1" } }, environments: { t1: environment() }, files: { "h-work:/w/acme/out/r.json": FIXTURE } });
    await cli("enable", "--project", "p");
    expect(textOf(await tool("genui_prepare", { kind: "tests", path: "out/r.json" })).split("\n")[2]).toBe("Source: workspace out/r.json");
    expect(world.fileReads).toEqual([{ hostId: "h-work", rootPath: "/w/acme", path: "/w/acme/out/r.json" }]);
    for (const overrides of [{ status: "provisioning" }, { lifecycle: { phase: "retiring" } }, { hostLifecycle: "removing" }, { projectId: "q" }, { path: null }]) {
      world.environments.t1 = environment(overrides);
      expect(textOf(await tool("genui_prepare", { kind: "tests", path: "out/r.json" })), JSON.stringify(overrides)).toMatch(/^unavailable \S+ unknown-environment\n/);
    }
    world.environments.t1 = null;
    expect(textOf(await tool("genui_prepare", { kind: "tests", path: "out/r.json" }))).toMatch(/^unavailable \S+ unknown-environment\n/);
    expect(world.fileReads).toHaveLength(1);
  });

  it("answers BB's missing file with its reason", async () => {
    const { cli, tool } = await load({ storage: { t1: { hostId: "h-store", storageRootPath: "/bb/threads/t1" } } });
    await cli("enable", "--project", "p");
    expect(textOf(await tool("genui_prepare", { kind: "tests", path: "$BB_THREAD_STORAGE/none.json" }))).toMatch(/^unavailable \S+ not-found\nSource: thread storage none\.json\n/);
  });
});

describe("genui.agent RPCs", () => {
  it("reads the policy with the estimate, and writes against its revision", async () => {
    const { rpc } = await load();
    const status = (await rpc("genui.agent.get")) as { policy: { enabled: boolean; projects: unknown; revision: number }; estimate: { tokens: number; chars: number }; notice: string | null };
    expect(status.policy).toEqual({ enabled: true, projects: [], revision: 1 });
    expect(status.estimate.tokens).toBeGreaterThan(0);
    expect(status.estimate.tokens).toBe(Math.ceil(status.estimate.chars / 4));
    expect(status.notice).toBeNull();
    expect(await rpc("genui.agent.update", { expected: 1, change: { project: "p", on: true } })).toEqual({ ok: true, policy: { enabled: true, projects: ["p"], revision: 2 } });
    expect(await rpc("genui.agent.update", { expected: 1, change: { all: true } })).toEqual({ ok: false, code: "stale", revision: 2 });
  });

  it("publishes a change signal after a write", async () => {
    const { host, rpc } = await load();
    const before = host.harness.inspection.realtimeSignals.length;
    await rpc("genui.agent.update", { expected: 1, change: { enabled: false } });
    expect(host.harness.inspection.realtimeSignals.slice(before).map((signal) => signal.channel)).toContain("genui:agent-changed");
  });

  it("shows the coexistence notice while the genui plugin is enabled", async () => {
    expect(((await (await load({ plugins: [{ id: "genui", enabled: true }] })).rpc("genui.agent.get")) as { notice: string | null }).notice).toBe(COEXISTENCE_NOTICE);
    expect(((await (await load({ plugins: [{ id: "genui", enabled: false }] })).rpc("genui.agent.get")) as { notice: string | null }).notice).toBeNull();
  });

  it("lists the projects for the allowlist", async () => {
    const { rpc } = await load();
    expect(await rpc("genui.agent.projects")).toEqual([{ id: "p", name: "Payroll" }, { id: "q", name: "Quarterly" }]);
  });
});

describe("genui status, enable and disable", () => {
  it("prints the policy, the estimate and when changes apply, as text or JSON", async () => {
    const { cli } = await load({ plugins: [{ id: "genui", enabled: true }] });
    const text = await cli("status");
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain("Agent use: on");
    expect(text.stdout).toContain("Projects: none listed");
    expect(text.stdout).toMatch(/Standing instructions: about \d+ tokens \(\d+ characters\)/);
    expect(text.stdout).toContain(COEXISTENCE_NOTICE);
    expect(text.stdout).toContain("Changes apply when an agent's session next starts.");
    const json = JSON.parse((await cli("status", "--json")).stdout);
    expect(json).toMatchObject({ policy: { enabled: true, projects: [], revision: 1 }, notice: COEXISTENCE_NOTICE });
  });

  it("gives the length and SHA-256 of each fixed section in JSON only, so a session's copy can be found", async () => {
    const { cli } = await load();
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    const json = JSON.parse((await cli("status", "--json")).stdout);
    expect(json.sections).toEqual({
      primer: { length: PRIMER.length, sha256: sha(PRIMER) },
      check: { length: CHECK_INSTRUCTIONS.length, sha256: sha(CHECK_INSTRUCTIONS) },
      examples: { length: EXAMPLES_INSTRUCTIONS.length, sha256: sha(EXAMPLES_INSTRUCTIONS) },
    });
    expect((await cli("status")).stdout).not.toContain("sha256");
  });

  it("turns the master and projects on and off", async () => {
    const { cli } = await load();
    expect((await cli("disable")).stdout).toContain("Agent use: off");
    expect((await cli("enable", "--all")).stdout).toContain("Projects: all");
    expect(JSON.parse((await cli("enable", "--json")).stdout).policy).toEqual({ enabled: true, projects: "all", revision: 4 });
    expect((await cli("disable", "--all")).stdout).toContain("Projects: none listed");
    expect((await cli("enable", "--project", "p")).stdout).toContain("Projects: p");
  });

  it("refuses to turn one project off while every project is on, with a hint", async () => {
    const { cli } = await load();
    await cli("enable", "--all");
    const result = await cli("disable", "--project", "p");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Every project is on");
    expect(result.stderr).toContain("genui disable --all");
  });

  it("refuses --project with --all", async () => {
    const result = await (await load()).cli("enable", "--project", "p", "--all");
    expect(result.exitCode).toBe(2);
  });

  it("shows a thread's last decision with section hashes, and says when there is none", async () => {
    const { cli, configure, contribute } = await load();
    expect((await cli("status", "--thread", "t1")).stdout).toBe("No decision for t1 on this load.");
    await cli("enable", "--project", "p");
    await configure("t1");
    contribute("t1");
    const shown = JSON.parse((await cli("status", "--thread", "t1", "--json")).stdout);
    expect(shown).toMatchObject({ threadId: "t1", decision: { allowed: true, reason: "ok", projectId: "p", revision: 2, primer: { length: PRIMER.length }, contributed: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } } });
    const text = (await cli("status", "--thread", "t1")).stdout;
    expect(text).toContain("Decision for t1: allowed (ok), project p, policy revision 2");
    expect(text).toMatch(/Primer: \d+ characters, sha256 [0-9a-f]{64}/);
  });
});

describe("genui check and genui examples: the tools' answers from the command line", () => {
  let cwd = "";
  afterEach(() => {
    if (cwd !== "") rmSync(cwd, { recursive: true, force: true });
    cwd = "";
  });
  /** A working directory holding `files`, and the cli run inside it. */
  const inside = (files: Record<string, string>) => {
    cwd = mkdtempSync(join(tmpdir(), "gnx-check-"));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text);
    return cwd;
  };
  const OK = 't = CoreTextV1("Hi")\nroot = CoreCardV1("Status", [t])\n';
  const BAD = 'root = CoreStackV1([a, b])\na = CoreTxtV1("x")\nb = CoreCardd("y")\n';
  /** Agents on in project p, the cli in `dir`, and the current rev from a lookup. */
  async function ready(dir: string) {
    const loaded = await load();
    await loaded.cli("enable", "--project", "p");
    const rev = textOf(await loaded.tool("genui_catalog", { query: "core" })).split("\n")[0]!.replace(/^ok /, "");
    const run = (...argv: string[]) => loaded.host.harness.behavior.runCli(["genui", ...argv], { cwd: dir });
    return { ...loaded, rev, run };
  }

  it("check prints exactly what genui_check answers for a source that renders, and its JSON gives the same fields", async () => {
    const { run, tool, rev } = await ready(inside({ "ok.genui": OK }));
    const answered = textOf(await tool("genui_check", { source: OK, rev }));
    const human = await run("check", "ok.genui");
    expect(human).toMatchObject({ exitCode: 0, stdout: answered });
    const json = await run("check", "ok.genui", "--json");
    expect(json.exitCode).toBe(0);
    const [head, root, uses] = answered.split("\n");
    expect(JSON.parse(json.stdout)).toEqual({ code: "ok", rev, root: root!.replace("root: ", ""), uses: uses!.replace("uses: ", "").split(", ") });
    expect(head).toBe(`ok ${rev}`);
  });

  it("check prints genui_check's diagnostics and exits 1; its JSON lists the same problems in the same order", async () => {
    const { run, tool, rev } = await ready(inside({ "bad.genui": BAD }));
    const answered = textOf(await tool("genui_check", { source: BAD, rev }));
    expect(answered).toMatch(new RegExp(`^diagnostics ${rev} 2\n`));
    expect(await run("check", "bad.genui")).toMatchObject({ exitCode: 1, stdout: answered });
    const json = await run("check", "bad.genui", "--json");
    expect(json.exitCode).toBe(1);
    const shown = JSON.parse(json.stdout) as { code: string; rev: string; count: number; diagnostics: Array<{ line: number; column: number; message: string }> };
    expect([shown.code, shown.rev, shown.count]).toEqual(["diagnostics", rev, 2]);
    expect(shown.diagnostics.map((d) => (d.line === 0 ? `block: ${d.message}` : `line ${d.line}, column ${d.column}: ${d.message}`))).toEqual(answered.split("\n").slice(1));
  });

  it("check against a rev from another list is refused as genui_check refuses it, with the current rev in the hint", async () => {
    const { run, tool, rev } = await ready(inside({ "ok.genui": OK }));
    const stale = `${rev.slice(0, -4)}0000`;
    const refused = textOf(await tool("genui_check", { source: OK, rev: stale }));
    expect(refused).toBe(`refused: stale ${rev}\nThe component list changed since that rev. Look up again, or check again with this rev.`);
    const human = await run("check", "ok.genui", "--rev", stale);
    expect(human.exitCode).toBe(1);
    expect(human.stderr).toContain(refused.split("\n")[1]);
    const json = JSON.parse((await run("check", "ok.genui", "--rev", stale, "--json")).stdout);
    expect(json).toMatchObject({ ok: false, error: { code: "check_stale", message: refused.split("\n")[1], hint: expect.stringContaining(rev) } });
    expect(await run("check", "ok.genui", "--rev", rev)).toMatchObject({ exitCode: 0 });
  });

  it("check needs no agent setup: it answers for the person on a fresh install", async () => {
    const dir = inside({ "ok.genui": OK });
    const { host } = await load();
    const result = await host.harness.behavior.runCli(["genui", "check", "ok.genui"], { cwd: dir });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^ok \S+\nroot: CoreCardV1\nuses: /);
  });

  it("check refuses a file it cannot read, or one longer than genui_check takes, and never answers ok", async () => {
    const dir = inside({ "big.genui": `root = CoreTextV1("${"x".repeat(32_768)}")\n` });
    const { run } = await ready(dir);
    for (const [argv, code] of [
      [["check", "missing.genui"], "file_unreadable"],
      [["check", "../outside.genui"], "file_unreadable"],
      [["check", "big.genui"], "source_too_large"],
    ] as const) {
      const result = await run(...argv, "--json");
      expect(result.exitCode, argv.join(" ")).toBe(1);
      expect(JSON.parse(result.stdout), argv.join(" ")).toMatchObject({ ok: false, error: { code } });
    }
    expect((await run("check", "big.genui", "--rev", "x".repeat(65))).exitCode).toBe(2);
  });

  it("examples prints exactly what genui_examples answers, and its JSON gives the same components and sources", async () => {
    const { run, tool, rev } = await ready(inside({}));
    const answered = textOf(await tool("genui_examples", { ids: ["CoreCardV1", "core/text@1", "CoreTxtV1"], max: 1 }));
    expect(await run("examples", "CoreCardV1", "core/text@1", "CoreTxtV1", "--max", "1")).toMatchObject({ exitCode: 0, stdout: answered });
    const json = JSON.parse((await run("examples", "CoreCardV1", "core/text@1", "CoreTxtV1", "--max", "1", "--json")).stdout) as {
      code: string;
      rev: string;
      items: Array<{ given: string; status: string; alias?: string; id?: string; total?: number; examples?: Array<{ title: string; source?: string }>; suggestions?: string[] }>;
    };
    expect([json.code, json.rev]).toEqual(["ok", rev]);
    expect(json.items.map((i) => [i.given, i.status, i.alias, i.id])).toEqual([
      ["CoreCardV1", "ok", "CoreCardV1", "core/card@1"],
      ["core/text@1", "ok", "CoreTextV1", "core/text@1"],
      ["CoreTxtV1", "unknown", undefined, undefined],
    ]);
    for (const item of json.items.filter((i) => i.status === "ok")) {
      expect(answered).toContain(`${item.alias} (${item.id}): ${item.examples!.length} of ${item.total} example${item.total === 1 ? "" : "s"}`);
      for (const example of item.examples!) expect(answered).toContain(`# ${example.title}\n${example.source}`);
    }
    expect(answered).toContain(`CoreTxtV1: unknown. Did you mean ${json.items[2]!.suggestions!.join(" or ")}?`);
    // CoreTableV1 has two examples: --max 1 shows one, the default both, as the tool does.
    const one = textOf(await tool("genui_examples", { ids: ["CoreTableV1"], max: 1 }));
    const both = textOf(await tool("genui_examples", { ids: ["CoreTableV1"] }));
    expect(one).toContain("CoreTableV1 (core/table@1): 1 of 2 examples");
    expect(both).toContain("CoreTableV1 (core/table@1): 2 of 2 examples");
    expect(await run("examples", "CoreTableV1", "--max", "1")).toMatchObject({ exitCode: 0, stdout: one });
    expect(await run("examples", "CoreTableV1")).toMatchObject({ exitCode: 0, stdout: both });
  });

  it("examples of names that are all unknown is refused as genui_examples refuses it", async () => {
    const { run, tool } = await ready(inside({}));
    const refused = textOf(await tool("genui_examples", { ids: ["Nope", "Nada"] }));
    expect(refused).toMatch(/^refused: unknown Nope\n/);
    const json = await run("examples", "Nope", "Nada", "--json");
    expect(json.exitCode).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: false, error: { code: "examples_unknown", message: refused.split("\n").slice(1).join("\n") } });
  });

  it("examples takes one to five names and --max 1 to 4, as genui_examples does (usage errors exit 2)", async () => {
    const { run } = await ready(inside({}));
    expect((await run("examples", "a", "b", "c", "d", "e", "f")).exitCode).toBe(2);
    expect((await run("examples", "CoreCardV1", "--max", "5")).exitCode).toBe(2);
    expect((await run("examples", "CoreCardV1", "--max", "0")).exitCode).toBe(2);
    expect((await run("examples", "CoreCardV1", "--max", "two")).exitCode).toBe(2);
    expect((await run("examples", "CoreCardV1", "--max", "4")).exitCode).toBe(0);
  });
});
