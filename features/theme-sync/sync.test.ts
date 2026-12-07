// The theme sync interleaving table (design §6), the rows the service owns:
// 1–6, 10, 11, 17, 22–24 and 27–42. Each row is its steps written out on a
// scriptable BB and a fake clock, over a real SQLite store. A numbered test
// name is the row's number in the design.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { Tx } from "../appearance/store";
import { MIGRATIONS } from "../migrations";
import type { AssetStep } from "./assets";
import { A, B, C, cleanupWorlds, FakeBb, FakeClock, noAssets, okAnswer, settle, world, type World } from "./harness";
import { themeStatus } from "./status";

afterEach(() => cleanupWorlds());

const GLASS = (value: number) => ({ background: { glass: value } });

/** A world with palette A selected and applied (glass 0.4 from A's preset). */
async function appliedA(options: Parameters<typeof world>[0] = {}): Promise<World> {
  const w = world(options);
  w.bb.answers.set("a", okAnswer("a", GLASS(0.4)));
  w.bb.answers.set("b", okAnswer("b", GLASS(0.7)));
  w.bb.select("plugin:acme:a", { silent: true });
  await w.start();
  expect(w.head().activation).toMatchObject({ identity: A });
  expect(w.head().values["background.glass"]).toBe(0.4);
  return w;
}

const fetches = (w: World) => w.bb.counts.preset;

describe("the test database", () => {
  // A row's time goes to the database, not to fsync: under a full-suite run
  // each fsync waited on the disk long enough to hit the per-test limit. The
  // rows model process and service restarts (close and reopen), which do not
  // depend on fsync; only power loss would.
  it("opens as BB opens a plugin's database (WAL, busy timeout, incremental auto_vacuum), without fsync, on the migrated schema", () => {
    const w = world();
    expect(w.db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(w.db.pragma("busy_timeout", { simple: true })).toBe(5000);
    expect(w.db.pragma("synchronous", { simple: true })).toBe(0);
    // Incremental auto_vacuum (2) as BB sets it; it takes effect only on a database created with it.
    expect(w.db.pragma("auto_vacuum", { simple: true })).toBe(2);
    const fresh = new Database(":memory:");
    for (const statement of MIGRATIONS) fresh.exec(statement);
    const schema = (db: Database.Database) => db.prepare("select type, name, sql from sqlite_master order by name").all();
    expect(schema(w.db)).toEqual(schema(fresh));
    fresh.close();
    // Each world has a file of its own.
    expect(world().file).not.toBe(w.file);
  });
});

describe("theme sync: observation and steady state", () => {
  it("1: startup with A applied and unchanged: the start signal, one run, a no-op, no further signal", async () => {
    const w = await appliedA();
    const before = w.head();
    await w.restartService();
    const after = w.head();
    expect(after.revision).toBe(before.revision);
    expect(after.seq).toBe(before.seq);
    expect(after.activation?.appliedAt).toBe(before.activation?.appliedAt);
    // First start: start signal + the publish's signal. Second start: the start signal only.
    expect(w.signals.slice(2)).toEqual([{ seq: before.seq, epoch: before.epoch }]);
    expect(fetches(w)).toBe(2);
  });

  it("2: a hover commits nothing, so there is no event; a poll tick costs three reads and is idle", async () => {
    const w = await appliedA();
    const counts = { ...w.bb.counts };
    await w.clock.ticks(1);
    expect(w.bb.counts.themeGet - counts.themeGet).toBe(1);
    expect(w.bb.counts.catalog - counts.catalog).toBe(1);
    expect(w.bb.counts.list - counts.list).toBe(1);
    expect(fetches(w)).toBe(counts.preset);
    expect(w.sync.state().phase).toBe("idle");
  });

  it("2 (plain): a poll tick on a plain palette costs two reads", async () => {
    const w = world();
    await w.start();
    const counts = { ...w.bb.counts };
    await w.clock.ticks(1);
    expect([w.bb.counts.themeGet - counts.themeGet, w.bb.counts.catalog - counts.catalog, w.bb.counts.list - counts.list]).toEqual([1, 1, 0]);
  });

  it("3: an unrelated config change: one observation, idle, no fetch, no revision", async () => {
    const w = await appliedA();
    const before = w.head();
    w.bb.emit("system:config-changed");
    await settle();
    expect(fetches(w)).toBe(1);
    expect(w.head().revision).toBe(before.revision);
  });

  it("4: ten events in a burst while B's run is in flight: one run, one fetch, one follow-up observation that is idle", async () => {
    const w = await appliedA();
    const gate = w.bb.hold();
    const generation = w.generation();
    w.bb.select("plugin:acme:b");
    await settle();
    for (let event = 0; event < 10; event += 1) w.bb.emit("system:config-changed");
    await settle();
    const reads = w.bb.counts.themeGet;
    gate.release();
    w.bb.gate = null;
    await settle();
    expect(w.head().activation).toMatchObject({ identity: B });
    expect(w.bb.presetCalls).toEqual(["a", "b"]);
    expect(w.generation()).toBe(generation + 1);
    // The run's pre-commit re-check, then exactly one follow-up observation.
    expect(w.bb.counts.themeGet - reads).toBe(2);
  });

  it("5: an event lost: the 10 s poll sees the change and applies it", async () => {
    const w = await appliedA();
    w.bb.select("plugin:acme:b", { silent: true });
    await settle();
    expect(w.head().activation).toMatchObject({ identity: A });
    await w.clock.ticks(1);
    expect(w.head().activation).toMatchObject({ identity: B });
  });

  it("6: a reconnect observes: idle when nothing changed, a run when the selection changed while down", async () => {
    const w = await appliedA();
    w.bb.emit("realtime:connection", { reconnected: true, state: "connected", reconnectDelayMs: null });
    await settle();
    expect(fetches(w)).toBe(1);
    w.bb.select("plugin:acme:b", { silent: true });
    w.bb.emit("realtime:connection", { reconnected: false, state: "connected", reconnectDelayMs: null });
    await settle();
    expect(w.head().activation).toMatchObject({ identity: A });
    w.bb.emit("realtime:connection", { reconnected: true, state: "connected", reconnectDelayMs: null });
    await settle();
    expect(w.head().activation).toMatchObject({ identity: B });
  });

  describe("6, an outage as BB 0.51 reports it: every connecting attempt is marked a reconnect", () => {
    // BbRealtimeClient (bb-app 0.51.0): the unexpected close, then for each attempt connecting with
    // reconnected true, and disconnected again while it fails; the attempt that opens is connected
    // with reconnected true. So an outage of n attempts wakes the engine n + 1 times. A new
    // realtime:connection listener is sent the last event in a microtask (replayLast).
    async function outage(w: World, attempts: number, during: (attempt: number) => void = () => {}): Promise<void> {
      const connection = (state: string, reconnected: boolean, reconnectDelayMs: number | null) =>
        w.bb.emit("realtime:connection", { state, reconnected, reconnectDelayMs });
      let delay = 1000;
      connection("disconnected", false, delay);
      await settle();
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        during(attempt);
        connection("connecting", true, null);
        await settle();
        if (attempt < attempts) {
          delay = Math.min(delay * 1.5, 30_000);
          connection("disconnected", false, delay);
          await settle();
        }
      }
      connection("connected", true, null);
      await settle();
    }
    const replayLast = (w: World, last: { state: string; reconnected: boolean }) => {
      w.bb.onSubscribe = (event) => {
        if (event === "realtime:connection") queueMicrotask(() => w.bb.emit("realtime:connection", { ...last, reconnectDelayMs: null }));
      };
    };
    const runs = (w: World) => [w.generation(), fetches(w)];

    it("nothing changed: n + 1 wakes start no run", async () => {
      const w = await appliedA();
      const before = runs(w);
      await outage(w, 5);
      expect(runs(w)).toEqual(before);
      expect(w.head().activation).toMatchObject({ identity: A });
    });

    it("the selection moved while down: one run, on the first wake that sees it", async () => {
      const w = await appliedA();
      const [generation, fetched] = runs(w);
      await outage(w, 5, (attempt) => {
        if (attempt === 2) w.bb.select("plugin:acme:b", { silent: true });
      });
      expect(runs(w)).toEqual([generation + 1, fetched + 1]);
      expect(w.head().activation).toMatchObject({ identity: B });
      expect(w.sync.state().lastRun).toMatchObject({ cause: "reconnect", identity: B });
    });

    it("reads fail until connected: no run while down, one after", async () => {
      const w = await appliedA();
      const [generation, fetched] = runs(w);
      let down = true;
      w.bb.onThemeGet = () => (down ? "fail" : undefined);
      await outage(w, 5, (attempt) => {
        if (attempt === 5) {
          w.bb.select("plugin:acme:b", { silent: true });
          down = false;
        }
      });
      expect(runs(w)).toEqual([generation + 1, fetched + 1]);
      expect(w.head().activation).toMatchObject({ identity: B });
    });

    it("a run in flight across the attempts: the wakes join it and add no run", async () => {
      const w = await appliedA();
      const gate = w.bb.hold();
      w.bb.select("plugin:acme:b");
      await settle();
      const during = runs(w);
      await outage(w, 5);
      gate.release();
      await settle();
      expect(runs(w)).toEqual(during);
      expect(w.head().activation).toMatchObject({ identity: B });
    });

    for (const state of ["connected", "connecting"]) {
      it(`a service restart replays the last event (${state}): the start's own run, and no other`, async () => {
        const plain = await appliedA();
        const before = runs(plain);
        await plain.restartService();
        const started = runs(plain).map((value, at) => value - before[at]!);
        const w = await appliedA();
        replayLast(w, { state, reconnected: true });
        const replayedBefore = runs(w);
        await w.restartService();
        expect(runs(w).map((value, at) => value - replayedBefore[at]!)).toEqual(started);
      });
    }
  });

  it("10: two observations race and the older read returns last: it is dropped", async () => {
    const w = await appliedA();
    let releaseOld!: () => void;
    const old = new Promise<void>((resolve) => (releaseOld = resolve));
    const baseline = w.bb.counts.themeGet;
    const original = w.bb.host.themeGet;
    w.bb.host.themeGet = async (signal) => {
      const read = w.bb.counts.themeGet + 1 - baseline;
      if (read === 1) {
        const theme = { themeId: w.bb.themeId };
        w.bb.counts.themeGet += 1;
        await old;
        return theme;
      }
      return original(signal);
    };
    w.bb.select("plugin:other:c");
    await settle();
    w.bb.select("plugin:acme:b");
    await settle();
    releaseOld();
    await settle();
    expect(w.head().activation).toMatchObject({ identity: B });
    expect(w.bb.presetCalls.slice(1)).toEqual(["b"]);
  });

  it("10 (re-check): a run whose selection moved before its commit is superseded and wakes; the newer selection applies", async () => {
    const w = await appliedA();
    w.bb.onPreset = (localId) => {
      if (localId === "b") w.bb.select("plugin:acme:a", { silent: true });
    };
    w.bb.select("plugin:acme:b");
    await settle();
    w.bb.onPreset = null;
    expect(w.head().activation).toMatchObject({ identity: A });
    expect(w.bb.presetCalls).toEqual(["a", "b", "a"]);
  });

  it("11: a selection made after the run's re-check commits after it: the layers converge", async () => {
    const w = await appliedA();
    let reads = 0;
    w.bb.onThemeGet = () => {
      reads += 1;
      // The run's re-check (its second read) still names B; then the person picks C.
      if (reads === 2) queueMicrotask(() => w.bb.select("plugin:other:c"));
    };
    w.bb.answers.set("c", okAnswer("c", GLASS(0.9)));
    w.bb.select("plugin:acme:b");
    await settle();
    expect(w.head().activation).toMatchObject({ identity: C });
    expect(w.head().values["background.glass"]).toBe(0.9);
  });

  it("17: a plugin reload mid-run: the service signal aborts the run, nothing is written; the new instance applies", async () => {
    const w = await appliedA();
    const before = w.head();
    w.bb.hold();
    w.bb.select("plugin:acme:b");
    await settle();
    await w.stop();
    w.bb.gate!.release();
    w.bb.gate = null;
    await settle();
    expect(w.head().revision).toBe(before.revision);
    expect(w.head().activation).toMatchObject({ identity: A });
    await w.restartService();
    expect(w.head().activation).toMatchObject({ identity: B });
  });
});

