// The four agent tools, as definitions for `bb.agents.registerTool`. Server
// only. Nothing here registers them: the caller does, with its own gate.
//
// Each call checks the gate, makes exactly one genui service read and answers
// from it. Answers are plain text whose first line is a stable code, at most
// TOOL_TEXT_MAX bytes. A refusal (`refused: …`) is an error result; a check
// that finds problems is not, since the agent fixes the source, and neither
// is a report that cannot be shown, since its answer still has a block to
// send. `genui_prepare` also reads one file, after the gate and the read.
import { experimental_getHostPathDirname as getHostPathDirname, type PluginAgentToolContext, type PluginAgentToolResult } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { AnswerSource } from "../active-answer";
import { REV_MAX, SOURCE_MAX, checkAnswer } from "./check";
import { agentContextOf, type AgentContext } from "./context";
import { describeAnswer } from "./describe";
import { examplesAnswer } from "./examples";
import { missingVocabulary, prepareAnswer, type PrepareOutcome } from "./prepare";
import { readReport, type ReportHost } from "../reports/source";
import { readTestReport } from "../reports/tests";
import { CHECK_INSTRUCTIONS, EXAMPLES_INSTRUCTIONS } from "./instructions";
import { poolOf, type PoolEntry } from "./pool";
import { CURSOR_MAX, LIMIT_DEFAULT, LIMIT_MAX, QUERY_MAX, searchAnswer } from "./search";
import { refusal, type ToolAnswer } from "./text";

export interface GenuiToolDeps {
  /** One genui service read: the appearance, the catalog and the active set from one transaction. */
  read(): AnswerSource;
  /** Issues the fence shows besides the list itself (the built-in packs'). */
  issues(): ReadonlyArray<{ code: string; message: string }>;
  /** Whether this thread may use the tools; decided on every call. */
  eligible(ctx: PluginAgentToolContext): boolean | Promise<boolean>;
  /** Where `genui_prepare` reads reports from. */
  reports: ReportHost;
}

/** The longest report path `genui_prepare` takes. */
export const PREPARE_PATH_MAX = 1_024;

const REV_NOTE = "A rev names one version of the component list; it grants nothing.";

export const catalogParameters = z.strictObject({
  query: z.string().max(QUERY_MAX).optional().describe("Words to find in component names, IDs, tags and purposes. Empty lists all."),
  cursor: z.string().max(CURSOR_MAX).optional().describe("The `next:` value of a previous page. Send it alone, or with the same query."),
  exact: z.string().max(120).optional().describe("One alias or contract ID to describe in full. Used alone."),
  limit: z.number().int().min(1).max(LIMIT_MAX).optional().describe(`Rows per page, 1 to ${LIMIT_MAX} (default ${LIMIT_DEFAULT}).`),
});

export const examplesParameters = z.strictObject({
  ids: z.array(z.string().max(120)).min(1).max(5).describe("One to five aliases or contract IDs."),
  max: z.number().int().min(1).max(4).optional().describe("Examples per component, 1 to 4 (default 2)."),
});

export const checkParameters = z.strictObject({
  source: z.string().max(SOURCE_MAX).describe("The fence body, without the backtick lines."),
  rev: z.string().max(REV_MAX).describe("The rev from the lookup the source was written against."),
});

export const prepareParameters = z.strictObject({
  kind: z.enum(["tests"]).describe("What the file is. Only test reports for now."),
  path: z
    .string()
    .min(1)
    .max(PREPARE_PATH_MAX)
    .describe("The report: $BB_THREAD_STORAGE/<path> in thread storage, a path relative to the workspace, or an absolute path inside either."),
});

const result = ({ text, refused }: ToolAnswer): PluginAgentToolResult => (refused ? { content: [{ type: "text", text }], isError: true } : text);

/** One genui service read as the tools see it: the context and its pool. `genui check` and `genui examples` read the same way. */
export function readAgentView(deps: Pick<GenuiToolDeps, "read" | "issues">): { context: AgentContext; pool: PoolEntry[] } {
  const context = agentContextOf(deps.read(), deps.issues());
  return { context, pool: poolOf(context) };
}

