// The guarded first-install hook: its guard, each step, overlapping loads and BB's lifecycle. The
// hook runs against a scripted BB (themes/testing/first-install-host.ts): a
// shared stored selection and KV, a socket per load that opens 200 ms after
// its first subscribe unless a row says otherwise, and a fake clock.
import { describe, expect, it } from "vitest";
import { disposal, FakeLoad, FakeServer, settle, type LoadOptions } from "../testing/first-install-host";
import {
  CONNECT_MS,
  DEADLINE_MS,
  decideGuard,
  firstInstallPalette,
  GUARD_ORDER,
  RECEIPT_KEY,
  runFirstInstall,
  type AttemptResult,
  type GuardFacts,
  type Receipt,
} from "./install-hook";

const PKG = "theme-x";
const TARGET = `plugin:${PKG}:dawn`;
const manifest = (firstInstall: unknown = "dawn", version = "1.0.0") => ({
  name: `bb-plugin-${PKG}`,
  version,
  bb: { themes: [{ id: "dawn" }, { id: "dusk" }] },
  genuiNext: { firstInstall },
});

function setup(options: Partial<LoadOptions> = {}) {
  const server = new FakeServer();
  for (const id of ["dawn", "dusk"]) server.known.add(`plugin:${PKG}:${id}`);
  const load = new FakeLoad(server, { pluginId: PKG, ...options });
  return { server, load, kv: server.kvOf(PKG) };
}

/** Runs one attempt to its end, moving the clock as it waits. */
async function attempt(
  load: FakeLoad,
  { m = manifest(), dispose = disposal(), palette = "dawn" }: { m?: ReturnType<typeof manifest>; dispose?: ReturnType<typeof disposal>; palette?: string } = {},
): Promise<AttemptResult> {
  let result: AttemptResult | undefined;
  const running = runFirstInstall(load, { pluginId: load.pluginId, version: m.version, manifest: m, palette, disposal: dispose }).then((r) => (result = r));
  for (let waited = 0; result === undefined && waited < 60_000; waited += 100) await load.server.clock.advance(100);
  await running;
  return result!;
}

const receiptOf = (kv: Map<string, unknown>) => kv.get(RECEIPT_KEY) as Receipt | undefined;

describe("decideGuard, over every combination", () => {
  const flags = ["disposed", "ownerChanged", "selectionChanged", "disturbed", "expired"] as const;
  // The expected priority, written out here rather than read from the implementation.
  const reasons = { disposed: "unloaded", ownerChanged: "superseded-attempt", selectionChanged: "selection-changed", disturbed: "config-changed", expired: "deadline" } as const;
  const rows = Array.from({ length: 32 }, (_, bits) => Object.fromEntries(flags.map((flag, i) => [flag, (bits & (1 << i)) !== 0])) as unknown as GuardFacts);

  it.each(rows.map((row) => [JSON.stringify(row), row] as const))("%s", (_, row) => {
    const first = flags.find((flag) => row[flag]);
    expect(decideGuard(row)).toBe(first === undefined ? null : reasons[first]);
  });

  it("names the order it checks in", () => {
    expect(GUARD_ORDER).toEqual(flags);
  });
});

describe("firstInstallPalette", () => {
  it("reads genuiNext.firstInstall, or null when absent, null or not a local id", () => {
    expect(firstInstallPalette(manifest("dawn"))).toBe("dawn");
    expect(firstInstallPalette(manifest(null))).toBeNull();
    expect(firstInstallPalette({ bb: {} })).toBeNull();
    expect(firstInstallPalette(manifest(""))).toBeNull();
    expect(firstInstallPalette(manifest("plugin:x:dawn"))).toBeNull();
    expect(firstInstallPalette(manifest(7))).toBeNull();
  });
});