describe("theme sync: suppliers away, holds and failures", () => {
  it("22: A's package is removed (BB reports default, A unlisted): held for 60 s, then the fold; reinstalled, a switch to shipped A", async () => {
    const w = await appliedA();
    w.edit({ "background.glass": 0.2 });
    const generation = w.generation();
    w.bb.setPlugin("acme", null);
    w.bb.select("default");
    await settle();
    expect(w.sync.state().phase).toBe("holding");
    await w.clock.ticks(5);
    expect(w.generation()).toBe(generation);
    expect(w.head().activation).toMatchObject({ identity: A });
    await w.clock.ticks(1);
    expect(w.head().activation).toBeNull();
    expect(w.head().layers.base).toMatchObject({ "background.glass": 0.2 });
    w.bb.setPlugin("acme", {});
    w.bb.select("plugin:acme:a");
    await settle();
    expect(w.head().activation).toMatchObject({ identity: A });
    expect(w.head().values["background.glass"]).toBe(0.4);
  });

  it("23: A's supplier is starting while theme.get names A: waiting, no claim, no fetch; running again, idle", async () => {
    const w = await appliedA();
    const generation = w.generation();
    w.bb.setPlugin("acme", { status: "starting" });
    w.bb.emit("system:changed");
    await settle();
    expect(w.sync.state().phase).toBe("waiting_supplier");
    await w.clock.ticks(3);
    expect([w.generation(), fetches(w)]).toEqual([generation, 1]);
    w.bb.setPlugin("acme", {});
    await w.clock.ticks(1);
    expect([w.generation(), fetches(w)]).toEqual([generation, 1]);
    expect(w.sync.state().phase).toBe("idle");
  });

  it("24: Retry clicked while the selection moves to B: the request is superseded; B runs", async () => {
    const w = await appliedA();
    w.bb.answers.set("a", { error: "invalid_output" });
    w.bb.emit("system:changed");
    w.bb.setPlugin("acme", { version: "1.0.1" });
    await w.clock.ticks(1);
    expect(w.sync.state().lastError).toMatchObject({ reason: "invalid_envelope" });
    w.bb.select("plugin:acme:b", { silent: true });
    const answer = await w.sync.request("retry");
    expect(answer).toEqual({ kind: "superseded" });
    await settle();
    expect(w.head().activation).toMatchObject({ identity: B });
  });

  it("27: two processes start at once: the higher generation commits; the other is superseded and wakes once", async () => {
    const one = await appliedA();
    await one.stop();
    const two = world({ file: one.file, bb: one.bb, clock: one.clock });
    one.bb.select("plugin:acme:b", { silent: true });
    const gate = one.bb.hold();
    await one.start();
    await two.start();
    const observed = one.bb.counts.themeGet;
    gate.release();
    one.bb.gate = null;
    await settle();
    expect(one.head().activation).toMatchObject({ identity: B });
    expect(one.head().revision).toBe(two.head().revision);
    // The superseded instance observed once more, at once (not 10 s later), and found B applied.
    expect(one.bb.counts.themeGet - observed).toBeGreaterThanOrEqual(3);
    expect(one.bb.presetCalls.filter((id) => id === "b")).toHaveLength(2);
  });

  it("28 (T1): a same-version reload (updatedAt changes): one fetch, a no-op, then idle; one fetch in ten ticks", async () => {
    const w = await appliedA();
    const before = w.head();
    w.bb.setPlugin("acme", { updatedAt: "2026-12-02T00:00:00.000Z" });
    w.bb.emit("system:changed");
    await w.clock.ticks(10);
    expect(fetches(w)).toBe(2);
    const after = w.head();
    expect([after.revision, after.seq, after.activation?.appliedAt]).toEqual([before.revision, before.seq, before.activation?.appliedAt]);
    expect(w.signals).toHaveLength(2);
  });

  it("29 (T1): as 28, then a service restart: the startup run fetches once, a no-op; later ticks idle", async () => {
    const w = await appliedA();
    w.bb.setPlugin("acme", { updatedAt: "2026-12-02T00:00:00.000Z" });
    await w.clock.ticks(2);
    await w.restartService();
    await w.clock.ticks(10);
    expect(fetches(w)).toBe(3);
  });

  it("30 (T2): A reloads for 25 s with default reported: held with no claim; A runs and is named again: idle; the edit kept throughout", async () => {
    const w = await appliedA();
    w.edit({ "background.glass": 0.2 });
    const generation = w.generation();
    w.bb.setPlugin("acme", { status: "starting" });
    w.bb.select("default");
    await w.clock.advance(25_000);
    expect(w.sync.state().phase).toBe("holding");
    expect([w.generation(), w.head().claim, w.head().switchPending]).toEqual([generation, A, false]);
    expect(w.head().sources["background.glass"]).toBe("edit");
    w.bb.setPlugin("acme", {});
    w.bb.select("plugin:acme:a");
    await settle();
    expect(w.generation()).toBe(generation);
    expect(w.head().values["background.glass"]).toBe(0.2);
    expect(w.sync.state().hold).toBeNull();
  });

  it("31 (T2): an update removes and re-adds the package within the bound: held throughout; then a refresh that keeps the edit", async () => {
    const w = await appliedA();
    w.edit({ "background.glass": 0.2 });
    w.bb.answers.set("a", okAnswer("a", { background: { glass: 0.4, fit: "contain" } }));
    w.bb.setPlugin("acme", null);
    w.bb.select("default");
    await w.clock.ticks(2);
    w.bb.setPlugin("acme", { status: "starting", version: "1.1.0" });
    await w.clock.ticks(1);
    expect(w.head().claim).toBe(A);
    w.bb.setPlugin("acme", { version: "1.1.0" });
    w.bb.select("plugin:acme:a");
    await settle();
    expect(w.head().values).toMatchObject({ "background.glass": 0.2, "background.fit": "contain" });
    expect(w.head().activation?.supplier?.version).toBe("1.1.0");
  });

  it("32 (T2): a true uninstall: held 60 s, then the plain claim and the fold: glass 0.2 moves into the base", async () => {
    const w = await appliedA();
    w.edit({ "background.glass": 0.2 });
    w.bb.setPlugin("acme", null);
    w.bb.select("default");
    await w.clock.ticks(5);
    expect(w.head().activation).not.toBeNull();
    await w.clock.ticks(1);
    expect(w.head()).toMatchObject({ activation: null, claim: "plain:default", layers: { base: { "background.glass": 0.2 } } });
  });

  it("33 (T2): an explicit switch to default while A runs is not held: the fold at once", async () => {
    const w = await appliedA();
    w.bb.select("default");
    await settle();
    expect(w.head()).toMatchObject({ activation: null, claim: "plain:default" });
  });

  it("34 (T3): A answers unknown_method while it starts a reload: supplier_unreachable, nothing folded, a retry scheduled", async () => {
    const w = await appliedA();
    const before = w.head();
    w.bb.answers.delete("a");
    w.bb.onPreset = () => w.bb.setPlugin("acme", { status: "starting" });
    await w.sync.request("reapply");
    expect(w.head().revision).toBe(before.revision);
    expect(w.head().activation).toMatchObject({ identity: A, digest: before.activation?.digest });
    expect(w.sync.state()).toMatchObject({ phase: "waiting_retry", lastError: { reason: "supplier_unreachable" } });
  });

  it("34 (T3, other fingerprint): A re-read as running at a different updatedAt after unknown_method: supplier_unreachable, nothing folded, a retry", async () => {
    const w = await appliedA();
    const before = w.head();
    w.bb.answers.delete("a");
    w.bb.onPreset = () => w.bb.setPlugin("acme", { updatedAt: "2026-12-03T00:00:00.000Z" });
    await w.sync.request("reapply");
    expect(w.head().revision).toBe(before.revision);
    expect(w.head().activation).toMatchObject({ identity: A, digest: before.activation?.digest });
    expect(w.sync.state()).toMatchObject({ phase: "waiting_retry", lastError: { reason: "supplier_unreachable" } });
  });

  it("34 (T3, hung re-read): the plugins.list re-read after unknown_method never answers: supplier_unreachable within the read bound, a retry", async () => {
    const w = await appliedA();
    const before = w.head();
    w.bb.answers.delete("a");
    w.bb.onPreset = () => {
      const from = w.bb.counts.list;
      w.bb.onList = (count) => (count === from + 1 ? "hang" : undefined);
    };
    const reply = w.sync.request("reapply");
    await settle();
    await w.clock.advance(10_000);
    expect(await reply).toMatchObject({ kind: "ran", outcome: { kind: "failed", reason: "supplier_unreachable" } });
    expect(w.head().revision).toBe(before.revision);
    expect(w.sync.state().phase).toBe("waiting_retry");
  });

  it("34 (T3, confirmed): unknown_method with the same running supplier before and after: plain, the fold", async () => {
    const w = await appliedA();
    w.bb.answers.delete("a");
    await w.sync.request("reapply");
    expect(w.head()).toMatchObject({ activation: null, claim: A });
  });

  it("35 (T4): A→B→A, B never published, A's return is unreachable: nothing commits, the switch stays pending, retried; success restores shipped A", async () => {
    const w = await appliedA();
    w.edit({ "background.glass": 0.2 });
    w.bb.answers.set("b", "hang");
    w.bb.select("plugin:acme:b");
    await settle();
    w.bb.answers.set("a", { error: "plugin_not_running" });
    w.bb.select("plugin:acme:a");
    await settle();
    expect(w.head()).toMatchObject({ claim: A, switchPending: true, values: { "background.glass": 0.2 } });
    expect(w.sync.state()).toMatchObject({ phase: "waiting_retry", retry: { attempt: 1 } });
    w.bb.answers.set("a", okAnswer("a", GLASS(0.4)));
    await w.clock.advance(2_000);
    expect(w.head()).toMatchObject({ switchPending: false, values: { "background.glass": 0.4 }, layers: { edits: {} } });
  });

  it.each(["process", "service"] as const)(
    "20: a crash after the commit, before its signal, then a %s restart: the new snapshot, and exactly one signal (the start signal, at the head's seq)",
    async (restart) => {
      let crash = false;
      // The process dies right after the commit: the service is stopped there, so nothing after it runs.
      const w: World = await appliedA({
        fault: (point) => {
          if (crash && point === "after-commit") {
            w.close();
            throw new Error("crash after commit");
          }
        },
      });
      crash = true;
      const sent = w.signals.length;
      w.bb.select("plugin:acme:b");
      await settle();
      const committed = w.head();
      expect(committed.activation).toMatchObject({ identity: B });
      expect(w.signals).toHaveLength(sent);
      crash = false;
      let after: World;
      if (restart === "service") {
        await w.restartService();
        after = w;
      } else {
        await w.stop();
        w.db.close();
        after = world({ file: w.file, bb: w.bb, clock: w.clock });
        await after.start();
      }
      const head = after.head();
      // The startup run found B's digest unchanged: no new revision.
      expect([head.revision, head.seq, head.activation?.appliedAt]).toEqual([committed.revision, committed.seq, committed.activation?.appliedAt]);
      const since = restart === "service" ? after.signals.slice(sent) : after.signals;
      expect(since).toEqual([{ seq: head.seq, epoch: head.epoch }]);
    },
  );

  it("a signal the commit step skips (before-signal) is sent when the run ends, once", async () => {
    const w = await appliedA({ fault: (point) => (point === "before-signal" ? "drop" : undefined) });
    const head = w.head();
    expect(w.signals).toEqual([w.signals[0], { seq: head.seq, epoch: head.epoch }]);
  });

  it("a feature's own commit, signalled on its channels right after the last signal, is not signalled again on every channel", async () => {
    const w = await appliedA();
    const sent = w.signals.length;
    w.edit({ "background.glass": 0.2 });
    const head = w.head();
    w.sync.featureSignalled({ seq: head.seq, epoch: head.epoch });
    await w.clock.ticks(2);
    expect(w.signals).toHaveLength(sent);
    // Two in a row: each follows the last.
    w.edit({ "background.glass": 0.3 });
    w.sync.featureSignalled({ seq: w.head().seq, epoch: w.head().epoch });
    w.edit({ "background.glass": 0.2 });
    w.sync.featureSignalled({ seq: w.head().seq, epoch: w.head().epoch });
    await w.clock.ticks(1);
    expect(w.signals).toHaveLength(sent);
  });

  it("a feature's commit after one nobody signalled is still signalled on every channel at the next tick", async () => {
    const w = await appliedA();
    const sent = w.signals.length;
    w.edit({ "background.glass": 0.2 });
    w.edit({ "background.glass": 0.3 });
    const head = w.head();
    w.sync.featureSignalled({ seq: head.seq, epoch: head.epoch });
    await w.clock.ticks(1);
    expect(w.signals.slice(sent)).toEqual([{ seq: head.seq, epoch: head.epoch }]);
  });

  it("a feature's signal from another epoch, or for a seq already signalled, moves nothing", async () => {
    const w = await appliedA();
    const sent = w.signals.length;
    const before = w.head();
    w.sync.featureSignalled({ seq: before.seq + 5, epoch: before.epoch });
    w.edit({ "background.glass": 0.2 });
    const head = w.head();
    w.sync.featureSignalled({ seq: head.seq, epoch: "another" });
    await w.clock.ticks(1);
    expect(w.signals.slice(sent)).toEqual([{ seq: head.seq, epoch: head.epoch }]);
  });

  it("a feature's signal at or behind the last signal leaves the record where it is: the next tick signals nothing", async () => {
    const w = await appliedA();
    const sent = w.signals.length;
    const head = w.head();
    w.sync.featureSignalled({ seq: head.seq, epoch: head.epoch });
    w.sync.featureSignalled({ seq: head.seq - 1, epoch: head.epoch });
    await w.clock.ticks(2);
    expect(w.signals).toHaveLength(sent);
  });

  it("a feature's signal while the service is stopped is ignored; the next start signals the head", async () => {
    const w = await appliedA();
    await w.stop();
    w.signals.splice(0);
    w.edit({ "background.glass": 0.2 });
    const head = w.head();
    w.sync.featureSignalled({ seq: head.seq, epoch: head.epoch });
    await w.start();
    expect(w.signals[0]).toEqual({ seq: head.seq, epoch: head.epoch });
  });

  it("36 (T5): the run's signal is lost on the way; a service restart in the same process sends the head's seq once", async () => {
    const w = await appliedA();
    w.signals.splice(0);
    // B's publish signal is lost in transport: the publish returned, so the service cannot know.
    w.loseSignals = true;
    w.bb.select("plugin:acme:b");
    await settle();
    w.loseSignals = false;
    const head = w.head();
    expect(head.activation).toMatchObject({ identity: B });
    await w.clock.ticks(3);
    expect(w.signals).toEqual([]);
    await w.restartService();
    expect(w.signals).toEqual([{ seq: head.seq, epoch: head.epoch }]);
  });

  it("37 (N1): A disabled while theme.get names A: waiting, no fetch, no fold over ticks; re-enabled: idle, or a refresh if the fingerprint changed", async () => {
    const w = await appliedA();
    w.bb.setPlugin("acme", { enabled: false, status: "disabled" });
    await w.clock.ticks(10);
    expect(fetches(w)).toBe(1);
    expect(w.head().activation).toMatchObject({ identity: A });
    expect(w.sync.state().phase).toBe("waiting_supplier");
    w.bb.setPlugin("acme", {});
    await w.clock.ticks(2);
    expect(fetches(w)).toBe(1);
    w.bb.setPlugin("acme", { enabled: false, status: "disabled" });
    await w.clock.ticks(1);
    w.bb.setPlugin("acme", { version: "1.0.1" });
    await w.clock.ticks(1);
    expect(fetches(w)).toBe(2);
  });

  it("38 (N2): superseded by another process's claim with no newer run here: one wake in the same turn", async () => {
    const w = await appliedA();
    w.bb.hold();
    w.bb.setPlugin("acme", { version: "1.0.1" });
    w.bb.emit("system:changed");
    await settle();
    w.store.claim(A);
    const reads = w.bb.counts.themeGet;
    w.bb.gate!.release();
    w.bb.gate = null;
    await settle();
    expect(w.bb.counts.themeGet).toBeGreaterThan(reads);
    expect(w.head().activation?.supplier?.version).toBe("1.0.1");
  });

  it("39 (N4): theme.get times out on a poll tick: a skipped tick, nothing claimed; the next tick observes normally", async () => {
    const w = await appliedA();
    const generation = w.generation();
    w.bb.select("plugin:acme:b", { silent: true });
    w.bb.onThemeGet = () => "hang";
    await w.clock.advance(10_000);
    await w.clock.advance(10_000);
    expect(w.generation()).toBe(generation);
    expect(w.sync.state().lastError).toBeNull();
    w.bb.onThemeGet = null;
    await w.clock.ticks(1);
    expect(w.head().activation).toMatchObject({ identity: B });
  });

  it("40 (R1): A→B→A, B never published, A answers invalid_preset: nothing commits; one fetch in ten ticks; an update runs it again and restores shipped A", async () => {
    const w = await appliedA();
    w.edit({ "background.glass": 0.2 });
    w.bb.answers.set("b", "hang");
    w.bb.select("plugin:acme:b");
    await settle();
    w.bb.answers.set("a", okAnswer("a", { background: { glass: 7 } }));
    w.bb.select("plugin:acme:a");
    await settle();
    const fetched = fetches(w);
    await w.clock.ticks(10);
    expect(fetches(w)).toBe(fetched);
    expect(w.head()).toMatchObject({ claim: A, switchPending: true, values: { "background.glass": 0.2 } });
    expect(w.sync.state().lastError).toMatchObject({ reason: "invalid_preset" });
    w.bb.answers.set("a", okAnswer("a", GLASS(0.4)));
    w.bb.setPlugin("acme", { version: "1.0.1" });
    await w.clock.ticks(1);
    expect(w.head()).toMatchObject({ switchPending: false, values: { "background.glass": 0.4 }, layers: { edits: {} } });
  });

  it("41 (R2): B applied; A selected while its plugin is disabled: a failed activation; enabled with the same version: fetched and published, keeping edits made in between", async () => {
    const w = world();
    w.bb.answers.set("b", okAnswer("b", GLASS(0.7)));
    w.bb.answers.set("c", okAnswer("c", GLASS(0.3)));
    w.bb.select("plugin:other:c", { silent: true });
    await w.start();
    expect(w.head().activation).toMatchObject({ identity: C });
    w.bb.answers.set("a", okAnswer("a", GLASS(0.4)));
    w.bb.setPlugin("acme", { enabled: false, status: "disabled" });
    w.bb.select("plugin:acme:a");
    await settle();
    expect(w.head().activation).toMatchObject({ identity: A, failure: { reason: "supplier_unreachable" } });
    w.edit({ "background.fit": "contain" });
    const fetched = fetches(w);
    await w.clock.ticks(5);
    expect(fetches(w)).toBe(fetched);
    w.bb.setPlugin("acme", {});
    await w.clock.ticks(1);
    expect(fetches(w)).toBe(fetched + 1);
    expect(w.head()).toMatchObject({ values: { "background.glass": 0.4, "background.fit": "contain" } });
    expect(w.head().activation?.failure).toBeUndefined();
  });

  it("42 (R3): held; one poll shows A running while default is still reported: confirming, no claim; the next names A: kept", async () => {
    const w = await appliedA();
    w.edit({ "background.glass": 0.2 });
    const generation = w.generation();
    w.bb.setPlugin("acme", { status: "starting" });
    w.bb.select("default");
    await w.clock.ticks(1);
    w.bb.setPlugin("acme", {});
    await w.clock.ticks(1);
    expect(w.sync.state().hold).toMatchObject({ confirming: true });
    expect(w.generation()).toBe(generation);
    w.bb.select("plugin:acme:a", { silent: true });
    await w.clock.ticks(1);
    expect(w.generation()).toBe(generation);
    expect(w.head().values["background.glass"]).toBe(0.2);
  });

  it("42 (R3, variant): the next poll still reports default with A running: the plain claim and the fold, one poll later", async () => {
    const w = await appliedA();
    w.edit({ "background.glass": 0.2 });
    w.bb.setPlugin("acme", { status: "starting" });
    w.bb.select("default");
    await w.clock.ticks(1);
    w.bb.setPlugin("acme", {});
    await w.clock.ticks(1);
    expect(w.head().activation).not.toBeNull();
    await w.clock.ticks(1);
    expect(w.head()).toMatchObject({ activation: null, layers: { base: { "background.glass": 0.2 } } });
  });
});

