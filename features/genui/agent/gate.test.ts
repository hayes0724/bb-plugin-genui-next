// @vitest-environment node
import type { PluginAgentConfigurationContext } from "@get-bb/plugin-sdk";
import { describe, expect, it } from "vitest";
import { createEligibility, createGate, decide, GATE_LIMITS, personFacing, TOOL_NAMES, type ThreadFacts } from "./gate";
import type { AgentPolicy } from "./policy";

const top: ThreadFacts = { parentThreadId: null, originKind: null, originPluginId: null, audience: undefined };

describe("who reads a thread", () => {
  it.each<[string, Partial<ThreadFacts>, boolean]>([
    ["a top-level thread", {}, true],
    ["a side chat", { originKind: "fork", originPluginId: "side-chat" }, true],
    ["a side chat with a parent", { parentThreadId: "t0", originKind: "fork", originPluginId: "side-chat" }, true],
    ["a nested child", { parentThreadId: "t0" }, false],
    ["a nested child marked for a person", { parentThreadId: "t0", audience: "person" }, true],
    ["a top-level thread a plugin created", { originPluginId: "workers" }, false],
    ["a plugin's thread marked for a person", { originPluginId: "workers", audience: "person" }, true],
    ["a plugin's fork that is not a side chat", { originKind: "fork", originPluginId: "workers" }, false],
    ["a nested child with audience 1", { parentThreadId: "t0", audience: 1 }, false],
    ["a nested child with audience Person", { parentThreadId: "t0", audience: "Person" }, false],
    ["a nested child with audience agent", { parentThreadId: "t0", audience: "agent" }, false],
  ])("%s", (_, facts, expected) => {
    expect(personFacing({ ...top, ...facts })).toBe(expected);
  });
});

describe("the decision", () => {
  const policy = (enabled: boolean, projects: AgentPolicy["projects"]): AgentPolicy => ({ enabled, projects, revision: 3 });
  it("allows only with the master on, the project listed and a person reading", () => {
    expect(decide(policy(false, "all"), "p", top)).toEqual({ allowed: false, reason: "off" });
    expect(decide(policy(true, ["q"]), "p", top)).toEqual({ allowed: false, reason: "project" });
    expect(decide(policy(true, ["p"]), "p", { ...top, parentThreadId: "t0" })).toEqual({ allowed: false, reason: "audience" });
    expect(decide(policy(true, ["p"]), "p", top)).toEqual({ allowed: true, reason: "ok" });
    expect(decide(policy(true, "all"), "p", top)).toEqual({ allowed: true, reason: "ok" });
  });
});

/** A gate over a policy and a clock the test moves. */
function harness() {
  let policy: AgentPolicy = { enabled: true, projects: ["p"], revision: 1 };
  let now = 1_000_000;
  let throwOnRead = false;
  const gate = createGate({
    policy: () => {
      if (throwOnRead) throw new Error("disk");
      return policy;
    },
    now: () => now,
    primer: "PRIMER",
    contributed: () => "LIBRARIES",
  });
  const context = (threadId: string, facts: Partial<ThreadFacts> = {}, projectId = "p"): PluginAgentConfigurationContext => {
    const f = { ...top, ...facts };
    return {
      pluginMetadata: f.audience === undefined ? {} : { audience: f.audience as string },
      thread: { id: threadId, title: null, parentThreadId: f.parentThreadId, sourceThreadId: null },
      project: { id: projectId, kind: "standard", name: "P", gitRemoteUrl: null },
      environment: { id: "e", name: null, path: null, branchName: null, workspaceProvisionType: null },
      host: { id: "h", name: "h" },
      provider: { id: "x", model: "m", capabilities: { supportsNativeUserQuestion: false } },
      origin: { kind: f.originKind as "fork" | null, pluginId: f.originPluginId },
    };
  };
  return {
    gate,
    context,
    configure: (threadId: string, facts: Partial<ThreadFacts> = {}, projectId = "p") => gate.configure(context(threadId, facts, projectId)),
    contribute: (threadId: string, projectId = "p") => gate.contribute({ threadId, projectId }),
    setPolicy: (next: Partial<AgentPolicy>) => (policy = { ...policy, ...next, revision: policy.revision + 1 }),
    advance: (ms: number) => (now += ms),
    failReads: (on: boolean) => (throwOnRead = on),
  };
}

