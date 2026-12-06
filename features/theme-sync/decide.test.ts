// Observation and the decision rules (design §2.2–§2.5), without a store or a
// host: classification, the fingerprint, the hold, the not-ready rule and the
// idle clauses, one row each.
import { describe, expect, it } from "vitest";
import { decide, type DecideInput, type HeadState } from "./decide";
import { classify, fingerprintOf, targetOf, type Observation, type PluginRow } from "./observe";

const CATALOG = {
  custom: ["file:sepia"],
  plugins: [
    { id: "plugin:acme:a", pluginId: "acme" },
    { id: "plugin:acme:b", pluginId: "acme" },
    { id: "plugin:other:c", pluginId: "other" },
  ],
};
const row = (id: string, extra: Partial<PluginRow> = {}): PluginRow => ({
  id,
  enabled: true,
  status: "running",
  version: "1.0.0",
  updatedAt: "2026-12-01T00:00:00.000Z",
  rootDir: `/plugins/${id}`,
  ...extra,
});

describe("classify", () => {
  it("a file palette, a builtin, a plugin palette in the catalog, and one that is not (yet) listed", () => {
    expect(classify({ themeId: "file:sepia" }, CATALOG, null, 1)).toMatchObject({ kind: "file", themeId: "file:sepia" });
    expect(classify({ themeId: "default" }, CATALOG, null, 1)).toMatchObject({ kind: "builtin" });
    expect(classify({ themeId: "plugin:acme:a" }, CATALOG, { plugins: [row("acme")] }, 1)).toMatchObject({
      kind: "plugin",
      supplier: { pluginId: "acme", localId: "a", listed: true, enabled: true, status: "running", fingerprint: "1.0.0|2026-12-01T00:00:00.000Z" },
    });
    expect(classify({ themeId: "plugin:gone:x.y" }, CATALOG, { plugins: [] }, 1)).toMatchObject({
      kind: "plugin",
      supplier: { pluginId: "gone", localId: "x.y", listed: false },
    });
  });

  it("targets: plain:<id> for builtin and file palettes; <pluginId>:<themeId> with the fingerprint for a plugin", () => {
    expect(targetOf(classify({ themeId: "default" }, CATALOG, null, 1))).toEqual({ identity: "plain:default", themeId: "default", plain: true, fingerprint: null });
    expect(targetOf(classify({ themeId: "plugin:acme:a" }, CATALOG, { plugins: [row("acme")] }, 1))).toMatchObject({
      identity: "acme:plugin:acme:a",
      plain: false,
      pluginId: "acme",
      localId: "a",
      fingerprint: "1.0.0|2026-12-01T00:00:00.000Z",
    });
  });

  it("fingerprintOf: version and updatedAt", () => {
    expect(fingerprintOf({ version: "1.2.0" })).toBe("1.2.0|");
    expect(fingerprintOf({ version: "1.2.0", updatedAt: "t" })).toBe("1.2.0|t");
  });
});

// ---- decide -------------------------------------------------------------------

const A = "acme:plugin:acme:a";
const FP = "1.0.0|2026-12-01T00:00:00.000Z";
const applied = (identity = A, extra: Record<string, unknown> = {}): HeadState => ({
  claim: identity,
  switchPending: false,
  activation: { identity, supplier: { pluginId: "acme", version: "1.0.0", fingerprint: FP }, digest: "sha256:x", ...extra },
});

function observation(themeId: string, plugins: PluginRow[] = [row("acme")]): Observation {
  return classify({ themeId }, CATALOG, { plugins }, 1, "acme");
}

function input(obs: Observation, head: HeadState, extra: Partial<DecideInput> = {}): DecideInput {
  return { obs, head, last: null, retry: null, hold: null, running: null, cause: "poll", now: 100_000, holdMs: 60_000, ...extra };
}

describe("decide: idle (§2.3)", () => {
  it("3: the layers are current: claim equals the target, not switching, the activation's fingerprint matches", () => {
    expect(decide(input(observation("plugin:acme:a"), applied())).kind).toBe("idle");
  });

  it("3: a plain target the head already claimed", () => {
    expect(decide(input(observation("default"), { claim: "plain:default", switchPending: false, activation: null })).kind).toBe("idle");
  });

  it("3 (T1): a new fingerprint checked once with outcome unchanged", () => {
    const obs = observation("plugin:acme:a", [row("acme", { updatedAt: "later" })]);
    expect(decide(input(obs, applied())).kind).toBe("run");
    const last = { identity: A, fingerprint: "1.0.0|later", outcome: "unchanged" as const, retryable: false };
    expect(decide(input(obs, applied(), { last })).kind).toBe("idle");
  });

  it("3 (R2): a failed activation never counts as current, even with the same fingerprint", () => {
    const head = applied(A, { digest: undefined, failure: { reason: "supplier_unreachable", message: "x" } });
    expect(decide(input(observation("plugin:acme:a"), head)).kind).toBe("run");
  });

  it("2 (R1): a non-retried failure for this target and fingerprint is idle even while switching", () => {
    const head = { ...applied(), switchPending: true };
    const last = { identity: A, fingerprint: FP, outcome: "failed" as const, retryable: false };
    expect(decide(input(observation("plugin:acme:a"), head)).kind).toBe("run");
    expect(decide(input(observation("plugin:acme:a"), head, { last })).kind).toBe("idle");
    expect(decide(input(observation("plugin:acme:a"), head, { last: { ...last, retryable: true } })).kind).toBe("run");
  });

  it("1: a retry is waiting for this exact target and fingerprint", () => {
    const head = { ...applied(), switchPending: true };
    expect(decide(input(observation("plugin:acme:a"), head, { retry: { identity: A, fingerprint: FP } })).kind).toBe("idle");
  });

  it("startup and request causes are never idle", () => {
    for (const cause of ["startup", "request"] as const) expect(decide(input(observation("plugin:acme:a"), applied(), { cause })).kind).toBe("run");
  });

  it("a run in flight for the same target sets again; for another target, a new run", () => {
    const obs = observation("plugin:acme:a", [row("acme", { version: "1.1.0" })]);
    expect(decide(input(obs, applied(), { running: { identity: A, fingerprint: "1.1.0|2026-12-01T00:00:00.000Z" } })).kind).toBe("again");
    expect(decide(input(obs, applied(), { running: { identity: A, fingerprint: FP } })).kind).toBe("run");
  });
});