describe("one attempt, step by step", () => {
  const finished = (result: AttemptResult) => {
    if (result.kind !== "finished") throw new Error(`expected finished, got ${JSON.stringify(result)}`);
    return result;
  };
  const expectClean = (load: FakeLoad) => {
    expect(load.unsubscribes, "every subscription is disposed").toBe(load.subscribes);
    expect(load.logs.length, "one log line").toBe(1);
  };

  it("A1: quiet; selects with the object setter and the observed favicon, records the wait", async () => {
    const { server, load, kv } = setup();
    server.selection = { themeId: "nord", faviconColor: "teal" };
    const result = finished(await attempt(load));
    expect(load.setterCalls).toEqual([{ themeId: TARGET, faviconColor: "teal" }]);
    const receipt = receiptOf(kv)!;
    expect(receipt).toMatchObject({ schema: 1, packageId: PKG, attemptedVersion: "1.0.0", target: TARGET, initialThemeId: "nord", outcome: "selected", eventsLive: true, connectMs: 200 });
    expect(receipt.elapsedMs).toBeGreaterThanOrEqual(receipt.connectMs);
    expect(result.stored).toBe(true);
    expect(server.selection.themeId).toBe(TARGET);
    expectClean(load);
    expect(load.logs[0]!.message).toMatch(/selected/);
  });

  it("A2: a receipt is present (any outcome): nothing is written and nothing subscribed", async () => {
    for (const outcome of ["attempted", "selected", "already-selected", "abandoned", "failed", "something else"]) {
      const { load, kv } = setup();
      const stored = { outcome, target: TARGET, attemptId: "old" };
      kv.set(RECEIPT_KEY, stored);
      const result = await attempt(load);
      expect(result.kind).toBe("skipped");
      expect(kv.get(RECEIPT_KEY)).toEqual(stored);
      expect(load.counts.kvSet).toBe(0);
      expect(load.subscribes).toBe(0);
      expect(load.setterCalls).toEqual([]);
    }
  });

  it("A3: firstInstall names a palette the package does not declare", async () => {
    const { load, kv } = setup();
    finished(await attempt(load, { palette: "noon" }));
    expect(receiptOf(kv)).toMatchObject({ outcome: "failed", reason: "undeclared-palette", target: `plugin:${PKG}:noon` });
    expect(load.setterCalls).toEqual([]);
    expectClean(load);
  });

  it("A4: the selection already is the target", async () => {
    const { server, load, kv } = setup();
    server.selection.themeId = TARGET;
    finished(await attempt(load));
    expect(receiptOf(kv)).toMatchObject({ outcome: "already-selected", initialThemeId: TARGET });
    expect(load.setterCalls).toEqual([]);
    expectClean(load);
  });

  it("A5: the selection changes before the re-read", async () => {
    const { server, load, kv } = setup();
    load.on("themeGet", 2, () => server.commit("dracula"));
    finished(await attempt(load));
    expect(receiptOf(kv)).toMatchObject({ outcome: "abandoned", reason: "selection-changed", observedThemeId: "dracula" });
    expect(load.setterCalls).toEqual([]);
    expect(server.selection.themeId).toBe("dracula");
    expectClean(load);
  });

  it("A6: an unrelated config change in the window abandons", async () => {
    const { server, load, kv } = setup();
    load.on("kvGet", 2, () => server.configChanged());
    finished(await attempt(load));
    expect(receiptOf(kv)).toMatchObject({ outcome: "abandoned", reason: "config-changed" });
    expect(load.setterCalls).toEqual([]);
    expectClean(load);
  });

  it("A7: A→B→A between the reads, on a socket that opens 200 ms after the hook starts", async () => {
    // Without the connection wait, steps 3-7 finish at once while the socket is
    // still opening, so neither commit is delivered and the hook selects.
    const { server, load, kv } = setup({ openAfterMs: 200 });
    load.on("kvGet", 2, () => {
      server.commit("dracula");
      server.commit("default");
    });
    finished(await attempt(load));
    expect(receiptOf(kv)).toMatchObject({ outcome: "abandoned", reason: "config-changed", eventsLive: true, connectMs: 200 });
    expect(load.setterCalls).toEqual([]);
    expect(server.selection.themeId).toBe("default");
    expectClean(load);
  });

  it("A8: A→B→A with no event delivered selects (the known residual)", async () => {
    const { server, load, kv } = setup({ openAfterMs: Number.POSITIVE_INFINITY });
    load.on("kvGet", 2, () => {
      server.commit("dracula");
      server.commit("default");
    });
    finished(await attempt(load));
    expect(receiptOf(kv)).toMatchObject({ outcome: "selected", eventsLive: false });
    expect(load.setterCalls).toHaveLength(1);
  });

  it("A9: the clock passes the deadline before the guard", async () => {
    const { server, load, kv } = setup();
    load.on("themeGet", 2, () => {
      server.clock.t += DEADLINE_MS;
    });
    finished(await attempt(load));
    expect(receiptOf(kv)).toMatchObject({ outcome: "abandoned", reason: "deadline" });
    expect(load.setterCalls).toEqual([]);
    expectClean(load);
  });

  it("A10: disposed during the ownership re-read", async () => {
    const { load, kv } = setup();
    const dispose = disposal();
    load.on("kvGet", 2, () => dispose.dispose());
    finished(await attempt(load, { dispose }));
    expect(receiptOf(kv)).toMatchObject({ outcome: "abandoned", reason: "unloaded" });
    expect(load.setterCalls).toEqual([]);
    expectClean(load);
  });

  it("A10, poisoned: once disposed, every host call throws; the receipt stays attempted", async () => {
    const { load, kv } = setup();
    load.on("kvGet", 2, () => {
      throw new Error("PluginContextStaleError");
    });
    load.on("kvGet", 3, () => {
      throw new Error("PluginContextStaleError");
    });
    const result = finished(await attempt(load));
    expect(result.stored).toBe(false);
    expect(receiptOf(kv)).toMatchObject({ outcome: "attempted" });
    expect(load.setterCalls).toEqual([]);
    expect(load.unsubscribes).toBe(load.subscribes);
  });

  it("A11: another attempt's id is in the receipt before the ownership re-read", async () => {
    const { load, kv } = setup();
    load.on("kvGet", 2, () => {
      kv.set(RECEIPT_KEY, { ...(kv.get(RECEIPT_KEY) as object), attemptId: "other-load" });
    });
    finished(await attempt(load));
    expect(load.setterCalls).toEqual([]);
    // finish writes only while the receipt is its own, so the other load's stays.
    expect(receiptOf(kv)).toMatchObject({ outcome: "attempted", attemptId: "other-load" });
    expect(load.logs[0]!.message).toMatch(/superseded-attempt/);
    expect(load.logs[0]!.message).toMatch(/another load owns the receipt/);
  });

  it("A12: the setter rejects", async () => {
    const { server, load, kv } = setup();
    server.known.delete(TARGET);
    finished(await attempt(load));
    expect(receiptOf(kv)).toMatchObject({ outcome: "failed", reason: "setter-error", message: `HTTP 400: Invalid theme id '${TARGET}'.` });
    expect(load.setterCalls).toHaveLength(1);
    expectClean(load);
    expect(load.logs[0]!.message).toMatch(/Appearance/);
  });

  it("A13: the reservation write throws: no receipt, no setter", async () => {
    const { load, kv } = setup();
    load.on("kvSet", 1, () => {
      throw new Error("kv down");
    });
    const result = await attempt(load);
    expect(result.kind).toBe("not-reserved");
    expect(kv.has(RECEIPT_KEY)).toBe(false);
    expect(load.setterCalls).toEqual([]);
    expect(load.unsubscribes).toBe(load.subscribes);
  });

  it.each([
    ["kvGet", 2],
    ["themeGet", 2],
  ] as const)("A14: %s #%i throws in the re-reads: failed / read-error", async (step, n) => {
    const { load, kv } = setup();
    load.on(step, n, () => {
      throw new Error("read failed");
    });
    finished(await attempt(load));
    expect(receiptOf(kv)).toMatchObject({ outcome: "failed", reason: "read-error" });
    expect(load.setterCalls).toEqual([]);
    expectClean(load);
  });

  it("A15: finish's write throws: the receipt stays attempted, the selection was made", async () => {
    const { server, load, kv } = setup();
    load.on("kvSet", 2, () => {
      throw new Error("kv down");
    });
    const result = finished(await attempt(load));
    expect(result.stored).toBe(false);
    expect(receiptOf(kv)).toMatchObject({ outcome: "attempted" });
    expect(load.setterCalls).toHaveLength(1);
    expect(server.selection.themeId).toBe(TARGET);
  });

  it("A16: the hook's own config-changed comes after it unsubscribed", async () => {
    const { load, kv } = setup();
    finished(await attempt(load));
    expect(receiptOf(kv)!.outcome).toBe("selected");
    expect(load.unsubscribes).toBe(load.subscribes);
  });

  it("A18: a commit before connected is not counted; one after it abandons", async () => {
    {
      const { server, load, kv } = setup({ openAfterMs: 200 });
      server.clock.setTimeout(() => {
        server.commit("dracula");
        server.commit("default");
      }, 100);
      finished(await attempt(load));
      expect(receiptOf(kv)).toMatchObject({ outcome: "selected", initialThemeId: "default", eventsLive: true });
    }
    {
      const { server, load, kv } = setup({ openAfterMs: 200 });
      load.on("themeGet", 2, () => {
        server.commit("dracula");
        server.commit("default");
      });
      finished(await attempt(load));
      expect(receiptOf(kv)).toMatchObject({ outcome: "abandoned", reason: "config-changed" });
    }
  });

  it("A19: the socket never connects: after the bound, eventsLive false and it selects", async () => {
    const { load, kv } = setup({ openAfterMs: Number.POSITIVE_INFINITY });
    finished(await attempt(load));
    expect(receiptOf(kv)).toMatchObject({ outcome: "selected", eventsLive: false, connectMs: CONNECT_MS });
    expect(load.setterCalls).toHaveLength(1);
    expect(load.unsubscribes).toBe(load.subscribes);
  });

  it("A20: another load writes its id between the setter and finish: finish leaves it", async () => {
    const { load, kv } = setup();
    load.on("kvGet", 3, () => {
      kv.set(RECEIPT_KEY, { ...(kv.get(RECEIPT_KEY) as object), attemptId: "other-load", outcome: "selected" });
    });
    const result = finished(await attempt(load));
    expect(load.setterCalls).toHaveLength(1);
    expect(result.stored).toBe(false);
    expect(receiptOf(kv)).toMatchObject({ attemptId: "other-load" });
    expect(load.logs[0]!.message).toMatch(/selected/);
    expect(load.logs[0]!.message).toMatch(/another load owns the receipt/);
  });

  it("A21: already connected: no wait", async () => {
    const { load, kv } = setup({ alreadyOpen: true });
    finished(await attempt(load));
    expect(receiptOf(kv)).toMatchObject({ outcome: "selected", eventsLive: true, connectMs: 0 });
  });

  it("A22: disposed during the connection wait: the wait ends, nothing reserved", async () => {
    const { server, load, kv } = setup({ openAfterMs: Number.POSITIVE_INFINITY });
    const dispose = disposal();
    server.clock.setTimeout(() => dispose.dispose(), 50);
    const started = server.clock.now();
    const result = await attempt(load, { dispose });
    expect(result.kind).toBe("not-reserved");
    expect(server.clock.now() - started).toBeLessThan(CONNECT_MS);
    expect(kv.has(RECEIPT_KEY)).toBe(false);
    expect(load.setterCalls).toEqual([]);
    expect(load.unsubscribes).toBe(load.subscribes);
  });

});