describe("configure and contributeInstructions", () => {
  it("gives an allowed session the tools, the primer and the library list", () => {
    const h = harness();
    expect(h.configure("t1")).toEqual({ tools: [...TOOL_NAMES], skills: [], instructions: "PRIMER" });
    expect(h.contribute("t1")).toBe("LIBRARIES");
  });

  it("gives a denied session nothing, and no instructions key", () => {
    const h = harness();
    const denied = h.configure("t1", { parentThreadId: "t0" });
    expect(denied).toEqual({ tools: [], skills: [] });
    expect("instructions" in denied).toBe(false);
    expect(h.contribute("t1")).toBeNull();
  });

  it("contributes nothing with no configure first", () => {
    const h = harness();
    expect(h.contribute("t1")).toBeNull();
  });

  it("uses each decision once", () => {
    const h = harness();
    h.configure("t1");
    expect(h.contribute("t1")).toBe("LIBRARIES");
    expect(h.contribute("t1")).toBeNull();
  });

  it("contributes nothing for another project than the one decided", () => {
    const h = harness();
    h.configure("t1");
    expect(h.contribute("t1", "q")).toBeNull();
  });

  it("contributes nothing when the policy was written between the two calls", () => {
    const h = harness();
    h.configure("t1");
    h.setPolicy({ projects: ["p", "q"] });
    expect(h.contribute("t1")).toBeNull();
  });

  it.each(["in order", "in reverse"])("poisons interleaved resolutions that disagree: deny, then allow, contributes %s", (order) => {
    const h = harness();
    h.setPolicy({ projects: [] });
    expect(h.configure("t1").tools).toEqual([]);
    h.setPolicy({ projects: ["p"] });
    expect(h.configure("t1").tools).toEqual([...TOOL_NAMES]);
    const results = [h.contribute("t1"), h.contribute("t1")];
    expect(order === "in order" ? results : results.reverse()).toEqual([null, null]);
  });

  it("poisons resolutions that disagree on audience alone", () => {
    const h = harness();
    h.configure("t1", { parentThreadId: "t0" });
    h.configure("t1", { parentThreadId: "t0", audience: "person" });
    expect([h.contribute("t1"), h.contribute("t1")]).toEqual([null, null]);
  });

  it("answers both of two interleaved resolutions that agree", () => {
    const h = harness();
    h.configure("t1");
    h.configure("t1");
    expect([h.contribute("t1"), h.contribute("t1")]).toEqual(["LIBRARIES", "LIBRARIES"]);
  });

  it("keeps threads apart", () => {
    const h = harness();
    h.configure("t1", { parentThreadId: "t0" });
    h.configure("t2");
    expect(h.contribute("t2")).toBe("LIBRARIES");
    expect(h.contribute("t1")).toBeNull();
  });

  it("drops a decision after 60 s", () => {
    const h = harness();
    h.configure("t1");
    h.advance(GATE_LIMITS.pendingMs + 1);
    expect(h.contribute("t1")).toBeNull();
    h.configure("t2");
    h.advance(GATE_LIMITS.pendingMs);
    expect(h.contribute("t2")).toBe("LIBRARIES");
  });

  it("A1: an expired decision that disagrees poisons the next one, so a stalled resolution cannot take it", () => {
    const h = harness();
    h.configure("t1", { parentThreadId: "t0" });
    h.advance(61_000);
    expect(h.configure("t1").tools).toEqual([...TOOL_NAMES]);
    expect(h.contribute("t1")).toBeNull();
    expect(h.contribute("t1")).toBeNull();
  });

  it("A1: a contribute after the expiry does not erase the denial the next configure must see", () => {
    const h = harness();
    h.configure("t1", { parentThreadId: "t0" });
    h.advance(61_000);
    expect(h.contribute("t1")).toBeNull();
    h.configure("t1");
    expect(h.contribute("t1")).toBeNull();
  });

  it("A1: each of two stalled denials blocks one later decision, so neither can take an allowed one", () => {
    const h = harness();
    h.configure("t1", { parentThreadId: "t0" });
    h.configure("t1", { parentThreadId: "t0" });
    h.advance(61_000);
    expect(h.configure("t1").tools).toEqual([...TOOL_NAMES]);
    expect(h.contribute("t1")).toBeNull();
    expect(h.configure("t1").tools).toEqual([...TOOL_NAMES]);
    expect(h.contribute("t1")).toBeNull();
    h.configure("t1");
    expect(h.contribute("t1")).toBe("LIBRARIES");
  });

  it("A1: an expired decision that agrees leaves the next one clean", () => {
    const h = harness();
    h.configure("t1");
    h.advance(61_000);
    h.configure("t1");
    expect(h.contribute("t1")).toBe("LIBRARIES");
  });

  it("lets a later agreeing pair use a decision whose contribute never came", () => {
    const h = harness();
    h.configure("t1");
    h.advance(10_000);
    h.configure("t1");
    expect(h.contribute("t1")).toBe("LIBRARIES");
  });

  it("poisons every pending decision of a thread past the per-thread bound", () => {
    const h = harness();
    for (let i = 0; i < GATE_LIMITS.perThread; i++) h.configure("t1");
    expect(h.contribute("t1")).toBe("LIBRARIES");
    h.configure("t1");
    h.configure("t1");
    for (let i = 0; i < GATE_LIMITS.perThread + 1; i++) expect(h.contribute("t1")).toBeNull();
  });

  it("forgets the oldest thread past the thread bound", () => {
    const h = harness();
    h.configure("first");
    for (let i = 0; i < GATE_LIMITS.threads; i++) h.configure(`t${i}`);
    expect(h.contribute("first")).toBeNull();
    expect(h.contribute(`t${GATE_LIMITS.threads - 1}`)).toBe("LIBRARIES");
  });

  it("remembers a disagreeing decision forgotten past the thread bound: the thread's next one is poisoned, once", () => {
    const h = harness();
    h.configure("first", { parentThreadId: "t0" });
    for (let i = 0; i < GATE_LIMITS.threads; i++) h.configure(`t${i}`);
    expect(h.contribute("first")).toBeNull();
    expect(h.configure("first").tools).toEqual([...TOOL_NAMES]);
    // The stalled resolution and the new one cannot be told apart: neither is granted.
    expect([h.contribute("first"), h.contribute("first")]).toEqual([null, null]);
    h.configure("first");
    expect(h.contribute("first")).toBe("LIBRARIES");
  });

  it("blocks one later decision for each disagreeing decision forgotten past the thread bound", () => {
    const h = harness();
    h.configure("first", { parentThreadId: "t0" });
    h.configure("first", { parentThreadId: "t0" });
    for (let i = 0; i < GATE_LIMITS.threads; i++) h.configure(`t${i}`);
    h.configure("first");
    h.configure("first");
    expect([h.contribute("first"), h.contribute("first"), h.contribute("first"), h.contribute("first")]).toEqual([null, null, null, null]);
    h.configure("first");
    expect(h.contribute("first")).toBe("LIBRARIES");
  });

  it("keeps what a thread forgotten past the thread bound still owed", () => {
    const h = harness();
    h.configure("first", { parentThreadId: "t0" });
    h.configure("first", { parentThreadId: "t0" });
    h.advance(61_000);
    h.configure("first");
    expect(h.contribute("first")).toBeNull();
    for (let i = 0; i < GATE_LIMITS.threads; i++) h.configure(`t${i}`);
    h.configure("first");
    expect(h.contribute("first")).toBeNull();
    h.configure("first");
    expect(h.contribute("first")).toBe("LIBRARIES");
  });

  it("leaves the next decision clean when the one forgotten past the thread bound agrees", () => {
    const h = harness();
    h.configure("first");
    for (let i = 0; i < GATE_LIMITS.threads; i++) h.configure(`t${i}`);
    h.configure("first");
    expect(h.contribute("first")).toBe("LIBRARIES");
  });

  it("fails closed when the policy cannot be read, and poisons what was pending", () => {
    const h = harness();
    h.configure("t1");
    h.failReads(true);
    expect(h.configure("t1")).toEqual({ tools: [], skills: [] });
    h.failReads(false);
    expect([h.contribute("t1"), h.contribute("t1")]).toEqual([null, null]);
  });

  it("contributes nothing when the policy cannot be read at contribute time", () => {
    const h = harness();
    h.configure("t1");
    h.failReads(true);
    expect(h.contribute("t1")).toBeNull();
  });

  it("records the last decision per thread, with each section's length and hash, and no metadata", () => {
    const h = harness();
    expect(h.gate.lastDecision("t1")).toBeUndefined();
    h.configure("t1", { parentThreadId: "t0", audience: "person" });
    expect(h.gate.lastDecision("t1")).toMatchObject({ allowed: true, reason: "ok", projectId: "p", revision: 1, contributed: "pending" });
    h.contribute("t1");
    const last = h.gate.lastDecision("t1")!;
    expect(last.primer).toEqual({ length: 6, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(last.contributed).toEqual({ length: 9, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(JSON.stringify(last)).not.toContain("person");
    h.configure("t2", { parentThreadId: "t0" });
    h.contribute("t2");
    expect(h.gate.lastDecision("t2")).toMatchObject({ allowed: false, reason: "audience", primer: null, contributed: null });
  });
});

describe("the recheck on every tool call", () => {
  const thread = { projectId: "p", parentThreadId: null as string | null, originKind: null as string | null, originPluginId: null as string | null };
  function setUp(options: { policy?: AgentPolicy; thread?: Partial<typeof thread>; metadata?: Record<string, unknown>; threadFails?: boolean; metadataFails?: boolean } = {}) {
    const reads: string[] = [];
    const eligible = createEligibility({
      policy: () => options.policy ?? { enabled: true, projects: ["p"], revision: 1 },
      thread: async (threadId) => {
        reads.push(`thread ${threadId}`);
        if (options.threadFails) throw new Error("gone");
        return { ...thread, ...options.thread };
      },
      metadata: async (threadId) => {
        reads.push(`metadata ${threadId}`);
        if (options.metadataFails) throw new Error("gone");
        return options.metadata ?? {};
      },
    });
    const call = (ctx: Partial<{ threadId: string; projectId: string; signal: AbortSignal }> = {}) =>
      eligible({ threadId: "t1", projectId: "p", signal: new AbortController().signal, ...ctx });
    return { call, reads };
  }

  it("allows a person-facing thread in a listed project, with no configure on this load", async () => {
    const { call, reads } = setUp();
    expect(await call()).toBe(true);
    expect(reads).toEqual(["thread t1", "metadata t1"]);
  });

  it("refuses from the policy alone, before reading the thread", async () => {
    for (const policy of [{ enabled: false, projects: "all" as const, revision: 2 }, { enabled: true, projects: ["q"], revision: 2 }]) {
      const { call, reads } = setUp({ policy });
      expect(await call()).toBe(false);
      expect(reads).toEqual([]);
    }
  });

  it("refuses a nested child, and allows one marked for a person", async () => {
    expect(await setUp({ thread: { parentThreadId: "t0" } }).call()).toBe(false);
    expect(await setUp({ thread: { parentThreadId: "t0" }, metadata: { audience: "person" } }).call()).toBe(true);
  });

  it("refuses when the thread or its metadata cannot be read, or the thread is in another project", async () => {
    expect(await setUp({ threadFails: true }).call()).toBe(false);
    expect(await setUp({ metadataFails: true }).call()).toBe(false);
    expect(await setUp({ thread: { projectId: "q" } }).call()).toBe(false);
  });

  it("refuses a call already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { call, reads } = setUp();
    expect(await call({ signal: controller.signal })).toBe(false);
    expect(reads).toEqual([]);
  });

  it("refuses when the policy cannot be read", async () => {
    const eligible = createEligibility({ policy: () => { throw new Error("disk"); }, thread: async () => thread, metadata: async () => ({}) });
    expect(await eligible({ threadId: "t1", projectId: "p", signal: new AbortController().signal })).toBe(false);
  });
});