describe("decide: the hold (§2.4, T2, R3)", () => {
  const away = [row("acme", { status: "starting" })];

  it("30: a plain observation while the active supplier is not running is held, without a claim", () => {
    const decision = decide(input(observation("default", away), applied()));
    expect(decision).toEqual({ kind: "hold", hold: { supplierId: "acme", since: 100_000, confirming: false } });
  });

  it("an unlisted supplier counts too", () => {
    expect(decide(input(observation("default", []), applied())).kind).toBe("hold");
  });

  it("33: an explicit plain switch while the supplier runs is never held", () => {
    expect(decide(input(observation("default"), applied())).kind).toBe("run");
  });

  it("not held when the person already moved elsewhere (the claim is not the activation's)", () => {
    expect(decide(input(observation("default", away), { ...applied(), claim: "other:plugin:other:c", switchPending: true })).kind).toBe("run");
  });

  it("the hold continues with since unchanged; the 60 s bound then lets the plain claim go ahead (32)", () => {
    const hold = { supplierId: "acme", since: 100_000, confirming: false };
    expect(decide(input(observation("default", away), applied(), { hold, now: 159_999 }))).toEqual({ kind: "hold", hold });
    expect(decide(input(observation("default", away), applied(), { hold, now: 160_000 })).kind).toBe("run");
  });

  it("R3 / 42: running again but still plain sets confirming; the next plain observation with it running proceeds", () => {
    const hold = { supplierId: "acme", since: 100_000, confirming: false };
    const first = decide(input(observation("default"), applied(), { hold, now: 110_000 }));
    expect(first).toEqual({ kind: "hold", hold: { ...hold, confirming: true } });
    expect(decide(input(observation("default"), applied(), { hold: { ...hold, confirming: true }, now: 120_000 })).kind).toBe("run");
  });

  it("R3: confirming, then the supplier is away again: the hold continues, confirming cleared, since unchanged", () => {
    const hold = { supplierId: "acme", since: 100_000, confirming: true };
    expect(decide(input(observation("default", away), applied(), { hold, now: 120_000 }))).toEqual({ kind: "hold", hold: { ...hold, confirming: false } });
  });

  it("R3 / 42: the supplier runs and the theme is named again: the hold clears and the normal rule applies (idle)", () => {
    const hold = { supplierId: "acme", since: 100_000, confirming: true };
    expect(decide(input(observation("plugin:acme:a"), applied(), { hold })).kind).toBe("idle");
  });

  it("a switch to another plugin theme during a hold clears it at once", () => {
    const hold = { supplierId: "acme", since: 100_000, confirming: true };
    const obs = observation("plugin:other:c", [row("acme", { status: "starting" }), row("other")]);
    expect(decide(input(obs, applied(), { hold }))).toMatchObject({ kind: "run", target: { identity: "other:plugin:other:c" } });
  });
});

describe("decide: the target's supplier is not running (§2.5, N1)", () => {
  it.each([
    ["starting", row("acme", { status: "starting" })],
    ["degraded", row("acme", { status: "degraded" })],
    ["error", row("acme", { status: "error" })],
    ["disabled", row("acme", { enabled: false, status: "disabled" })],
    ["missing", row("acme", { status: "missing" })],
  ])("37: %s with the head already claiming the target: waiting_supplier, no claim", (_status, plugin) => {
    expect(decide(input(observation("plugin:acme:a", [plugin]), applied())).kind).toBe("waiting_supplier");
  });

  it("37: unlisted while theme.get still names it: waiting_supplier", () => {
    expect(decide(input(observation("plugin:acme:a", []), applied())).kind).toBe("waiting_supplier");
  });

  it("41: the selection moved to a target that is not running: claim, then the failure path", () => {
    const obs = observation("plugin:acme:a", [row("acme", { enabled: false, status: "disabled" })]);
    expect(decide(input(obs, applied("other:plugin:other:c")))).toMatchObject({ kind: "not_ready", target: { identity: A } });
  });

  it("a request or startup while not running decides the same way, without a fetch", () => {
    const obs = observation("plugin:acme:a", [row("acme", { status: "starting" })]);
    expect(decide(input(obs, applied(), { cause: "request" })).kind).toBe("waiting_supplier");
  });
});
