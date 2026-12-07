// `genui check` and `genui examples` (cli.ts) on a bare fake host, for what
// the plugin-wide rows in server-agent.test.ts cannot reach: a list with an
// issue, and answers longer than the tools' text.
import { defineCli } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it } from "vitest";
import { DEFAULT_LIBRARIES } from "../paths";
import { checkAnswer } from "./check";
import { agentToolCommands } from "./cli";
import { readAgentView } from "./tools";
import { viewOf, withBuiltins } from "./scenarios.fixture";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let cwd = "";
afterEach(() => {
  if (cwd !== "") rmSync(cwd, { recursive: true, force: true });
  cwd = "";
});

function setup(issues: ReadonlyArray<{ code: string; message: string }>, files: Record<string, string>) {
  const deps = { read: () => viewOf(withBuiltins(), [...DEFAULT_LIBRARIES]).source, issues: () => issues };
  const host = createFakePluginHost({ pluginId: "genui-next" });
  host.bb.cli.register(defineCli({ name: "genui-next", summary: "test", commands: agentToolCommands(deps) }));
  cwd = mkdtempSync(join(tmpdir(), "gnx-agent-cli-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text);
  const run = (...argv: string[]) => host.harness.behavior.runCli(["genui", ...argv], { cwd });
  const runWithoutCwd = (...argv: string[]) => host.harness.behavior.runCli(["genui", ...argv]);
  return { deps, run, runWithoutCwd };
}

it("refuses a check while the list has an issue, as genui_check does, with the issue's code in the hint", async () => {
  const source = 'root = CoreTextV1("x")\n';
  const { deps, run } = setup([{ code: "too_large", message: "The component list is too large." }], { "a.genui": source });
  const { context, pool } = readAgentView(deps);
  const tool = checkAnswer(context, pool, source, context.rev);
  expect(tool).toEqual({ refused: true, text: "refused: unavailable too_large\nThe component list is too large. A fence would show its source instead." });
  const result = await run("check", "a.genui", "--json");
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code: "check_unavailable", message: tool.text.split("\n")[1], hint: expect.stringContaining("too_large") } });
});

it("lists every diagnostic in JSON where genui_check's text stops at its size and counts the rest", async () => {
  const names = Array.from({ length: 300 }, (_, i) => `a${i}`);
  const source = [`root = CoreStackV1([${names.join(", ")}])`, ...names.map((name, i) => `${name} = Missing${i}V1("x")`)].join("\n");
  const { deps, run } = setup([], { "many.genui": source });
  const { context, pool } = readAgentView(deps);
  const text = checkAnswer(context, pool, source, context.rev).text;
  const lines = text.split("\n");
  expect(lines[0]).toBe(`diagnostics ${context.rev} 300`);
  expect(lines.at(-1)).toMatch(/^and \d+ more \(not shown\)\.$/);
  expect((await run("check", "many.genui")).stdout).toBe(text);
  const shown = JSON.parse((await run("check", "many.genui", "--json")).stdout) as { count: number; diagnostics: Array<{ line: number; column: number; message: string }> };
  expect(shown.count).toBe(300);
  expect(shown.diagnostics).toHaveLength(300);
  const written = shown.diagnostics.map((d) => `line ${d.line}, column ${d.column}: ${d.message}`);
  expect(lines.slice(1, -1)).toEqual(written.slice(0, lines.length - 2));
});

it("refuses a check with no working directory to read FILE in", async () => {
  const { runWithoutCwd } = setup([], {});
  const result = await runWithoutCwd("check", "a.genui", "--json");
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: false,
    error: { code: "file_unreadable", message: "This command has no working directory, so it cannot read a file." },
  });
});

it("checks a FILE saved with a byte-order mark as the source without it", async () => {
  const source = 't = CoreTextV1("Hi")\nroot = CoreCardV1("Status", [t])\n';
  const { deps, run } = setup([], { "bom.genui": `\uFEFF${source}` });
  const { context, pool } = readAgentView(deps);
  const tool = checkAnswer(context, pool, source, context.rev);
  expect(tool.text.split("\n")[0]).toBe(`ok ${context.rev}`);
  const result = await run("check", "bom.genui");
  expect(result).toMatchObject({ exitCode: 0, stdout: tool.text });
});