export function genuiAgentTools(deps: GenuiToolDeps) {
  /** The gate, then one read; `answer` gets the context and the pool. */
  const run = async (ctx: PluginAgentToolContext, answer: (context: AgentContext, pool: PoolEntry[]) => ToolAnswer) => {
    if (!(await deps.eligible(ctx))) return result(refusal("not-eligible\nGenerative UI tools are not available in this thread."));
    const { context, pool } = readAgentView(deps);
    return result(answer(context, pool));
  };

  const catalog = {
    name: "genui_catalog",
    description: [
      "Look up the generative UI components a reply can use in a fence.",
      "With `query`, lists matching components a page at a time; continue with `cursor`.",
      "With `exact`, describes one component: its signature, params, slots and a written example.",
      `The first line is \`ok <rev>\`. ${REV_NOTE}`,
    ].join(" "),
    parameters: catalogParameters,
    execute: (params: z.output<typeof catalogParameters>, ctx: PluginAgentToolContext) =>
      run(ctx, (context, pool) => (params.exact !== undefined ? describeAnswer(context, pool, params.exact) : searchAnswer(context, pool, params))),
  };

  const examples = {
    name: "genui_examples",
    description: [
      "Get complete fence source for components' own examples, to adapt in a reply.",
      `The first line is \`ok <rev>\`. ${REV_NOTE}`,
    ].join(" "),
    instructions: EXAMPLES_INSTRUCTIONS,
    parameters: examplesParameters,
    execute: (params: z.output<typeof examplesParameters>, ctx: PluginAgentToolContext) =>
      run(ctx, (context, pool) => examplesAnswer(context, pool, params.ids, params.max ?? 2)),
  };

  const check = {
    name: "genui_check",
    description: [
      "Check fence source before sending it: whether a fence would render it, against the component list `rev` names.",
      "Answers `ok <rev>`, or `diagnostics <rev> <count>` with each problem's line and column.",
      `A stale rev is refused with the current one. ${REV_NOTE}`,
    ].join(" "),
    instructions: CHECK_INSTRUCTIONS,
    parameters: checkParameters,
    execute: (params: z.output<typeof checkParameters>, ctx: PluginAgentToolContext) => run(ctx, (context, pool) => checkAnswer(context, pool, params.source, params.rev)),
  };

  const prepare = {
    name: "genui_prepare",
    description: [
      "Before a reply that shows a test run, prepare it: reads a vitest or jest JSON report (--reporter=json) and answers with a block to send, the rows inline.",
      "The first line is `ok <rev>`, or `unavailable <rev> <reason>` with a block that tells the person why.",
      REV_NOTE,
    ].join(" "),
    parameters: prepareParameters,
    execute: async (params: z.output<typeof prepareParameters>, ctx: PluginAgentToolContext) => {
      if (!(await deps.eligible(ctx))) return result(refusal("not-eligible\nGenerative UI tools are not available in this thread."));
      const { context, pool } = readAgentView(deps);
      const missing = missingVocabulary(pool);
      if (missing.length > 0) return result(refusal(`vocabulary-missing\n${missing.join(", ")}\nA prepared block is written with these components; turn them on to prepare one.`));
      const read = await readReport(deps.reports, ctx, params.path);
      if (ctx.signal.aborted) return result(refusal("cancelled\nThe call was cancelled; nothing was read."));
      let outcome: PrepareOutcome;
      if (!read.ok) outcome = { kind: "reason", reason: read.reason, source: read.source, ...(read.size === undefined ? {} : { size: read.size }) };
      else {
        const parsed = readTestReport(read.text);
        const reportDir = getHostPathDirname(read.filePath) ?? read.rootPath;
        outcome = parsed.ok
          ? { kind: "run", run: parsed.run, source: read.source, paths: { rootPath: read.rootPath, reportDir } }
          : { kind: "reason", reason: parsed.reason, source: read.source };
      }
      return result(prepareAnswer(context, pool, outcome));
    },
  };

  return { catalog, examples, check, prepare };
}