describe("theme sync: bounded runs and lost signals", () => {
  it("39 (in a run): a re-check theme.get that never answers ends the run within the read bound: B applies, then a lost-event C", async () => {
    const w = await appliedA();
    // B selected, its event lost; the poll's run reaches its re-check, which hangs once.
    w.bb.onPreset = (localId) => {
      if (localId !== "b") return;
      w.bb.onPreset = null;
      const from = w.bb.counts.themeGet;
      w.bb.onThemeGet = (count) => (count === from + 1 ? "hang" : undefined);
    };
    w.bb.select("plugin:acme:b", { silent: true });
    await w.clock.ticks(1);
    expect(w.sync.state().phase).toBe("running");
    // B stays selected: polls only find B running, so only the bound can end the run.
    await w.clock.advance(10_000);
    expect(w.head().activation).toMatchObject({ identity: B });
    // Then C is selected, its event lost too, and its run's re-check hangs as well.
    w.bb.onPreset = (localId) => {
      if (localId !== "c") return;
      w.bb.onPreset = null;
      const from = w.bb.counts.themeGet;
      w.bb.onThemeGet = (count) => (count === from + 1 ? "hang" : undefined);
    };
    w.bb.answers.set("c", okAnswer("c", GLASS(0.9)));
    w.bb.select("plugin:other:c", { silent: true });
    await w.clock.advance(10_000);
    await w.clock.ticks(1);
    expect(w.head().activation).toMatchObject({ identity: C });
    expect(w.head().values["background.glass"]).toBe(0.9);
  });

  it("39 (in a run, moved): the selection moves to C during B's hung re-check: nothing commits for B, the run is superseded, C is claimed", async () => {
    const w = await appliedA();
    w.bb.answers.set("c", okAnswer("c", GLASS(0.9)));
    w.bb.onPreset = (localId) => {
      if (localId !== "b") return;
      w.bb.onPreset = null;
      const from = w.bb.counts.themeGet;
      // The re-check hangs, and so does the next poll's read (it fires first, at the same instant as the
      // bound), so only the bound can end B's run.
      w.bb.onThemeGet = (count) => (count === from + 1 || count === from + 2 ? "hang" : undefined);
      // The event of this selection is lost.
      w.bb.select("plugin:other:c", { silent: true });
    };
    const revisions = () => w.db.prepare("SELECT count(*) FROM appearance_revision").pluck().get() as number;
    const before = revisions();
    w.bb.select("plugin:acme:b");
    await settle();
    expect(w.sync.state().phase).toBe("running");
    await w.clock.advance(10_000);
    expect(w.head().activation).toMatchObject({ identity: C });
    // One revision: C's. B never committed.
    expect(revisions()).toBe(before + 1);
  });

  it("invariant 2: a lost-event switch to C while B's run is slow is claimed within one poll", async () => {
    let release!: () => void;
    const slow: AssetStep = {
      prepare: (input) =>
        input.identity !== B
          ? noAssets.prepare(input)
          : new Promise((resolve, reject) => {
              release = () => resolve({ ok: true, layer: {}, identities: {}, assets: {} });
              input.signal.addEventListener("abort", () => reject(input.signal.reason), { once: true });
            }),
    };
    const w = await appliedA({ assets: slow });
    // B's event is lost too: the poll's own wake starts B's run.
    w.bb.select("plugin:acme:b", { silent: true });
    await w.clock.ticks(1);
    expect(w.sync.state().phase).toBe("running");
    w.bb.answers.set("c", okAnswer("c", GLASS(0.9)));
    w.bb.select("plugin:other:c", { silent: true });
    await w.clock.ticks(1);
    expect(w.head().claim).toBe(C);
    expect(w.head().activation).toMatchObject({ identity: C });
    release();
  });

  it("the asset step never finishes: the run fails with timeout at the asset bound, the snapshot kept, a retry", async () => {
    const stuck: AssetStep = {
      prepare: (input) => (input.identity !== B ? noAssets.prepare(input) : new Promise(() => {})),
    };
    const w = await appliedA({ assets: stuck });
    const before = w.head();
    w.bb.select("plugin:acme:b");
    await settle();
    expect(w.sync.state().phase).toBe("running");
    await w.clock.advance(120_000);
    expect(w.sync.state()).toMatchObject({ phase: "waiting_retry", lastError: { reason: "timeout" } });
    expect(w.head().activation).toMatchObject({ identity: B, failure: { reason: "timeout" } });
    expect(w.head().revision).toBeGreaterThan(before.revision);
  });

  it("20 (in process): a throw between the commit and its signal: the head's seq is signalled once, no retry, and status does not blame the supplier", async () => {
    let throwOnce = false;
    const w = await appliedA({
      fault: (point) => {
        if (throwOnce && point === "after-commit") {
          throwOnce = false;
          throw new Error("publish failed");
        }
      },
    });
    throwOnce = true;
    const sent = w.signals.length;
    w.bb.select("plugin:acme:b");
    await settle();
    const head = w.head();
    expect(head.activation).toMatchObject({ identity: B });
    expect(w.signals.slice(sent)).toEqual([{ seq: head.seq, epoch: head.epoch }]);
    const state = w.sync.state();
    expect(state.lastError?.reason).not.toBe("supplier_unreachable");
    expect(state.retry).toBeNull();
    const status = themeStatus(head, state, { fold: null, supplier: null });
    expect(status.reason).not.toBe("supplier_unreachable");
    const fetched = fetches(w);
    await w.clock.ticks(12);
    expect(fetches(w)).toBe(fetched);
    expect(w.signals.slice(sent)).toHaveLength(1);
  });
});