describe("overlapping loads of one package, over every order of their steps", () => {
  type Step = "kvGet" | "kvSet" | "themeGet" | "themeSet";
  const GATED = 6; // steps 1, 3, 4, 6, 7 and the setter
  /** Every way to interleave two sequences of GATED steps: binary strings with GATED ones. */
  const orders: number[][] = [];
  const build = (prefix: number[], a: number, b: number) => {
    if (a === GATED && b === GATED) return void orders.push(prefix);
    if (a < GATED) build([...prefix, 0], a + 1, b);
    if (b < GATED) build([...prefix, 1], a, b + 1);
  };
  build([], 0, 0);

  it(`has ${orders.length} orders`, () => expect(orders.length).toBe(924));

  // In chunks, so each test stays short on a loaded host; the last test checks what they reached together.
  const CHUNK = 66;
  const chunks = Array.from({ length: Math.ceil(orders.length / CHUNK) }, (_, index) => [index * CHUNK, orders.slice(index * CHUNK, (index + 1) * CHUNK)] as const);
  const seen = { twoSetters: 0, superseded: 0, skipped: 0, orders: 0 };

  it.each(chunks)("orders from %i: each load sets at most once, only this package's T; a stored terminal receipt is its writer's", async (_, chunk) => {
    for (const order of chunk) {
      seen.orders += 1;
      const server = new FakeServer();
      server.known.add(TARGET);
      const loads = [0, 1].map(() => new FakeLoad(server, { pluginId: PKG, alreadyOpen: true }));
      const writers: Array<{ load: number; value: Receipt }> = [];
      const waiting: Array<Array<() => void>> = [[], []];
      loads.forEach((load, index) => {
        load.gate = (_step: Step) => new Promise<void>((resolve) => waiting[index]!.push(resolve));
        const set = load.kvSet.bind(load);
        load.kvSet = async (key, value) => {
          await set(key, value);
          writers.push({ load: index, value: structuredClone(value) as Receipt });
        };
      });
      const results: Array<AttemptResult | undefined> = [undefined, undefined];
      const runs = loads.map((load, index) =>
        runFirstInstall(load, { pluginId: PKG, version: "1.0.0", manifest: manifest(), palette: "dawn", disposal: disposal() }).then((r) => (results[index] = r)),
      );
      // Release gated calls in the chosen order; a finished or blocked-elsewhere load is skipped.
      let cursor = 0;
      for (let guard = 0; guard < 200 && (results[0] === undefined || results[1] === undefined); guard += 1) {
        await settle(5);
        const pick = order[cursor] ?? (waiting[0]!.length > 0 ? 0 : 1);
        const which = waiting[pick]!.length > 0 ? pick : waiting[1 - pick]!.length > 0 ? 1 - pick : null;
        if (which === null) continue;
        cursor += 1;
        waiting[which]!.shift()!();
      }
      await Promise.all(runs);
      if (loads.every((load) => load.setterCalls.length === 1)) seen.twoSetters += 1;
      if (results.some((r) => r?.kind === "finished" && r.receipt.reason === "superseded-attempt")) seen.superseded += 1;
      if (results.some((r) => r?.kind === "skipped")) seen.skipped += 1;
      for (const load of loads) {
        expect(load.setterCalls.length).toBeLessThanOrEqual(1);
        for (const call of load.setterCalls) expect(call.themeId).toBe(TARGET);
      }
      expect(["default", TARGET]).toContain(server.selection.themeId);
      const final = server.kvOf(PKG).get(RECEIPT_KEY) as Receipt;
      if (final !== undefined && final.outcome !== "attempted") {
        const last = writers.at(-1)!;
        const writerAttempt = writers.find((write) => write.load === last.load && write.value.outcome === "attempted")!.value.attemptId;
        expect(final.attemptId, `order ${order.join("")}`).toBe(writerAttempt);
      }
    }
  });

  it("the orders reach every branch: a skip, a lost reservation, and the narrow double set", () => {
    expect(seen.orders).toBe(924);
    expect(seen.skipped).toBeGreaterThan(0);
    expect(seen.superseded).toBeGreaterThan(0);
    expect(seen.twoSetters).toBeGreaterThan(0);
  });
});

