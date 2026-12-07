// @vitest-environment node
//
// A handwritten fence renders whether or not agents may use generative UI
// in its project: nothing the app loads reaches the agent policy, the gate or
// their registration. Followed through the runtime references from the
// app's feature registry, the Settings views included, each resolved as tsc
// resolves it and read once per run (test/imports.ts); type-only imports are
// erased from the bundle (the app types its RPC calls with the server's
// contract). The server entry is the positive control: it must reach all
// three.
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT, runtimeLocals } from "../../../test/imports";

const AGENT_ONLY = ["features/genui/agent/policy.ts", "features/genui/agent/gate.ts", "features/genui/agent/register.ts"];

/** The files a bundle built from `entry` loads: its runtime references followed, type-only ones erased. */
function reachable(entry: string): Set<string> {
  const seen = new Set<string>();
  const queue = [join(ROOT, entry)];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    queue.push(...runtimeLocals(file));
  }
  return new Set([...seen].map((file) => relative(ROOT, file)));
}

describe("the fence without the agent policy", () => {
  it("reaches neither the policy, the gate nor their registration from the app's entry", () => {
    const app = reachable("features/app.ts");
    expect(app.has("features/genui/fence/fence.tsx")).toBe(true);
    expect(AGENT_ONLY.filter((file) => app.has(file))).toEqual([]);
  });

  it("reaches all three from the server entry, so the walk follows imports", () => {
    const server = reachable("server.ts");
    expect(AGENT_ONLY.filter((file) => !server.has(file))).toEqual([]);
  });
});

describe("the report reader", () => {
  const REPORTS = ["features/genui/reports/source.ts", "features/genui/reports/tests.ts", "features/genui/reports/rows.ts", "features/genui/agent/prepare.ts"];

  it("stays out of the app: a fence renders a prepared block, it never reads a report", () => {
    const app = reachable("features/app.ts");
    expect(REPORTS.filter((file) => app.has(file))).toEqual([]);
  });

  it("is reached from the server entry, so the walk follows imports", () => {
    const server = reachable("server.ts");
    expect(REPORTS.filter((file) => !server.has(file))).toEqual([]);
  });
});