describe("theme sync: one service object across restarts", () => {
  it("a restart carries no failure from before into status: the startup run's memory starts empty", async () => {
    const w = await appliedA();
    w.bb.answers.set("b", { error: "plugin_not_running" });
    w.bb.select("plugin:acme:b");
    await settle();
    expect(w.sync.state().lastError).toMatchObject({ reason: "supplier_unreachable" });
    w.bb.answers.set("b", okAnswer("b", GLASS(0.7)));
    w.bb.hold();
    await w.restartService();
    const state = w.sync.state();
    expect(state.phase).toBe("running");
    expect([state.lastError, state.last, state.retry]).toEqual([null, null, null]);
  });

  it("a start whose setup throws leaves no subscription; the next start subscribes once", async () => {
    const w = await appliedA();
    await w.stop();
    w.bb.onSubscribe = (event) => {
      if (event === "system:changed") throw new Error("subscribe failed");
    };
    await expect(w.sync.start(new AbortController().signal)).rejects.toThrow("subscribe failed");
    expect(w.bb.listenerCount).toBe(0);
    expect(w.clock.pending).toBe(0);
    w.bb.onSubscribe = null;
    await w.start();
    expect(w.bb.listenerCount).toBe(3);
    const reads = w.bb.counts.themeGet;
    w.bb.emit("system:config-changed");
    await settle();
    expect(w.bb.counts.themeGet).toBe(reads + 1);
  });

  it("an older start's stop does not tear down a newer start begun in the same turn", async () => {
    const w = await appliedA();
    await w.stop();
    const first = new AbortController();
    const firstRun = w.sync.start(first.signal);
    await settle();
    first.abort(new Error("restart"));
    const second = new AbortController();
    const secondRun = w.sync.start(second.signal);
    await firstRun;
    await settle();
    expect(w.sync.state().phase).not.toBe("stopped");
    expect(w.bb.listenerCount).toBe(3);
    w.bb.select("plugin:acme:b");
    await settle();
    expect(w.head().activation).toMatchObject({ identity: B });
    second.abort(new Error("done"));
    await secondRun;
    expect(w.bb.listenerCount).toBe(0);
  });
});