describe("several packages installing at once", () => {
  const two = () => {
    const server = new FakeServer();
    for (const pkg of ["theme-x", "theme-y"]) server.known.add(`plugin:${pkg}:dawn`);
    const x = new FakeLoad(server, { pluginId: "theme-x", alreadyOpen: true });
    const y = new FakeLoad(server, { pluginId: "theme-y", alreadyOpen: true });
    const run = (load: FakeLoad) =>
      runFirstInstall(load, { pluginId: load.pluginId, version: "1.0.0", manifest: manifest(), palette: "dawn", disposal: disposal() });
    return { server, x, y, run };
  };
  const outcome = (server: FakeServer, pkg: string) => (server.kvOf(pkg).get(RECEIPT_KEY) as Receipt).outcome;

  it("row 22: back to back, the later install wins", async () => {
    const { server, x, y, run } = two();
    await run(x);
    await run(y);
    expect(server.selection.themeId).toBe("plugin:theme-y:dawn");
    expect([outcome(server, "theme-x"), outcome(server, "theme-y")]).toEqual(["selected", "selected"]);
  });

  it("row 23: overlapping, X sets before Y's re-read: Y abandons, X stays", async () => {
    const { server, x, y, run } = two();
    let releaseY!: () => void;
    y.on("themeGet", 2, () => new Promise<void>((resolve) => (releaseY = resolve)));
    const pendingY = run(y);
    await settle();
    await run(x);
    releaseY();
    await pendingY;
    expect(server.selection.themeId).toBe("plugin:theme-x:dawn");
    expect(outcome(server, "theme-y")).toBe("abandoned");
  });

  it("rows 24-25: both pass the guard within the window: last writer wins, both say selected", async () => {
    const { server, x, y, run } = two();
    let releaseX!: () => void;
    x.on("themeSet", 1, () => new Promise<void>((resolve) => (releaseX = resolve)));
    const pendingX = run(x);
    await settle();
    // X has passed its guard and called the setter; Y runs entirely before X's write lands.
    await run(y);
    releaseX();
    await pendingX;
    expect(server.selection.themeId).toBe("plugin:theme-x:dawn");
    expect([outcome(server, "theme-x"), outcome(server, "theme-y")]).toEqual(["selected", "selected"]);
  });
});

