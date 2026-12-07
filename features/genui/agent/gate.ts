// Who gets the generative UI tools and instructions, decided once per agent
// session resolution. Server only.
//
// BB runs `configure` and then `contributeInstructions` for each resolution,
// awaiting other work in between, and re-resolves on every turn submit with
// no per-thread lock: two resolutions of one thread can interleave, and the
// contribution provider is told only the thread and project. So each
// configure leaves one pending entry that exactly one contribute may take,
// oldest first. When a thread's pending entries disagree, every one of them
// is poisoned and no contribute in that overlap grants anything. Each
// expired entry that disagrees with the decision after it poisons one later
// decision of its thread, since its resolution may still contribute and take
// one. A thread forgotten past the thread bound is remembered the same way:
// its entries are compared with its next one, and what it still owed is
// kept. Every bound fails closed: it can only cost the library list, never
// grant it. There are two exceptions. One is a second overflow, the forgotten
// entries themselves past the same bound (4,096 threads with pending
// decisions at once). The other is stalled decisions spaced apart: a denial
// that agrees with the expired one before it replaces it, so only the later
// one is owed. Either way contribute grants only an allowed entry for the
// same project at the current revision, so the most it can do is give the
// library list to a stalled session the current policy allows, and keeping
// every stalled entry would cost more than it saves. The primer travels in
// configure's own result, so an allowed session keeps its tools and primer
// either way, and tool handlers recheck on every call (tools.ts).
import { createHash } from "node:crypto";
import type { PluginAgentConfiguration, PluginAgentConfigurationContext } from "@get-bb/plugin-sdk";
import { projectAllowed, type AgentPolicy } from "./policy";

export const TOOL_NAMES = ["genui_catalog", "genui_examples", "genui_check", "genui_prepare"] as const;

export const GATE_LIMITS = Object.freeze({
  /** How long a decision waits for its contribute. */
  pendingMs: 60_000,
  /** Pending decisions per thread; one more poisons them all. */
  perThread: 8,
  /** Threads remembered; the oldest is forgotten first, its entries kept for its next decision (as many again). */
  threads: 2_048,
});

/** What decides whether a person reads a thread. `audience` is this plugin's metadata value, untrusted. */
export interface ThreadFacts {
  parentThreadId: string | null;
  originKind: string | null;
  originPluginId: string | null;
  audience: unknown;
}

/**
 * Whether a person reads the thread: an ordinary top-level thread, a side
 * chat, or a thread marked `audience: "person"` in this plugin's metadata. A
 * top-level thread another plugin created is excluded on purpose: plugins
 * create threads for their own agents, and mark the ones a person reads.
 */
export function personFacing(thread: ThreadFacts): boolean {
  if (thread.audience === "person") return true;
  if (thread.originKind === "fork" && thread.originPluginId === "side-chat") return true;
  return thread.parentThreadId === null && thread.originPluginId === null;
}

export type DecisionReason = "off" | "project" | "audience" | "ok";

export function decide(policy: AgentPolicy, projectId: string, thread: ThreadFacts): { allowed: boolean; reason: DecisionReason } {
  if (!policy.enabled) return { allowed: false, reason: "off" };
  if (!projectAllowed(policy, projectId)) return { allowed: false, reason: "project" };
  if (!personFacing(thread)) return { allowed: false, reason: "audience" };
  return { allowed: true, reason: "ok" };
}

export const factsOfContext = (context: PluginAgentConfigurationContext): ThreadFacts => ({
  parentThreadId: context.thread.parentThreadId,
  originKind: context.origin.kind,
  originPluginId: context.origin.pluginId,
  audience: context.pluginMetadata.audience,
});

export interface Digest {
  length: number;
  sha256: string;
}

/** A section's length and SHA-256: how a copy of it is found in what a session received. */
export const digest = (text: string): Digest => ({ length: text.length, sha256: createHash("sha256").update(text).digest("hex") });

/** What configure last decided for a thread on this load, for `genui status --thread`. Holds no metadata. */
export interface LastDecision {
  allowed: boolean;
  /** "error" when the policy could not be read. */
  reason: DecisionReason | "error";
  projectId: string;
  revision: number;
  at: number;
  /** The primer configure returned, or null. */
  primer: Digest | null;
  /** The library list the thread's latest contribute returned, null for none, "pending" before one. */
  contributed: Digest | null | "pending";
}

interface Entry {
  projectId: string;
  revision: number;
  allowed: boolean;
  at: number;
  poisoned: boolean;
}

export interface GateDeps {
  /** The current policy, read synchronously. */
  policy(): AgentPolicy;
  now(): number;
  /** configure's instructions for an allowed session. */
  primer: string;
  /** The contributed section, built when a contribute is granted. */
  contributed(): string;
}

const agree = (a: Entry, b: Entry) => a.projectId === b.projectId && a.revision === b.revision && a.allowed === b.allowed;

/** Keeps a Map's insertion order as recency: `key` becomes the newest, the oldest past `max` goes and is returned. */
function touch<V>(map: Map<string, V>, key: string, value: V, max: number): [string, V] | null {
  map.delete(key);
  map.set(key, value);
  if (map.size <= max) return null;
  const [oldest] = map.entries();
  map.delete(oldest![0]);
  return oldest!;
}

/** A thread's pending entries, and how many of its later decisions stalled resolutions may still take. */
interface Ledger {
  entries: Entry[];
  /** One per expired or forgotten entry that disagreed, less the decisions poisoned for it since. */
  owed: number;
}