describe("theme sync: one commit path, every commit signalled", () => {
  /** Each place the service commits, and how a test reaches it from A applied. */
  const SITES: Record<string, { arrange?: (w: World) => void; act: (w: World) => void }> = {
    publish: { act: (w) => w.bb.select("plugin:acme:b") },
    "failed activation": {
      arrange: (w) => w.bb.answers.set("b", { error: "invalid_output" }),
      act: (w) => w.bb.select("plugin:acme:b"),
    },
    fold: { act: (w) => w.bb.select("default") },
    // The failure committed outside a run when the selected theme's plugin is down; it stays down.
    "not running": {
      arrange: (w) => w.bb.setPlugin("other", { status: "starting" }),
      act: (w) => w.bb.select("plugin:other:c"),
    },
  };
  const POINTS = ["before-commit", "after-commit", "before-signal"] as const;
  const cases = Object.keys(SITES).flatMap((site) => POINTS.map((point) => [site, point] as const));

  it.each(cases)("%s, fault %s: once settled, each change of the head is signalled exactly once, and no rejection escapes", async (site, point) => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      let armed = false;
      const w = await appliedA({
        fault: (at) => {
          if (!armed || at !== point) return undefined;
          armed = false;
          if (at === "before-signal") return "drop";
          throw new Error(`fault at ${at}`);
        },
      });
      SITES[site]!.arrange?.(w);
      const before = w.head();
      const sent = w.signals.length;
      armed = true;
      SITES[site]!.act(w);
      await settle();
      await w.clock.ticks(3);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await settle();
      expect(armed).toBe(false);
      const head = w.head();
      const changed = head.seq !== before.seq || head.epoch !== before.epoch;
      expect(w.signals.slice(sent)).toEqual(changed ? [{ seq: head.seq, epoch: head.epoch }] : []);
      // A fault before the commit is internal and not committed: retried, it commits (the plugin that is down excepted).
      if (point === "before-commit" && site !== "not running") expect(changed).toBe(true);
      if (point !== "before-commit") expect(changed).toBe(true);
      // A fault is never blamed on a supplier that is running.
      if (site !== "not running") expect(w.sync.state().lastError?.reason).not.toBe("supplier_unreachable");
      // The guard answers the failure it caught (it never rejects), so the not-running site records it.
      if (site === "not running" && point === "after-commit") expect(w.sync.state().lastError?.reason).toBe("internal");
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("a wake that throws outside any commit (the claim fails) is logged, nothing escapes, and the next tick applies the selection", async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      const w = await appliedA();
      const claim = w.store.claim.bind(w.store);
      let failOnce = true;
      w.store.claim = (identity) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("database is locked");
        }
        return claim(identity);
      };
      w.bb.select("plugin:acme:b");
      await settle();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rejections).toEqual([]);
      await w.clock.ticks(1);
      expect(w.head().activation).toMatchObject({ identity: B });
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("the service's own signal throws on B's publish: it is not counted as sent, so it is sent once when the run ends; no retry, no supplier blamed", async () => {
    const w = await appliedA();
    const sent = w.signals.length;
    w.failSignals = 1;
    w.bb.select("plugin:acme:b");
    await settle();
    const head = w.head();
    expect(head.activation).toMatchObject({ identity: B });
    expect(w.signals.slice(sent)).toEqual([{ seq: head.seq, epoch: head.epoch }]);
    expect(w.sync.state().retry).toBeNull();
    expect(themeStatus(head, w.sync.state(), { fold: null, supplier: null }).reason).toBeUndefined();
  });

  it("a new epoch at the same seq is signalled at the next poll tick", async () => {
    const w = await appliedA();
    const sent = w.signals.length;
    w.store.start();
    const head = w.head();
    await w.clock.ticks(1);
    expect(w.signals.slice(sent)).toEqual([{ seq: head.seq, epoch: head.epoch }]);
  });

  it("a start signal that throws does not fail the start: the service runs, and the head is signalled at the next tick", async () => {
    const w = world();
    w.bb.answers.set("a", okAnswer("a", GLASS(0.4)));
    w.failSignals = 1;
    let failed: unknown = null;
    const controller = new AbortController();
    const running = w.sync.start(controller.signal).catch((error: unknown) => (failed = error));
    await settle();
    expect(failed).toBeNull();
    expect(w.bb.listenerCount).toBe(3);
    await w.clock.ticks(1);
    const head = w.head();
    expect(w.signals).toEqual([{ seq: head.seq, epoch: head.epoch }]);
    controller.abort(new Error("done"));
    await running;
  });
});