/** BB's lifecycle for one package, as the receipt probe observed it (rows 1-9). */
class Lifecycle {
  private installed = false;
  private stored: { themeId: string; commits: number } | null = null;
  /** The palettes this package's CSS provides (a missing one makes theme.set fail). */
  palettes = ["dawn", "dusk"];
  current: { load: FakeLoad; dispose: ReturnType<typeof disposal> } | null = null;
  hookRuns = 0;
  constructor(
    readonly server: FakeServer,
    readonly pluginId: string,
  ) {}
  private load(): FakeLoad {
    this.current?.dispose.dispose();
    const load = new FakeLoad(this.server, { pluginId: this.pluginId, alreadyOpen: true });
    this.current = { load, dispose: disposal() };
    return load;
  }
  /** A fresh install runs the hook; an install over an existing row is an in-place update. */
  async install(version = "1.0.0"): Promise<void> {
    const fresh = !this.installed;
    this.installed = true;
    for (const id of this.palettes) this.server.known.add(`plugin:${this.pluginId}:${id}`);
    // BB restores a stored selection of this package's palette on reinstall, by
    // itself, unless another palette was chosen while the package was away.
    if (this.stored !== null && this.server.commits.length === this.stored.commits) this.server.selection.themeId = this.stored.themeId;
    this.stored = null;
    const load = this.load();
    if (fresh) {
      this.hookRuns += 1;
      await attempt(load, { dispose: this.current!.dispose, m: manifest("dawn", version) });
    }
  }
  reload(): void {
    this.load();
  }
  remove(): void {
    this.current?.dispose.dispose();
    this.current = null;
    this.installed = false;
    for (const id of ["dawn", "dusk"]) this.server.known.delete(`plugin:${this.pluginId}:${id}`);
    // The stored id is kept; the effective palette is default while the package is away.
    if (this.server.selection.themeId.startsWith(`plugin:${this.pluginId}:`)) {
      this.stored = { themeId: this.server.selection.themeId, commits: this.server.commits.length };
      this.server.selection.themeId = "default";
    }
  }
}