export function createGate(deps: GateDeps) {
  const pending = new Map<string, Ledger>();
  /** The ledgers of threads forgotten past the thread bound, until each thread's next decision. */
  const forgotten = new Map<string, Ledger>();
  const last = new Map<string, LastDecision>();

  /**
   * Appends `entry` after dropping expired ones; disagreement or overflow
   * poisons. Each expired or forgotten entry that disagrees with `entry` is
   * owed one poisoned decision, `entry` first.
   */
  function leave(threadId: string, entry: Entry): void {
    const held = pending.get(threadId);
    const kept = forgotten.get(threadId);
    forgotten.delete(threadId);
    const all = held?.entries ?? [];
    const live = all.filter((e) => entry.at - e.at <= GATE_LIMITS.pendingMs);
    const gone = [...(kept?.entries ?? []), ...all.filter((e) => !live.includes(e))];
    let owed = (held?.owed ?? 0) + (kept?.owed ?? 0) + gone.filter((e) => !agree(e, entry)).length;
    if (owed > 0) {
      entry.poisoned = true;
      owed -= 1;
    }
    const next = [...live, entry];
    if (next.length > GATE_LIMITS.perThread || next.some((e) => !agree(e, entry))) for (const e of next) e.poisoned = true;
    const dropped = touch(pending, threadId, { entries: next, owed }, GATE_LIMITS.threads);
    if (dropped !== null) touch(forgotten, dropped[0], dropped[1], GATE_LIMITS.threads);
  }

  function configure(context: PluginAgentConfigurationContext): PluginAgentConfiguration {
    const threadId = context.thread.id;
    const projectId = context.project.id;
    const at = deps.now();
    try {
      const policy = deps.policy();
      const { allowed, reason } = decide(policy, projectId, factsOfContext(context));
      leave(threadId, { projectId, revision: policy.revision, allowed, at, poisoned: false });
      touch(last, threadId, { allowed, reason, projectId, revision: policy.revision, at, primer: allowed ? digest(deps.primer) : null, contributed: "pending" }, GATE_LIMITS.threads);
      return allowed ? { tools: [...TOOL_NAMES], skills: [], instructions: deps.primer } : { tools: [], skills: [] };
    } catch {
      // A failed decision denies, and spoils whatever this thread had pending.
      leave(threadId, { projectId, revision: -1, allowed: false, at, poisoned: true });
      touch(last, threadId, { allowed: false, reason: "error", projectId, revision: -1, at, primer: null, contributed: "pending" }, GATE_LIMITS.threads);
      return { tools: [], skills: [] };
    }
  }

  function contribute({ threadId, projectId }: { threadId: string; projectId: string }): string | null {
    const now = deps.now();
    // Takes the oldest live entry. Expired ones stay for the next configure
    // to compare against (A1): dropping them here would forget a denial that
    // a stalled resolution may still contribute for.
    // What the thread still owes stays with it too.
    const ledger = pending.get(threadId);
    const entries = ledger?.entries ?? [];
    const index = entries.findIndex((e) => now - e.at <= GATE_LIMITS.pendingMs);
    const entry = index < 0 ? undefined : entries[index];
    if (ledger !== undefined && index >= 0) {
      const rest = entries.filter((_, i) => i !== index);
      if (rest.length > 0 || ledger.owed > 0) pending.set(threadId, { entries: rest, owed: ledger.owed });
      else pending.delete(threadId);
    }
    let text: string | null = null;
    if (entry !== undefined && !entry.poisoned && entry.allowed && entry.projectId === projectId) {
      let revision: number | null = null;
      try {
        revision = deps.policy().revision;
      } catch {
        revision = null;
      }
      if (revision === entry.revision) text = deps.contributed();
    }
    const decision = last.get(threadId);
    if (decision !== undefined) decision.contributed = text === null ? null : digest(text);
    return text;
  }

  return { configure, contribute, lastDecision: (threadId: string): LastDecision | undefined => last.get(threadId) };
}

/** What the recheck reads about a thread, from BB at call time. */
export interface ThreadRecord {
  projectId: string;
  parentThreadId: string | null;
  originKind: string | null;
  originPluginId: string | null;
}

export interface EligibilityDeps {
  policy(): AgentPolicy;
  thread(threadId: string, signal: AbortSignal): Promise<ThreadRecord>;
  /** This plugin's metadata on the thread. */
  metadata(threadId: string, signal: AbortSignal): Promise<Readonly<Record<string, unknown>>>;
}

/**
 * The gate every tool call checks before it reads anything: the policy now,
 * then the thread as BB has it now, through the same `decide` as configure.
 * It trusts no cached decision, so sessions opened before a reload or a
 * policy change are judged as they stand. Any failure refuses.
 */
export function createEligibility(deps: EligibilityDeps) {
  return async (ctx: { threadId: string; projectId: string; signal: AbortSignal }): Promise<boolean> => {
    try {
      const policy = deps.policy();
      if (!projectAllowed(policy, ctx.projectId) || ctx.signal.aborted) return false;
      const [thread, metadata] = await Promise.all([deps.thread(ctx.threadId, ctx.signal), deps.metadata(ctx.threadId, ctx.signal)]);
      if (thread.projectId !== ctx.projectId) return false;
      return decide(policy, ctx.projectId, { ...thread, audience: metadata.audience }).allowed;
    } catch {
      return false;
    }
  };
}