describe("theme sync: edits commit through the same guard", () => {
  const setGlass = (value: number) => (tx: Tx) => tx.write({ expected: null, set: { "background.glass": value }, cause: "edit" });

  it("an edit is signalled once, through the service's own signal, so the next tick sends nothing more", async () => {
    const w = await appliedA();
    const sent = w.signals.length;
    expect(await w.sync.edit(setGlass(0.2))).toEqual({ ok: true, changed: true });
    const head = w.head();
    expect(head.values["background.glass"]).toBe(0.2);
    expect(w.signals.slice(sent)).toEqual([{ seq: head.seq, epoch: head.epoch }]);
    await w.clock.ticks(2);
    expect(w.signals.slice(sent)).toEqual([{ seq: head.seq, epoch: head.epoch }]);
  });

  it("an edit that changes nothing sends no signal", async () => {
    const w = await appliedA();
    await w.sync.edit(setGlass(0.2));
    const sent = w.signals.length;
    expect(await w.sync.edit(setGlass(0.2))).toEqual({ ok: true, changed: false });
    await w.clock.ticks(1);
    expect(w.signals.slice(sent)).toEqual([]);
  });

  it("an edit whose signal throws answers with what it committed, logs the throw, and is signalled once as the edit ends", async () => {
    const w = await appliedA();
    const sent = w.signals.length;
    w.failSignals = 1;
    expect(await w.sync.edit(setGlass(0.2))).toEqual({ ok: true, changed: true });
    const head = w.head();
    expect(head.values["background.glass"]).toBe(0.2);
    expect(w.logs.some((line) => line.includes("publish failed"))).toBe(true);
    expect(w.signals.slice(sent)).toEqual([{ seq: head.seq, epoch: head.epoch }]);
    await w.clock.ticks(1);
    expect(w.signals.slice(sent)).toHaveLength(1);
  });

  it("an edit whose signal throws twice still answers, and the next poll tick signals it", async () => {
    const w = await appliedA();
    const sent = w.signals.length;
    w.failSignals = 2;
    expect(await w.sync.edit(setGlass(0.2))).toEqual({ ok: true, changed: true });
    expect(w.signals.slice(sent)).toEqual([]);
    await w.clock.ticks(1);
    const head = w.head();
    expect(w.signals.slice(sent)).toEqual([{ seq: head.seq, epoch: head.epoch }]);
  });

  it("an edit that throws before it commits rejects with that error, changes nothing and signals nothing", async () => {
    const w = await appliedA();
    const before = w.head();
    const sent = w.signals.length;
    await expect(
      w.sync.edit(() => {
        throw new Error("refused inside the transaction");
      }),
    ).rejects.toThrow("refused inside the transaction");
    expect(w.head().seq).toBe(before.seq);
    await w.clock.ticks(1);
    expect(w.signals.slice(sent)).toEqual([]);
  });

  it("an edit while the service is stopped commits and signals through the host; a signal that throws is logged and the edit still answers", async () => {
    const w = await appliedA();
    await w.stop();
    const sent = w.signals.length;
    expect(await w.sync.edit(setGlass(0.2))).toEqual({ ok: true, changed: true });
    let head = w.head();
    expect(w.signals.slice(sent)).toEqual([{ seq: head.seq, epoch: head.epoch }]);
    w.failSignals = 1;
    expect(await w.sync.edit(setGlass(0.3))).toEqual({ ok: true, changed: true });
    head = w.head();
    expect(head.values["background.glass"]).toBe(0.3);
    expect(w.logs.some((line) => line.includes("publish failed"))).toBe(true);
    // The next start signals the head (T5).
    await w.start();
    expect(w.signals.at(-1)).toEqual({ seq: head.seq, epoch: head.epoch });
  });

  it("an edit during a run: the run's publish and the edit are each signalled once, and the head's last change is the last signal", async () => {
    const w = await appliedA();
    const held = w.bb.hold();
    w.bb.select("plugin:acme:b");
    await settle();
    const sent = w.signals.length;
    expect(await w.sync.edit(setGlass(0.2))).toEqual({ ok: true, changed: true });
    const edited = w.head();
    held.release();
    await settle();
    const head = w.head();
    expect(head.activation).toMatchObject({ identity: B });
    expect(w.signals.slice(sent)).toEqual([
      { seq: edited.seq, epoch: edited.epoch },
      { seq: head.seq, epoch: head.epoch },
    ]);
    await w.clock.ticks(1);
    expect(w.signals.slice(sent)).toHaveLength(2);
  });
});

describe("theme sync: requests and status", () => {
  it("a request waiting for the follow-up of a run answers skipped at stop, and leaves no timer", async () => {
    const w = await appliedA();
    w.bb.hold();
    w.bb.select("plugin:acme:b");
    await settle();
    const reply = w.sync.request("reapply");
    await settle();
    await w.stop();
    expect(await reply).toEqual({ kind: "skipped" });
    expect(w.clock.pending).toBe(0);
  });

  it("resets merged into a follow-up keep every edit any of them would keep: a reviewed one and a blind one", async () => {
    const w = await appliedA();
    w.edit({ "background.glass": 0.2 });
    const reviewed = w.head().revision;
    const held = w.bb.hold();
    // The first reset runs; the next two join its follow-up.
    const first = w.sync.request("reapply");
    await settle();
    const joined = [w.sync.request("reapply", 30_000, { keepEditsAfter: reviewed }), w.sync.request("reapply")];
    await settle();
    // Once the first has retired the glass edit, an edit lands before the follow-up claims.
    let edited = false;
    w.bb.onThemeGet = () => {
      if (edited || w.head().layers.edits["background.glass"] !== undefined) return;
      edited = true;
      w.edit({ "background.opacity": 0.5 });
    };
    w.bb.gate = null;
    held.release();
    expect(await first).toMatchObject({ kind: "ran", outcome: { kind: "published" } });
    for (const reply of joined) expect(await reply).toMatchObject({ kind: "ran", outcome: { kind: "published" } });
    expect(edited).toBe(true);
    expect(w.head().layers.edits).toEqual({ "background.opacity": 0.5 });
  });

  it("two reviewed resets merged into one follow-up keep edits after the earlier reviewed revision", async () => {
    const w = await appliedA();
    w.edit({ "background.glass": 0.2 });
    const held = w.bb.hold();
    const first = w.sync.request("reapply");
    await settle();
    // While the first runs: one person reviews, an edit lands, another person reviews after it.
    const earlier = w.head().revision;
    w.edit({ "background.opacity": 0.5 });
    const later = w.head().revision;
    expect(later).toBeGreaterThan(earlier);
    const joined = [
      w.sync.request("reapply", 30_000, { keepEditsAfter: later }),
      w.sync.request("reapply", 30_000, { keepEditsAfter: earlier }),
    ];
    await settle();
    w.bb.gate = null;
    held.release();
    expect(await first).toMatchObject({ kind: "ran", outcome: { kind: "published" } });
    // The first run kept the opacity edit (made after its claim); the follow-up claims after it,
    // so only the earlier reviewed revision keeps it.
    expect(w.head().layers.edits).toEqual({ "background.opacity": 0.5 });
    for (const reply of joined) expect(await reply).toMatchObject({ kind: "ran", outcome: { kind: "published" } });
    expect(w.head().layers.edits).toEqual({ "background.opacity": 0.5 });
  });

  it("a request merged into the follow-up of a run answers skipped at once when the follow-up wake throws", async () => {
    const w = await appliedA();
    const held = w.bb.hold();
    w.bb.select("plugin:acme:b");
    await settle();
    // B is running: the request joins its follow-up.
    const reply = w.sync.request("reapply");
    await settle();
    const claim = w.store.claim.bind(w.store);
    let failOnce = true;
    w.store.claim = (identity) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("database is locked");
      }
      return claim(identity);
    };
    held.release();
    await settle();
    expect(failOnce).toBe(false);
    // No clock advance: the request's own 30 s timeout cannot be what answers it.
    expect(await Promise.race([reply, settle().then(() => "still waiting")])).toEqual({ kind: "skipped" });
    expect(w.logs.some((line) => line.includes("follow-up wake") && line.includes("database is locked"))).toBe(true);
  });

  it("Retry on a failed activation after a restart, before any run, waits for the theme rather than finding nothing", async () => {
    const w = await appliedA();
    w.bb.answers.set("b", okAnswer("b", GLASS(7)));
    w.bb.select("plugin:acme:b");
    await settle();
    expect(w.head().activation).toMatchObject({ identity: B, failure: { reason: "invalid_preset" } });
    // The theme's plugin is down across the restart, so no run happens: only the head says B failed.
    w.bb.setPlugin("acme", { status: "stopped" });
    await w.restartService();
    expect(w.sync.state()).toMatchObject({ phase: "waiting_supplier", last: null });
    const reply = await w.sync.request("retry");
    expect(reply).toEqual({ kind: "waiting_supplier" });
    w.bb.answers.set("b", okAnswer("b", GLASS(0.7)));
    w.bb.setPlugin("acme", {});
    w.bb.emit("system:changed");
    await settle();
    expect(w.head().activation).toMatchObject({ identity: B });
    expect(w.head().activation?.failure).toBeUndefined();
    expect(w.head().values["background.glass"]).toBe(0.7);
  });

  it("reapply under a plain palette has nothing to do", async () => {
    const w = world();
    await w.start();
    expect(await w.sync.request("reapply")).toEqual({ kind: "nothing" });
  });

  it("while switching, status names the claimed theme, not the one still shown", async () => {
    const w = await appliedA();
    w.bb.hold();
    w.bb.select("plugin:acme:b");
    await settle();
    const status = themeStatus(w.head(), w.sync.state(), { fold: null, supplier: null });
    expect([status.identity, status.themeId]).toEqual([B, "plugin:acme:b"]);
  });
});

