// Where agents may use generative UI, wired into BB. Server only.
//
// Registers the four tools once, the one `configure` callback this plugin
// has and its contribution provider (gate.ts), the genui.agent.* RPCs and
// `genui status | enable | disable` commands over the policy (policy.ts), and
// `genui check | examples`, the check and examples tools' answers (cli.ts).
// BB allows one configure callback per plugin load: a second feature that
// needs one shares this one.
//
// Rendering never reads any of this: a handwritten fence renders in a
// project where agents are off.
import { cliCommand, PluginCliError, type BbPluginApi, type PluginCliCommand } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { AnswerSource } from "../active-answer";
import { agentToolCommands } from "./cli";
import { agentContextOf } from "./context";
import { createEligibility, createGate, digest, type LastDecision } from "./gate";
import { CHECK_INSTRUCTIONS, contributedSection, EXAMPLES_INSTRUCTIONS, PRIMER, standingCost } from "./instructions";
import { AGENT_CHANGED_CHANNEL, APPLY_NOTE, COEXISTENCE_NOTICE, COEXISTING_PLUGIN } from "./model";
import { readPolicy, updatePolicy, type AgentPolicy, type PolicyChange, type PolicyOutcome } from "./policy";
import { poolOf } from "./pool";
import type { ReportHost } from "../reports/source";
import { genuiAgentTools } from "./tools";

export { AGENT_CHANGED_CHANNEL, APPLY_NOTE, COEXISTENCE_NOTICE, COEXISTING_PLUGIN } from "./model";

const policySchema = z.strictObject({ enabled: z.boolean(), projects: z.union([z.literal("all"), z.array(z.string())]), revision: z.number().int() });
const changeSchema = z.union([
  z.strictObject({ enabled: z.boolean() }),
  z.strictObject({ project: z.string().max(256), on: z.boolean() }),
  z.strictObject({ all: z.boolean() }),
]);
const digestSchema = z.strictObject({ length: z.number().int(), sha256: z.string() });
const statusSchema = z.strictObject({
  policy: policySchema,
  estimate: z.strictObject({ chars: z.number().int(), tokens: z.number().int() }),
  /** The coexistence notice while the genui plugin is enabled, else null; also null when the plugin list cannot be read. */
  notice: z.string().nullable(),
  /** The fixed sections' length and SHA-256 (the library list's is per thread: `status --thread`). JSON only. */
  sections: z.strictObject({ primer: digestSchema, check: digestSchema, examples: digestSchema }),
});
export type AgentStatus = z.infer<typeof statusSchema>;

/** The genui.agent.* methods, merged into the genui RPC contract. */
export const agentRpcMethods = {
  "genui.agent.get": { input: z.null(), output: statusSchema },
  "genui.agent.update": {
    input: z.strictObject({ expected: z.number().int().min(0), change: changeSchema }),
    output: z.union([
      z.strictObject({ ok: z.literal(true), policy: policySchema }),
      z.strictObject({ ok: z.literal(false), code: z.enum(["stale", "all-projects", "invalid"]), revision: z.number().int() }),
    ]),
  },
  "genui.agent.projects": { input: z.null(), output: z.array(z.strictObject({ id: z.string(), name: z.string() })) },
} as const;

export interface AgentDeps {
  db: Database.Database;
  /** One genui service read. */
  read(): AnswerSource;
  issues(): ReadonlyArray<{ code: string; message: string }>;
}

/** Where `genui_prepare` reads reports: BB's thread storage location, the thread's environment, and host file reads. */
export function bbReportHost(bb: BbPluginApi): ReportHost {
  return {
    storage: async (threadId, signal) => {
      const { hostId, storageRootPath } = await bb.sdk.threads.storageLocation({ threadId, signal });
      return { hostId, rootPath: storageRootPath };
    },
    environment: async (threadId, signal) => {
      const thread = await bb.sdk.threads.get({ threadId, include: "environment", signal });
      const environment = "environment" in thread ? thread.environment : null;
      if (environment === null || environment === undefined) return null;
      return {
        path: environment.path ?? null,
        hostId: environment.hostId,
        projectId: environment.projectId,
        status: environment.status,
        phase: environment.lifecycle.phase,
        hostLifecycle: environment.hostLifecycle,
      };
    },
    read: async ({ hostId, rootPath, path, signal }) => {
      const read = await bb.sdk.files.read({ hostId, rootPath, path, signal });
      return { content: read.content, contentEncoding: read.contentEncoding, sizeBytes: read.sizeBytes };
    },
  };
}