describe("BB's lifecycle, replayed", () => {
  it("rows 1-9: only the first install selects; later choices survive remove, reinstall, reload and update", async () => {
    const server = new FakeServer();
    const life = new Lifecycle(server, PKG);
    const receipt = () => server.kvOf(PKG).get(RECEIPT_KEY) as Receipt;
    await life.install("1.0.0"); // 1
    expect(server.selection.themeId).toBe(TARGET);
    expect(receipt()).toMatchObject({ outcome: "selected", initialThemeId: "default", attemptedVersion: "1.0.0" });
    const first = structuredClone(receipt());
    server.commit(`plugin:${PKG}:dusk`); // 2
    life.reload(); // 3
    life.reload(); // 4 disable + enable
    await life.install("1.0.1"); // 5 in-place update: no hook
    expect(life.hookRuns).toBe(1);
    expect(server.selection.themeId).toBe(`plugin:${PKG}:dusk`);
    life.remove(); // 6
    expect(server.selection.themeId).toBe("default");
    expect(receipt()).toEqual(first);
    server.commit("nord"); // 7
    await life.install("1.0.2"); // 8: the hook runs and skips on the receipt
    expect(life.hookRuns).toBe(2);
    expect(server.selection.themeId).toBe("nord");
    server.commit(`plugin:${PKG}:dusk`); // 9
    life.remove();
    expect(server.selection.themeId).toBe("default");
    await life.install("1.0.3");
    expect(server.selection.themeId).toBe(`plugin:${PKG}:dusk`);
    expect(receipt()).toEqual(first);
    expect(server.commits.filter((commit) => commit.by === PKG)).toHaveLength(1);
  });

  it("a failed setter is consumed: reinstalling with a working palette does not retry", async () => {
    const server = new FakeServer();
    const life = new Lifecycle(server, PKG);
    life.palettes = ["dusk"];
    await life.install();
    expect(server.kvOf(PKG).get(RECEIPT_KEY)).toMatchObject({ outcome: "failed", reason: "setter-error" });
    life.palettes = ["dawn", "dusk"];
    life.remove();
    await life.install();
    expect(server.selection.themeId).toBe("default");
    expect(server.commits).toEqual([]);
  });

  it("a delayed hook abandons on a manual choice, with events and without them", async () => {
    for (const openAfterMs of [0, Number.POSITIVE_INFINITY]) {
      const { server, load, kv } = setup({ openAfterMs });
      load.on("themeGet", 2, () => {
        // The hook was held up 8 s before its re-read; the person chose at 1 s.
        server.clock.t += 1000;
        server.commit("dracula");
        server.clock.t += 7000;
      });
      await attempt(load);
      expect(receiptOf(kv)).toMatchObject({ outcome: "abandoned" });
      expect(server.selection.themeId).toBe("dracula");
      expect(load.setterCalls).toEqual([]);
    }
  });
});