describe("theme sync: retry backoff (§7)", () => {
  /** B fails retryably on every fetch; returns the delays between B's fetches, in seconds. */
  async function delays(w: World, count: number): Promise<number[]> {
    const times: number[] = [];
    w.bb.onPreset = (localId) => {
      if (localId === "b") times.push(w.clock.t);
    };
    for (let step = 0; step < 2_000 && times.length < count + 1; step += 1) await w.clock.advance(1_000);
    w.bb.onPreset = null;
    return times.slice(1).map((t, index) => (t - times[index]!) / 1_000);
  }

  it("a retryable failure is retried after 2, 4, 8, 16, 32, then every 60 s", async () => {
    const w = await appliedA();
    w.bb.answers.set("b", { error: "plugin_not_running" });
    w.bb.select("plugin:acme:b");
    await settle();
    expect(w.sync.state().retry).toMatchObject({ attempt: 1, at: w.clock.t + 2_000 });
    // From the first retry on: 4, 8, 16, 32, then 60 s each time.
    expect(await delays(w, 7)).toEqual([4, 8, 16, 32, 60, 60, 60]);
  });

  it("after a success, the theme's update failing waits 2 s again", async () => {
    const w = await appliedA();
    w.bb.answers.set("b", { error: "plugin_not_running" });
    w.bb.select("plugin:acme:b");
    await settle();
    await w.clock.advance(2_000 + 4_000 + 8_000);
    expect(w.sync.state().retry?.attempt).toBe(4);
    w.bb.answers.set("b", okAnswer("b", GLASS(0.7)));
    await w.clock.advance(16_000);
    expect(w.sync.state().retry).toBeNull();
    expect(w.head().activation).toMatchObject({ identity: B });
    w.bb.answers.set("b", { error: "plugin_not_running" });
    w.bb.setPlugin("acme", { version: "1.0.1" });
    w.bb.emit("system:changed");
    await settle();
    expect(w.sync.state().retry).toMatchObject({ attempt: 1, at: w.clock.t + 2_000 });
  });

  it("a new target and a manual request each reset the backoff", async () => {
    const w = await appliedA();
    w.bb.answers.set("b", { error: "plugin_not_running" });
    w.bb.answers.set("c", { error: "plugin_not_running" });
    w.bb.select("plugin:acme:b");
    await settle();
    await w.clock.advance(2_000 + 4_000);
    expect(w.sync.state().retry).toMatchObject({ identity: B, attempt: 3 });
    w.bb.select("plugin:other:c");
    await settle();
    expect(w.sync.state().retry).toMatchObject({ identity: C, attempt: 1, at: w.clock.t + 2_000 });
    await w.clock.advance(2_000 + 4_000);
    expect(w.sync.state().retry?.attempt).toBe(3);
    await w.sync.request("retry");
    expect(w.sync.state().retry).toMatchObject({ identity: C, attempt: 1, at: w.clock.t + 2_000 });
  });
});

describe("theme sync: every path that changes the target or the edits, and the backoff (§7, R2)", () => {
  /**
   * One row per path. Each starts with B failing retryably, its next retry at
   * attempt 3, then takes the path. A path that reaches a new target (another
   * theme and back, a plain palette and back, a superseded switch, a supplier
   * update or reload, a restart) or is a manual request starts B's count again:
   * its next failure retries at attempt 1, 2 s later. A path that keeps the
   * same target (an edit, the supplier stopping and running again unchanged)
   * keeps the count: the retry at attempt 3 stays.
   */
  const ROWS: Array<{ path: string; take: (w: World) => Promise<void>; attempt: 1 | 3 }> = [
    {
      path: "another theme that fails without retry, then back (B→C→B)",
      take: async (w) => {
        w.bb.answers.set("c", okAnswer("c", GLASS(7)));
        w.bb.select("plugin:other:c");
        await settle();
        expect(w.sync.state()).toMatchObject({ retry: null, lastError: { reason: "invalid_preset" } });
        w.bb.select("plugin:acme:b");
        await settle();
      },
      attempt: 1,
    },
    {
      path: "another theme that fails retryably, then back",
      take: async (w) => {
        w.bb.answers.set("c", { error: "plugin_not_running" });
        w.bb.select("plugin:other:c");
        await settle();
        w.bb.select("plugin:acme:b");
        await settle();
      },
      attempt: 1,
    },
    {
      path: "another theme that applies, then back",
      take: async (w) => {
        w.bb.answers.set("c", okAnswer("c", GLASS(0.3)));
        w.bb.select("plugin:other:c");
        await settle();
        w.bb.select("plugin:acme:b");
        await settle();
      },
      attempt: 1,
    },
    {
      path: "a plain palette, then back",
      take: async (w) => {
        w.bb.select("default");
        await settle();
        w.bb.select("plugin:acme:b");
        await settle();
      },
      attempt: 1,
    },
    {
      path: "a pending switch superseded before its fetch answers, then back",
      take: async (w) => {
        const gate = w.bb.hold();
        w.bb.answers.set("c", okAnswer("c", GLASS(0.3)));
        w.bb.select("plugin:other:c");
        await settle();
        w.bb.select("plugin:acme:b");
        await settle();
        w.bb.gate = null;
        gate.release();
        await settle();
      },
      attempt: 1,
    },
    {
      path: "a supplier update (same theme, new fingerprint)",
      take: async (w) => {
        w.bb.setPlugin("acme", { version: "1.0.1" });
        w.bb.emit("system:changed");
        await settle();
      },
      attempt: 1,
    },
    {
      path: "a failed load, then a reload",
      take: async (w) => {
        w.bb.setPlugin("acme", { status: "failed" });
        w.bb.emit("system:changed");
        await settle();
        expect(w.sync.state().phase).toBe("waiting_supplier");
        w.bb.setPlugin("acme", { updatedAt: "2026-12-02T00:00:00.000Z" });
        w.bb.emit("system:changed");
        await settle();
      },
      attempt: 1,
    },
    {
      path: "Retry",
      take: async (w) => {
        await w.sync.request("retry");
      },
      attempt: 1,
    },
    {
      path: "Reset to theme (reapply)",
      take: async (w) => {
        await w.sync.request("reapply");
      },
      attempt: 1,
    },
    {
      path: "a service restart",
      take: async (w) => {
        await w.restartService();
      },
      attempt: 1,
    },
    {
      path: "an edit (same target)",
      take: async (w) => {
        w.edit({ "background.glass": 0.2 });
        await settle();
      },
      attempt: 3,
    },
    {
      path: "the supplier stops and runs again unchanged (same target)",
      take: async (w) => {
        w.bb.setPlugin("acme", { status: "stopped" });
        w.bb.emit("system:changed");
        await settle();
        expect(w.sync.state().phase).toBe("waiting_supplier");
        w.bb.setPlugin("acme", {});
        w.bb.emit("system:changed");
        await settle();
      },
      attempt: 3,
    },
  ];

  it.each(ROWS)("$path", async ({ take, attempt }) => {
    const w = await appliedA();
    w.bb.answers.set("b", { error: "plugin_not_running" });
    w.bb.select("plugin:acme:b");
    await settle();
    await w.clock.advance(2_000 + 4_000);
    expect(w.sync.state().retry).toMatchObject({ identity: B, attempt: 3 });
    await take(w);
    const retry = w.sync.state().retry;
    expect(retry, "B's next retry").toMatchObject({ identity: B, attempt });
    if (attempt === 1) expect(retry?.at, "2 s after B's failure").toBe(w.clock.t + 2_000);
  });
});

