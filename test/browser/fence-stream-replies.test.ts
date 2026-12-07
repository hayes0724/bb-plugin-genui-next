// The replies the live stream check streams (fence-stream.json), against the
// fence's own code: each record code is the one the fence keeps for its
// program, each program renders whole, and while it streams in the small
// chunks the runner cuts it into, it grows through several rendered states
// and is never refused. So a live failure is the host's or the fence's, not
// the fixture's.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildFenceLibrary } from "../../features/genui/fence/library";
import { coreAnswer } from "../../features/genui/fence/fixtures";
import { fenceCode } from "../../features/genui/fence/fence-memory";
import { prepass } from "../../features/genui/fence/prepass";
import { scanFence } from "../../features/genui/fence-scan";

interface Reply {
  reply: string;
  code: string;
  marker: string;
}
const replies = JSON.parse(readFileSync(join(__dirname, "fence-stream.json"), "utf8")) as Record<"growing" | "follow-up", Reply>;
const core = buildFenceLibrary(coreAnswer(), "k1");
const OPEN = "```openui-lang\n";

/** The fence's body as the host passes it, and where it starts in the reply. */
function bodyOf(reply: string): { body: string; start: number } {
  const start = reply.indexOf(OPEN) + OPEN.length;
  const end = reply.indexOf("\n```", start);
  expect(start).toBeGreaterThan(OPEN.length - 1);
  expect(end).toBeGreaterThan(start);
  return { body: reply.slice(start, end), start };
}

describe.each(["growing", "follow-up"] as const)("the %s reply", (name) => {
  const { reply, code, marker } = replies[name];
  const { body, start } = bodyOf(reply);

  it("has one openui-lang fence, and its record code is the fence's", () => {
    expect(reply.split(OPEN)).toHaveLength(2);
    const scan = scanFence(body, { complete: true });
    expect(scan.ok).toBe(true);
    expect(code).toBe(fenceCode(scan.ok ? scan.text : ""));
  });

  it("renders whole, showing its marker", () => {
    const decision = prepass(body, "closed", core);
    expect(decision.kind).toBe("render");
    expect(JSON.stringify(decision.kind === "render" ? decision.root : null)).toContain(marker);
  });

  it("grows through at least three rendered states in 12-character chunks, never refused", () => {
    const seen = new Set<string>();
    for (let end = start + 12; end < start + body.length; end += 12) {
      const decision = prepass(reply.slice(start, end), "streaming", core);
      expect(decision.kind, reply.slice(start, end)).not.toBe("refused");
      if (decision.kind === "render") seen.add(JSON.stringify(decision.root));
    }
    expect(seen.size).toBeGreaterThanOrEqual(3);
  });
});

it("the two programs differ, so the follow-up fence keeps another record code", () => {
  expect(replies.growing.code).not.toBe(replies["follow-up"].code);
});