export function registerAgent(bb: BbPluginApi, deps: AgentDeps) {
  let warned = false;
  const policy = (): AgentPolicy =>
    readPolicy(deps.db, (reason) => {
      if (!warned) bb.log.warn(reason);
      warned = true;
    });
  const contributed = () => {
    const context = agentContextOf(deps.read(), deps.issues());
    return contributedSection(context, poolOf(context));
  };
  const gate = createGate({ policy, now: Date.now, primer: PRIMER, contributed });
  const eligible = createEligibility({
    policy,
    thread: async (threadId, signal) => {
      const thread = await bb.sdk.threads.get({ threadId, signal });
      return { projectId: thread.projectId, parentThreadId: thread.parentThreadId ?? null, originKind: thread.originKind ?? null, originPluginId: thread.originPluginId ?? null };
    },
    metadata: async (threadId, signal) => (await bb.sdk.threads.getPluginMetadata({ threadId, signal })) as Readonly<Record<string, unknown>>,
  });
  const tools = genuiAgentTools({ read: deps.read, issues: deps.issues, eligible, reports: bbReportHost(bb) });
  bb.agents.registerTool(tools.catalog);
  bb.agents.registerTool(tools.examples);
  bb.agents.registerTool(tools.check);
  bb.agents.registerTool(tools.prepare);
  bb.agents.configure(gate.configure);
  bb.agents.contributeInstructions(gate.contribute);

  async function status(): Promise<AgentStatus> {
    const { chars, tokens } = standingCost(tools, contributed());
    let notice: string | null = null;
    try {
      const { plugins } = await bb.sdk.plugins.list();
      if (plugins.some((p) => p.id === COEXISTING_PLUGIN && p.enabled)) notice = COEXISTENCE_NOTICE;
    } catch {
      notice = null;
    }
    return {
      policy: plainPolicy(policy()),
      estimate: { chars, tokens },
      notice,
      sections: { primer: digest(PRIMER), check: digest(CHECK_INSTRUCTIONS), examples: digest(EXAMPLES_INSTRUCTIONS) },
    };
  }

  function update(expected: number, change: PolicyChange): PolicyOutcome {
    const outcome = updatePolicy(deps.db, expected, change);
    if (outcome.ok) bb.realtime.publish(AGENT_CHANGED_CHANNEL, { revision: outcome.policy.revision });
    return outcome;
  }
  const plain = (outcome: PolicyOutcome) => (outcome.ok ? { ok: true as const, policy: plainPolicy(outcome.policy) } : outcome);

  async function projects(): Promise<Array<{ id: string; name: string }>> {
    const list = await bb.sdk.projects.list();
    return list.map((project) => ({ id: project.id, name: project.name }));
  }

  const handlers = {
    "genui.agent.get": () => status(),
    "genui.agent.update": ({ expected, change }: { expected: number; change: PolicyChange }) => plain(update(expected, change)),
    "genui.agent.projects": () => projects(),
  };

  const commands: Record<string, PluginCliCommand> = {
    "genui status": statusCommand(status, gate.lastDecision),
    "genui enable": switchCommand(true, policy, update, status),
    "genui disable": switchCommand(false, policy, update, status),
    ...agentToolCommands(deps),
  };
  return { handlers, commands };
}

const plainPolicy = (policy: AgentPolicy) => ({ enabled: policy.enabled, projects: policy.projects === "all" ? ("all" as const) : [...policy.projects], revision: policy.revision });