describe("theme sync: the service's lifecycle", () => {
  /** Brings a fresh world into one phase; returns it started. */
  const PHASES: Record<string, () => Promise<World>> = {
    idle: async () => appliedA(),
    observing: async () => {
      const w = await appliedA();
      w.bb.onThemeGet = () => "hang";
      w.bb.emit("system:config-changed");
      await settle();
      return w;
    },
    running: async () => {
      const w = await appliedA();
      w.bb.hold();
      w.bb.select("plugin:acme:b");
      await settle();
      return w;
    },
    holding: async () => {
      const w = await appliedA();
      w.bb.setPlugin("acme", null);
      w.bb.select("default");
      await settle();
      return w;
    },
    waiting_supplier: async () => {
      const w = await appliedA();
      w.bb.setPlugin("acme", { status: "starting" });
      w.bb.emit("system:changed");
      await settle();
      return w;
    },
    "running (a poll's run)": async () => {
      const w = await appliedA();
      w.bb.hold();
      w.bb.select("plugin:acme:b", { silent: true });
      await w.clock.ticks(1);
      return w;
    },
    waiting_retry: async () => {
      const w = await appliedA();
      w.bb.answers.set("b", { error: "plugin_not_running" });
      w.bb.select("plugin:acme:b");
      await settle();
      return w;
    },
  };

  it.each(Object.keys(PHASES))("aborted while %s: stopped, with no listener, timer or run left, and nothing written after", async (phase) => {
    const w = await PHASES[phase]!();
    expect(w.sync.state().phase).toBe(phase.split(" ")[0]);
    expect(w.bb.listenerCount).toBe(3);
    const before = w.head();
    await w.stop();
    expect(w.sync.state().phase).toBe("stopped");
    expect(w.bb.listenerCount).toBe(0);
    expect(w.clock.pending).toBe(0);
    // A late answer or event finds nothing to act on.
    w.bb.gate?.release();
    w.bb.gate = null;
    w.bb.onThemeGet = null;
    w.bb.emit("system:config-changed");
    await w.clock.ticks(10);
    expect(w.head().revision).toBe(before.revision);
    expect(w.clock.pending).toBe(0);
  });

  it("sends the start signal once per start, before the first run's commit", async () => {
    const w = world();
    w.bb.answers.set("a", okAnswer("a", GLASS(0.4)));
    w.bb.select("plugin:acme:a", { silent: true });
    const seq = w.head().seq;
    await w.start();
    expect(w.signals[0]).toEqual({ seq, epoch: w.head().epoch });
    expect(w.signals).toHaveLength(2);
    await w.restartService();
    expect(w.signals).toHaveLength(3);
    expect(w.signals[2]!.seq).toBe(w.head().seq);
  });
});

describe("theme sync: what woke the last run", () => {
  /** The run the service last started: what woke it, for which palette, and when. */
  const lastRun = (w: World) => w.sync.state().lastRun;

  it("startup: the first run of a start", async () => {
    const w = await appliedA();
    expect(lastRun(w)).toEqual({ cause: "startup", followUp: false, identity: A, at: expect.any(Number) });
  });

  it("event:system:config-changed: BB's palette selection event", async () => {
    const w = await appliedA();
    w.bb.select("plugin:acme:b");
    await settle();
    expect(lastRun(w)).toEqual({ cause: "event:system:config-changed", followUp: false, identity: B, at: w.clock.now() });
  });

  it("event:system:changed: BB's plugin change event (a new build of the theme's plugin)", async () => {
    const w = await appliedA();
    w.bb.setPlugin("acme", { version: "1.0.1" });
    w.bb.emit("system:changed");
    await settle();
    expect(lastRun(w)).toMatchObject({ cause: "event:system:changed", followUp: false, identity: A });
  });

  it("poll: a selection no event reported, found by the poll tick", async () => {
    const w = await appliedA();
    w.bb.select("plugin:acme:b", { silent: true });
    await w.clock.ticks(1);
    expect(lastRun(w)).toMatchObject({ cause: "poll", followUp: false, identity: B });
  });

  it("reconnect: a realtime reconnection", async () => {
    const w = await appliedA();
    w.bb.select("plugin:acme:b", { silent: true });
    w.bb.emit("realtime:connection", { reconnected: true, state: "connected", reconnectDelayMs: null });
    await settle();
    expect(lastRun(w)).toMatchObject({ cause: "reconnect", followUp: false, identity: B });
  });

  it("retry: the backoff timer after a retryable failure", async () => {
    const w = await appliedA();
    w.bb.answers.set("b", "hang");
    w.bb.select("plugin:acme:b");
    await settle();
    expect(lastRun(w)).toMatchObject({ cause: "event:system:config-changed", identity: B });
    await w.clock.advance(10_000);
    expect(w.sync.state()).toMatchObject({ phase: "waiting_retry", lastError: { reason: "timeout" } });
    await w.clock.advance(2_000);
    expect(lastRun(w)).toMatchObject({ cause: "retry", followUp: false, identity: B });
  });

  it("request:retry: theme retry after a failure", async () => {
    const w = await appliedA();
    w.bb.answers.set("b", okAnswer("b", GLASS(7)));
    w.bb.select("plugin:acme:b");
    await settle();
    expect(w.head().activation).toMatchObject({ identity: B, failure: { reason: "invalid_preset" } });
    w.bb.answers.set("b", okAnswer("b", GLASS(0.6)));
    await w.sync.request("retry");
    expect(lastRun(w)).toMatchObject({ cause: "request:retry", followUp: false, identity: B });
  });

  it("request:reapply: Reset to theme", async () => {
    const w = await appliedA();
    await w.sync.request("reapply");
    expect(lastRun(w)).toMatchObject({ cause: "request:reapply", followUp: false, identity: A });
  });

  it("superseded: the selection moved after the run's last check, so the service looks again", async () => {
    const w = await appliedA();
    const held = w.bb.hold();
    w.bb.select("plugin:acme:b");
    await settle();
    w.bb.select("plugin:other:c", { silent: true });
    w.bb.answers.set("c", okAnswer("c", GLASS(0.5)));
    w.bb.gate = null;
    held.release();
    await settle();
    await settle();
    expect(lastRun(w)).toMatchObject({ cause: "superseded", followUp: false, identity: C });
  });

  it("a follow-up run names the cause that asked for it", async () => {
    const w = await appliedA();
    const held = w.bb.hold();
    const first = w.sync.request("reapply");
    await settle();
    const joined = w.sync.request("reapply");
    await settle();
    w.bb.gate = null;
    held.release();
    await first;
    await joined;
    expect(lastRun(w)).toMatchObject({ cause: "request:reapply", followUp: true, identity: A });
  });

  it("a follow-up asked for by an event and then a request, then another event, names the request", async () => {
    const w = await appliedA();
    const held = w.bb.hold();
    const first = w.sync.request("reapply");
    await settle();
    w.bb.emit("system:changed");
    await settle();
    const joined = w.sync.request("reapply");
    await settle();
    w.bb.emit("system:changed");
    await settle();
    w.bb.gate = null;
    held.release();
    await first;
    await joined;
    expect(lastRun(w)).toMatchObject({ cause: "request:reapply", followUp: true, identity: A });
  });

  it("a palette whose plugin is not running: the failure the service commits for it records its cause too", async () => {
    const w = await appliedA();
    w.bb.setPlugin("other", { status: "stopped" });
    w.bb.select("plugin:other:c");
    await settle();
    expect(w.sync.state().phase).toBe("waiting_supplier");
    expect(lastRun(w)).toMatchObject({ cause: "event:system:config-changed", followUp: false, identity: C });
  });

  it("a request made for a palette the selection has since left: the service looks again, as superseded", async () => {
    const w = await appliedA();
    w.bb.select("plugin:acme:b", { silent: true });
    expect(await w.sync.request("reapply")).toEqual({ kind: "superseded" });
    await settle();
    expect(lastRun(w)).toMatchObject({ cause: "superseded", followUp: false, identity: B });
  });

  it("a request or follow-up wake without the cause that asked for it is refused; with one, the run records it", async () => {
    const w = await appliedA();
    const before = w.head().revision;
    await expect(w.sync.wake("request", { reapply: true, refetch: "all" })).rejects.toThrow(/request wake needs the cause/);
    await expect(w.sync.wake("again")).rejects.toThrow(/again wake needs the cause/);
    expect(w.head().revision).toBe(before);
    expect(lastRun(w)).toMatchObject({ cause: "startup" });
    await w.sync.wake("request", { reapply: true, refetch: "all" }, A, { cause: "request:reapply", followUp: false });
    expect(lastRun(w)).toMatchObject({ cause: "request:reapply", followUp: false, identity: A });
  });

  it("a wake that starts no run leaves the last run as it was; a restart starts with none until its startup run", async () => {
    const w = await appliedA();
    const before = lastRun(w);
    await w.clock.ticks(1);
    expect(lastRun(w)).toEqual(before);
    await w.stop();
    expect(w.sync.state().lastRun).toBeNull();
  });
});
