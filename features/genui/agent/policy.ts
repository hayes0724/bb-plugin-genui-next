// Where agents may use generative UI: the master switch and the project
// allowlist, in one row of the plugin's database. Server only.
//
// configure decides synchronously, so the policy is read with one synchronous
// SELECT, never from the async KV. Every write is a compare-and-set on the
// revision and counts one revision when it changes something; decisions are
// cached against that revision (gate.ts). A row that is missing or does not
// parse reads as denied. Themes cannot suggest any of it: it is not an
// appearance path. Rendering never reads it.
import type Database from "better-sqlite3";

export interface AgentPolicy {
  enabled: boolean;
  /** "all", or the listed project IDs, sorted and unique. */
  projects: "all" | readonly string[];
  /** Counts writes that changed something; 0 only for the denied policy. */
  revision: number;
}

export const DENIED_POLICY: AgentPolicy = Object.freeze({ enabled: false, projects: Object.freeze([]) as readonly string[], revision: 0 });

export const PROJECT_ID_MAX = 128;
export const PROJECTS_MAX = 1_024;

export type PolicyChange = { enabled: boolean } | { project: string; on: boolean } | { all: boolean };

export type PolicyOutcome =
  | { ok: true; policy: AgentPolicy }
  /** `stale`: `expected` is not the current revision. `all-projects`: one project cannot be turned off while every project is on. `invalid`: a project ID out of bounds, or the list full. */
  | { ok: false; code: "stale" | "all-projects" | "invalid"; revision: number };

const validId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= PROJECT_ID_MAX;

function parseProjects(text: string): AgentPolicy["projects"] | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value === "all") return "all";
  if (!Array.isArray(value) || value.length > PROJECTS_MAX || !value.every(validId)) return null;
  if (new Set(value).size !== value.length) return null;
  return Object.freeze([...value].sort());
}

interface Row {
  enabled: unknown;
  projects: unknown;
  revision: unknown;
}

/** The current policy; denied when the row is missing or malformed, which `malformed` hears about. */
export function readPolicy(db: Database.Database, malformed?: (reason: string) => void): AgentPolicy {
  const row = db.prepare("SELECT enabled, projects, revision FROM genui_agent_policy WHERE id = 1").get() as Row | undefined;
  if (row === undefined) return DENIED_POLICY;
  const projects = typeof row.projects === "string" ? parseProjects(row.projects) : null;
  const ok = (row.enabled === 0 || row.enabled === 1) && projects !== null && Number.isInteger(row.revision) && (row.revision as number) >= 1;
  if (!ok) {
    malformed?.("The agent policy row does not parse; agents get no generative UI until it is written again.");
    return DENIED_POLICY;
  }
  return { enabled: row.enabled === 1, projects: projects!, revision: row.revision as number };
}

const sameProjects = (a: AgentPolicy["projects"], b: AgentPolicy["projects"]) =>
  a === "all" || b === "all" ? a === b : a.length === b.length && a.every((id, i) => id === b[i]);

function applied(policy: AgentPolicy, change: PolicyChange): Omit<AgentPolicy, "revision"> | PolicyOutcome {
  if ("enabled" in change) return { enabled: change.enabled, projects: policy.projects };
  if ("all" in change) return { enabled: policy.enabled, projects: change.all ? "all" : [] };
  if (!validId(change.project)) return { ok: false, code: "invalid", revision: policy.revision };
  if (policy.projects === "all") return change.on ? { enabled: policy.enabled, projects: "all" } : { ok: false, code: "all-projects", revision: policy.revision };
  const rest = policy.projects.filter((id) => id !== change.project);
  if (!change.on) return { enabled: policy.enabled, projects: rest };
  if (rest.length < policy.projects.length) return { enabled: policy.enabled, projects: policy.projects };
  if (rest.length >= PROJECTS_MAX) return { ok: false, code: "invalid", revision: policy.revision };
  return { enabled: policy.enabled, projects: [...rest, change.project].sort() };
}

/** Applies `change` if `expected` is the current revision, in one transaction. */
export function updatePolicy(db: Database.Database, expected: number, change: PolicyChange): PolicyOutcome {
  return db.transaction((): PolicyOutcome => {
    const current = readPolicy(db);
    if (current.revision === 0 || current.revision !== expected) return { ok: false, code: "stale", revision: current.revision };
    const next = applied(current, change);
    if ("ok" in next) return next;
    if (next.enabled === current.enabled && sameProjects(next.projects, current.projects)) return { ok: true, policy: current };
    const policy: AgentPolicy = { ...next, revision: current.revision + 1 };
    db.prepare("UPDATE genui_agent_policy SET enabled = ?, projects = ?, revision = ? WHERE id = 1").run(
      policy.enabled ? 1 : 0,
      JSON.stringify(policy.projects),
      policy.revision,
    );
    return { ok: true, policy };
  }).immediate();
}

/** Whether the master is on and `projectId` is listed, or every project is. */
export function projectAllowed(policy: AgentPolicy, projectId: string): boolean {
  return policy.enabled && (policy.projects === "all" || policy.projects.includes(projectId));
}