const projectsText = (projects: AgentPolicy["projects"]) => (projects === "all" ? "all" : projects.length === 0 ? "none listed" : projects.join(", "));

function statusLines(status: AgentStatus): string[] {
  return [
    `Agent use: ${status.policy.enabled ? "on" : "off"}`,
    `Projects: ${projectsText(status.policy.projects)}`,
    `Policy revision: ${status.policy.revision}`,
    `Standing instructions: about ${status.estimate.tokens} tokens (${status.estimate.chars} characters)`,
    ...(status.notice === null ? [] : [status.notice]),
    APPLY_NOTE,
  ];
}

const digestText = (digest: LastDecision["primer"] | LastDecision["contributed"]) =>
  digest === null ? "none" : digest === "pending" ? "pending" : `${digest.length} characters, sha256 ${digest.sha256}`;

function decisionLines(threadId: string, decision: LastDecision): string[] {
  return [
    `Decision for ${threadId}: ${decision.allowed ? "allowed" : "denied"} (${decision.reason}), project ${decision.projectId}, policy revision ${decision.revision}`,
    `Decided: ${new Date(decision.at).toISOString()}`,
    `Primer: ${digestText(decision.primer)}`,
    `Library list: ${digestText(decision.contributed)}`,
  ];
}

function statusCommand(status: () => Promise<AgentStatus>, lastDecision: (threadId: string) => LastDecision | undefined): PluginCliCommand {
  return cliCommand({
    summary: "Show where agents may use generative UI, or what configure last decided for one thread",
    options: {
      thread: { type: "string" as const, description: "A thread ID: show the decision made for it since the plugin loaded" },
      json: { type: "boolean" as const, description: "Emit machine-readable JSON" },
    },
    run: async (input) => {
      const threadId = input.options.thread;
      if (threadId !== undefined) {
        const decision = lastDecision(threadId) ?? null;
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify({ threadId, decision }) };
        return { exitCode: 0, stdout: decision === null ? `No decision for ${threadId} on this load.` : decisionLines(threadId, decision).join("\n") };
      }
      const shown = await status();
      return { exitCode: 0, stdout: input.options.json ? JSON.stringify(shown) : statusLines(shown).join("\n") };
    },
  });
}

function switchCommand(
  on: boolean,
  policy: () => AgentPolicy,
  update: (expected: number, change: PolicyChange) => PolicyOutcome,
  status: () => Promise<AgentStatus>,
): PluginCliCommand {
  const verb = on ? "enable" : "disable";
  return cliCommand({
    summary: on
      ? "Let agents use generative UI: the master switch, or --project ID / --all for where"
      : "Stop agents using generative UI: the master switch, or --project ID / --all for where",
    options: {
      project: { type: "string" as const, description: `A project ID to ${verb} agent use in` },
      all: { type: "boolean" as const, description: on ? "Every project" : "Every project: clear the list" },
      json: { type: "boolean" as const, description: "Emit machine-readable JSON" },
    },
    run: async (input) => {
      const { project, all } = input.options;
      if (project !== undefined && all) throw new PluginCliError("Name --project or --all, not both.", { code: "invalid_value", exitCode: 2 });
      const change: PolicyChange = project !== undefined ? { project, on } : all ? { all: on } : { enabled: on };
      const outcome = update(policy().revision, change);
      if (!outcome.ok) {
        const message =
          outcome.code === "all-projects"
            ? `Every project is on, so one cannot be turned off. Run genui disable --all, then genui enable --project for each project to keep.`
            : outcome.code === "invalid"
              ? "That project ID is empty or too long, or the list is full."
              : "The policy changed while this ran. Run the command again.";
        throw new PluginCliError(message, { code: `agent_${outcome.code.replace("-", "_")}`, exitCode: outcome.code === "invalid" ? 2 : 1 });
      }
      const shown = await status();
      return { exitCode: 0, stdout: input.options.json ? JSON.stringify(shown) : statusLines(shown).join("\n") };
    },
  });
}
