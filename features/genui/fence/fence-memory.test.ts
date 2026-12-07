// @vitest-environment node
//
// The fence memory: per-fence records in localStorage, bounded, with one
// shared flush, a census of our keys at every flush, an idle sweep of expired
// state, and refusal that never reaches rendering. The stub storage keeps a
// snapshot after every mutation, so "a kill at any point" is checked by
// looking at every snapshot.
import { beforeEach, describe, expect, it } from "vitest";
import { FENCE_MEMORY, createFenceMemory, fenceCode, sentKey, type FenceMemoryDeps } from "./fence-memory";

const P = FENCE_MEMORY.prefix;
const DAY = 24 * 60 * 60 * 1000;

class StubStorage implements Storage {
  map = new Map<string, string>();
  /** The map after every mutation. */
  history: Array<Map<string, string>> = [];
  sets = 0;
  blocked = false;
  /** When set, a setItem that would take our units past it throws a quota error. */
  quotaUnits: number | null = null;
  /** When set, every setItem throws a quota error. */
  full = false;
  /** Keys whose removeItem throws, and keys whose removeItem does nothing. */
  refuseRemove = new Set<string>();
  ignoreRemove = new Set<string>();
  /** Keys whose setItem throws a security error, and keys whose setItem does nothing. */
  refuseSet = new Set<string>();
  ignoreSet = new Set<string>();
  /** When set, listing keys (length, key) throws. */
  refuseList = false;
  /** Called before each getItem with the key and how many reads of it came before; may throw. */
  beforeGet: ((key: string, reads: number) => void) | null = null;
  /** Called after each getItem of a key; may write through other windows. */
  afterGet: ((key: string) => void) | null = null;
  private reads = new Map<string, number>();
  private guard() {
    if (this.blocked) throw new DOMException("blocked", "SecurityError");
  }
  get length() {
    this.guard();
    if (this.refuseList) throw new DOMException("refused", "SecurityError");
    return this.map.size;
  }
  key(i: number) {
    this.guard();
    if (this.refuseList) throw new DOMException("refused", "SecurityError");
    return [...this.map.keys()][i] ?? null;
  }
  getItem(key: string) {
    this.guard();
    const reads = this.reads.get(key) ?? 0;
    this.reads.set(key, reads + 1);
    this.beforeGet?.(key, reads);
    const value = this.map.get(key) ?? null;
    this.afterGet?.(key);
    return value;
  }
  /** Forgets read counts, so beforeGet counts from the next read. */
  resetReads() {
    this.reads.clear();
  }
  setItem(key: string, value: string) {
    this.guard();
    this.sets++;
    if (this.refuseSet.has(key)) throw new DOMException("refused", "SecurityError");
    if (this.ignoreSet.has(key)) return;
    if (this.full) throw new DOMException("full", "QuotaExceededError");
    if (this.quotaUnits !== null) {
      const next = new Map(this.map).set(key, value);
      if (units(next) > this.quotaUnits) throw new DOMException("full", "QuotaExceededError");
    }
    this.map.set(key, value);
    this.history.push(new Map(this.map));
  }
  removeItem(key: string) {
    this.guard();
    if (this.refuseRemove.has(key)) throw new DOMException("refused", "SecurityError");
    if (this.ignoreRemove.has(key)) return;
    this.map.delete(key);
    this.history.push(new Map(this.map));
  }
  clear() {
    this.map.clear();
  }
}

/** Our keys' key + value length, in UTF-16 code units. */
function units(map: Map<string, string>) {
  let total = 0;
  for (const [k, v] of map) if (k.startsWith(P)) total += k.length + v.length;
  return total;
}
const count = (map: Map<string, string>) => [...map.keys()].filter((k) => k.startsWith(P)).length;
function withinBudget(map: Map<string, string>) {
  return count(map) <= FENCE_MEMORY.maxRecords && units(map) <= FENCE_MEMORY.maxUnits;
}

interface Harness {
  storage: StubStorage;
  clock: { t: number };
  deps: FenceMemoryDeps;
  timers: Array<{ fn: () => void; ms: number; live: boolean }>;
  idles: Array<(deadline: { timeRemaining(): number }) => void>;
  hide: Array<() => void>;
  /** The other windows' clear news: call each to deliver it. */
  remote: Array<() => void>;
  /** When refused, deps.storage() throws, as a blocked localStorage getter does. */
  access: { refused: boolean };
  warnings: string[];
  runTimers(): void;
  runIdle(sliceMs?: number): void;
}

function harness(storage = new StubStorage(), clock = { t: 1_000 * DAY }): Harness {
  const timers: Harness["timers"] = [];
  const idles: Harness["idles"] = [];
  const hide: Array<() => void> = [];
  const remote: Array<() => void> = [];
  const warnings: string[] = [];
  const access = { refused: false };
  const deps: FenceMemoryDeps = {
    storage: () => {
      if (access.refused) throw new DOMException("blocked", "SecurityError");
      return storage;
    },
    now: () => clock.t,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, live: true };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      (timer as { live: boolean }).live = false;
    },
    idle: (fn) => idles.push(fn),
    onHide: (fn) => {
      hide.push(fn);
      return () => hide.splice(hide.indexOf(fn), 1);
    },
    onRemoteClear: (fn) => {
      remote.push(fn);
      return () => remote.splice(remote.indexOf(fn), 1);
    },
    warn: (message) => warnings.push(message),
  };
  return {
    storage,
    clock,
    deps,
    timers,
    idles,
    hide,
    remote,
    access,
    warnings,
    runTimers() {
      for (const timer of timers.splice(0)) if (timer.live) timer.fn();
    },
    runIdle(sliceMs = 1_000) {
      while (idles.length > 0) idles.shift()!({ timeRemaining: () => sliceMs });
    },
  };
}

const CODE = fenceCode('root = CoreTextV1("a")');
const OTHER = fenceCode('root = CoreTextV1("b")');
const key = (i: number) => `m${i}#openui-lang#0`;

let h: Harness;
beforeEach(() => {
  h = harness();
});

describe("records", () => {
  it("keeps a settled height per width and reads it back in a new session", () => {
    const memory = createFenceMemory(h.deps);
    expect(memory.read(key(1))).toBeNull();
    memory.settle(key(1), CODE, 640, 74);
    memory.flush();
    expect([...h.storage.map.keys()]).toEqual([`${P}${key(1)}`]);
    const next = createFenceMemory(harness(h.storage, h.clock).deps);
    expect(next.heightFor(key(1), CODE, 640)).toBe(74);
    expect(next.heightFor(key(1), CODE, 641)).toBeNull();
    expect(next.heightFor(key(1), OTHER, 640)).toBeNull();
  });

  it("writes nothing when a settle repeats the newest height at that width, in this session or a new one", () => {
    const memory = createFenceMemory(h.deps);
    memory.settle(key(1), CODE, 640, 74);
    h.runTimers();
    const sets = h.storage.sets;
    // The same width and height again, rounded the same: no write, and no flush queued.
    memory.settle(key(1), CODE, 640, 74);
    memory.settle(key(1), CODE, 640.4, 73.6);
    expect(h.timers.filter((t) => t.live)).toHaveLength(0);
    // A new page, an hour short of the lazy last-use write: a remount that measures the same size writes nothing.
    h.clock.t += 10 * 60 * 1000;
    const hN = harness(h.storage, h.clock);
    const next = createFenceMemory(hN.deps);
    expect(next.heightFor(key(1), CODE, 640)).toBe(74);
    next.settle(key(1), CODE, 640, 74);
    hN.runTimers();
    next.flush();
    expect(h.storage.sets).toBe(sets);
    // A change still writes: another height, another program, another width, and an older width made newest again.
    const rows: Array<[string, () => void, Array<[number, number]>]> = [
      ["another height", () => next.settle(key(1), CODE, 640, 80), [[640, 80]]],
      ["another width", () => next.settle(key(1), CODE, 480, 90), [[640, 80], [480, 90]]],
      ["an older width, same height, made newest", () => next.settle(key(1), CODE, 640, 80), [[480, 90], [640, 80]]],
      ["another program", () => next.settle(key(1), OTHER, 640, 80), [[640, 80]]],
    ];
    for (const [name, change, heights] of rows) {
      const before = h.storage.sets;
      change();
      next.flush();
      expect([h.storage.sets - before, JSON.parse(h.storage.map.get(`${P}${key(1)}`)!).heights], name).toEqual([1, heights]);
    }
  });

  it("keeps at most 4 widths, newest kept, and rounds and clamps widths and heights", () => {
    const memory = createFenceMemory(h.deps);
    for (const width of [300, 400, 500, 600, 700]) memory.settle(key(1), CODE, width, 10);
    expect(memory.heightFor(key(1), CODE, 300)).toBeNull();
    expect(memory.heightFor(key(1), CODE, 700)).toBe(10);
    memory.settle(key(1), CODE, 400, 20); // refreshing an old width makes it newest
    memory.settle(key(1), CODE, 800, 30);
    expect(memory.heightFor(key(1), CODE, 400)).toBe(20);
    expect(memory.heightFor(key(1), CODE, 500)).toBeNull();
    memory.settle(key(2), CODE, 640.4, 73.6);
    expect(memory.heightFor(key(2), CODE, 640)).toBe(74);
    memory.settle(key(3), CODE, 50_000, 99_999);
    expect(memory.heightFor(key(3), CODE, 10_000)).toBe(20_000);
    memory.settle(key(4), CODE, 640, 0);
    expect(memory.heightFor(key(4), CODE, 640)).toBe(1);
  });

  it("replaces a record whose code differs, dropping its heights and state", () => {
    const memory = createFenceMemory(h.deps);
    memory.settle(key(1), CODE, 640, 74);
    expect(memory.setState(key(1), CODE, "root", "core/x@1", 5, true)).toBe("kept");
    memory.settle(key(1), OTHER, 500, 40);
    expect(memory.heightFor(key(1), OTHER, 640)).toBeNull();
    expect(memory.heightFor(key(1), OTHER, 500)).toBe(40);
    expect(memory.getState(key(1), OTHER, "root", "core/x@1")).toBeUndefined();
  });

  it("hashes normalized text with its length and a 53-bit hash", () => {
    expect(fenceCode("abc")).toMatch(/^3:[0-9a-z]+$/);
    expect(fenceCode("abc")).toBe(fenceCode("abc"));
    expect(fenceCode("abc")).not.toBe(fenceCode("abd"));
  });
});

describe("state", () => {
  it("applies state only under the same contract, and keeps it for the original", () => {
    const memory = createFenceMemory(h.deps);
    memory.setState(key(1), CODE, "root", "core/slider@1", 3, true);
    expect(memory.getState(key(1), CODE, "root", "core/slider@1")).toBe(3);
    expect(memory.getState(key(1), CODE, "root", "core/slider@2")).toBeUndefined();
    expect(memory.getState(key(1), CODE, "root", "core/slider@1")).toBe(3);
  });

  it("returns nothing kept under another code, stored or session-only, and reading writes nothing", () => {
    const memory = createFenceMemory(h.deps);
    memory.setState(key(1), CODE, "$level", "interactive/slider@1#value", 45, true);
    memory.setState(key(1), CODE, "note", "c@1", "typed", false);
    memory.flush();
    const stored = h.storage.map.get(`${P}${key(1)}`);
    const sets = h.storage.sets;
    expect(memory.getState(key(1), OTHER, "$level", "interactive/slider@1#value")).toBeUndefined();
    expect(memory.getState(key(1), OTHER, "note", "c@1")).toBeUndefined();
    memory.flush();
    expect(h.storage.sets).toBe(sets);
    expect(h.storage.map.get(`${P}${key(1)}`)).toBe(stored);
    // The original code still has both.
    expect(memory.getState(key(1), CODE, "$level", "interactive/slider@1#value")).toBe(45);
    expect(memory.getState(key(1), CODE, "note", "c@1")).toBe("typed");
    // A fresh memory over the same storage: the stored value, under its code only.
    const next = createFenceMemory(harness(h.storage, h.clock).deps);
    expect(next.getState(key(1), OTHER, "$level", "interactive/slider@1#value")).toBeUndefined();
    expect(next.getState(key(1), CODE, "$level", "interactive/slider@1#value")).toBe(45);
  });

  it("refuses a value that is not JSON by round trip", () => {
    const memory = createFenceMemory(h.deps);
    for (const value of [() => 1, undefined, 1n, { a: undefined }, Number.NaN, [1, () => 2]]) {
      expect(memory.setState(key(1), CODE, "root", "c@1", value, true)).toBe("refused");
    }
    expect(memory.setState(key(1), CODE, "root", "c@1", { a: [1, "x", null, true] }, true)).toBe("kept");
  });

  it("refuses the write that takes a record's state over 4 KiB: stored state kept, value in memory, warned once", () => {
    const memory = createFenceMemory(h.deps);
    memory.setState(key(1), CODE, "a", "c@1", "x".repeat(1_000), true);
    memory.flush();
    const stored = h.storage.map.get(`${P}${key(1)}`);
    const big = "y".repeat(1_100);
    expect(memory.setState(key(1), CODE, "b", "c@1", big, true)).toBe("memory");
    expect(memory.setState(key(1), CODE, "b", "c@1", big + "z", true)).toBe("memory");
    expect(memory.getState(key(1), CODE, "b", "c@1")).toBe(big + "z");
    expect(memory.getState(key(1), CODE, "a", "c@1")).toBe("x".repeat(1_000));
    memory.flush();
    expect(h.storage.map.get(`${P}${key(1)}`)).toBe(stored);
    expect(h.warnings).toHaveLength(1);
  });

  it("never writes a persist: false value to storage", () => {
    const memory = createFenceMemory(h.deps);
    memory.settle(key(1), CODE, 640, 74);
    expect(memory.setState(key(1), CODE, "note", "c@1", "typed text", false)).toBe("memory");
    memory.flush();
    expect(h.storage.map.get(`${P}${key(1)}`)).not.toContain("typed text");
    expect(memory.getState(key(1), CODE, "note", "c@1")).toBe("typed text");
  });

  it("expires state 30 days after its last use on read, keeping the heights", () => {
    const memory = createFenceMemory(h.deps);
    memory.settle(key(1), CODE, 640, 74);
    memory.setState(key(1), CODE, "root", "c@1", 7, true);
    memory.flush();
    h.clock.t += 31 * DAY;
    const next = createFenceMemory(harness(h.storage, h.clock).deps);
    expect(next.getState(key(1), CODE, "root", "c@1")).toBeUndefined();
    expect(next.heightFor(key(1), CODE, 640)).toBe(74);
  });
});

describe("the flush", () => {
  it("schedules one shared timer for many writes, and writes each key once", () => {
    const memory = createFenceMemory(h.deps);
    for (let i = 0; i < 10; i++) memory.settle(key(i), CODE, 640, 74);
    expect(h.timers.filter((t) => t.live)).toHaveLength(1);
    expect(h.timers[0]!.ms).toBe(FENCE_MEMORY.flushMs);
    h.runTimers();
    expect(h.storage.sets).toBe(10);
    expect(count(h.storage.map)).toBe(10);
  });

  it("shows a pending write to a remount, flushes on hide, and writes the newest value", () => {
    const memory = createFenceMemory(h.deps);
    const detach = memory.attach();
    memory.settle(key(1), CODE, 640, 70);
    memory.settle(key(1), CODE, 640, 74);
    expect(memory.heightFor(key(1), CODE, 640)).toBe(74);
    expect(h.storage.sets).toBe(0);
    for (const fn of h.hide) fn();
    expect(JSON.parse(h.storage.map.get(`${P}${key(1)}`)!).heights).toEqual([[640, 74]]);
    h.runTimers(); // the cancelled or now-empty timer writes nothing more
    expect(h.storage.sets).toBe(1);
    detach();
    expect(h.hide).toHaveLength(0);
  });

  it("saves last use on hide, with nothing else pending, and only for records used since they were stored", () => {
    const first = createFenceMemory(h.deps);
    first.settle(key(1), CODE, 640, 74);
    first.settle(key(2), CODE, 640, 74);
    first.flush();
    const stored = JSON.parse(h.storage.map.get(`${P}${key(1)}`)!).at;
    h.clock.t += 10 * 60 * 1000; // within the lazy hour: a read alone writes nothing
    const next = harness(h.storage, h.clock);
    const session = createFenceMemory(next.deps);
    session.attach();
    session.read(key(1)); // key(2) is not used this session
    const sets = h.storage.sets;
    const hide = [...next.hide];
    for (const fn of hide) fn();
    expect(h.storage.sets).toBe(sets + 1);
    expect(JSON.parse(h.storage.map.get(`${P}${key(1)}`)!).at).toBe(h.clock.t);
    expect(JSON.parse(h.storage.map.get(`${P}${key(1)}`)!).at).not.toBe(stored);
    for (const fn of hide) fn();
    expect(h.storage.sets).toBe(sets + 1);
  });

  it("listens for hide only while a fence is attached", () => {
    const memory = createFenceMemory(h.deps);
    expect(h.hide).toHaveLength(0);
    const a = memory.attach();
    const b = memory.attach();
    expect(h.hide).toHaveLength(1);
    a();
    expect(h.hide).toHaveLength(1);
    b();
    expect(h.hide).toHaveLength(0);
  });

  it("updates last use lazily: 100 reads write nothing, an hour-old use is written once", () => {
    const memory = createFenceMemory(h.deps);
    memory.settle(key(1), CODE, 640, 74);
    memory.flush();
    const sets = h.storage.sets;
    const next = createFenceMemory(harness(h.storage, h.clock).deps);
    for (let i = 0; i < 100; i++) next.read(key(1));
    next.flush();
    expect(h.storage.sets).toBe(sets);
    h.clock.t += 61 * 60 * 1000;
    const later = createFenceMemory(harness(h.storage, h.clock).deps);
    later.read(key(1));
    later.read(key(1));
    later.flush();
    expect(h.storage.sets).toBe(sets + 1);
  });

  it("evicts least recent first to 90 % of 300 records", () => {
    const memory = createFenceMemory(h.deps);
    for (let i = 0; i < FENCE_MEMORY.maxRecords; i++) {
      h.clock.t += 1;
      memory.settle(key(i), CODE, 640, 74);
    }
    memory.flush();
    expect(count(h.storage.map)).toBe(300);
    h.clock.t += 1;
    memory.settle(key(300), CODE, 640, 74);
    memory.flush();
    expect(count(h.storage.map)).toBeLessThanOrEqual(270);
    expect(h.storage.map.has(`${P}${key(0)}`)).toBe(false);
    expect(h.storage.map.has(`${P}${key(300)}`)).toBe(true);
    expect(h.storage.map.has(`${P}${key(299)}`)).toBe(true);
    expect(memory.read(key(0))).toBeNull();
  });

  it("evicts to 90 % of the byte budget, counted as key plus value in UTF-16 units", () => {
    const memory = createFenceMemory(h.deps);
    let i = 0;
    while (units(h.storage.map) < FENCE_MEMORY.maxUnits - 2_000) {
      h.clock.t += 1;
      memory.setState(key(i++), CODE, "a", "c@1", "x".repeat(1_900), true);
      memory.flush();
    }
    h.clock.t += 1;
    memory.setState(key(i), CODE, "a", "c@1", "x".repeat(1_900), true);
    memory.setState(key(i + 1), CODE, "a", "c@1", "x".repeat(1_900), true);
    memory.flush();
    expect(units(h.storage.map)).toBeLessThanOrEqual(FENCE_MEMORY.maxUnits * 0.9);
    expect(h.storage.history.every(withinBudget)).toBe(true);
  });

  it("drops expired state from a record eviction parses and keeps", () => {
    const memory = createFenceMemory(h.deps);
    for (let i = 1; i < FENCE_MEMORY.maxRecords; i++) {
      h.clock.t += 1;
      memory.settle(key(i), CODE, 640, 74);
    }
    h.clock.t += 1;
    memory.setState(key(5), CODE, "s", "c@1", 1, true); // the most recent use
    memory.flush();
    h.clock.t += 31 * DAY;
    const next = createFenceMemory(harness(h.storage, h.clock).deps);
    next.settle(key(1_000), CODE, 640, 74);
    next.settle(key(1_001), CODE, 640, 74);
    next.flush(); // 301 records: eviction parses every record
    const kept = JSON.parse(h.storage.map.get(`${P}${key(5)}`)!);
    expect(kept.state).toEqual({});
    expect(kept.heights).toEqual([[640, 74]]);
    expect(h.storage.map.has(`${P}${key(1)}`)).toBe(false);
  });

  it("skips a dirty key that eviction removed: no resurrection, no undefined", () => {
    const memory = createFenceMemory(h.deps);
    h.clock.t -= 10 * DAY;
    memory.settle(key(9999), CODE, 640, 74); // dirty, and the least recent
    h.clock.t += 10 * DAY;
    for (let i = 0; i < FENCE_MEMORY.maxRecords; i++) memory.settle(key(i), CODE, 640, 74);
    memory.flush();
    expect(h.storage.map.has(`${P}${key(9999)}`)).toBe(false);
    for (const value of h.storage.map.values()) expect(value).not.toBe("undefined");
    expect(count(h.storage.map)).toBeLessThanOrEqual(FENCE_MEMORY.maxRecords);
  });

  it("stays within the budget with two windows interleaving flushes from their own census", () => {
    const storage = new StubStorage();
    const clock = { t: 1_000 * DAY };
    const a = createFenceMemory(harness(storage, clock).deps);
    const b = createFenceMemory(harness(storage, clock).deps);
    // Both start from about half the budget.
    for (let i = 0; i < 25; i++) a.setState(`seed${i}#openui-lang#0`, CODE, "s", "c@1", "x".repeat(1_900), true);
    a.flush();
    b.read("seed0#openui-lang#0");
    for (let round = 0; round < 25; round++) {
      clock.t += 1;
      a.setState(`a${round}#openui-lang#0`, CODE, "s", "c@1", "x".repeat(1_900), true);
      b.setState(`b${round}#openui-lang#0`, CODE, "s", "c@1", "x".repeat(1_900), true);
      if (round % 2 === 0) {
        a.flush();
        b.flush();
      } else {
        b.flush();
        a.flush();
      }
    }
    expect(storage.history.every(withinBudget)).toBe(true);
    expect(count(storage.map)).toBeGreaterThan(0);
  });

  it("survives a kill after every write: each snapshot is within budget and every record parses as old or new", () => {
    const memory = createFenceMemory(h.deps);
    for (let i = 0; i < 40; i++) memory.setState(key(i), CODE, "s", "c@1", "x".repeat(1_500), true);
    memory.flush();
    const before = new Map(h.storage.map);
    h.storage.history = [];
    // Growing writes come first and shrinking ones last, so only counting
    // growth (not the net change) keeps every prefix of the flush in budget.
    for (let i = 40; i < 60; i++) memory.setState(key(i), CODE, "s", "c@1", "w".repeat(1_900), true);
    for (let i = 0; i < 40; i += 2) memory.setState(key(i), CODE, "s", "c@1", "y".repeat(1_900), true);
    for (let i = 1; i < 40; i += 2) memory.setState(key(i), CODE, "s", "c@1", "z", true);
    memory.flush();
    const after = new Map(h.storage.map);
    for (const snapshot of h.storage.history) {
      expect(withinBudget(snapshot)).toBe(true);
      for (const [k, v] of snapshot) {
        expect(() => JSON.parse(v)).not.toThrow();
        expect([before.get(k), after.get(k)]).toContain(v);
      }
    }
  });

  it("handles a storage-full error partway through a flush: keeps what was written, evicts to half, retries once, then runs on memory", () => {
    const memory = createFenceMemory(h.deps);
    for (let i = 0; i < 20; i++) {
      h.clock.t += 1;
      memory.setState(key(i), CODE, "s", "c@1", "x".repeat(1_900), true);
    }
    memory.flush();
    h.storage.quotaUnits = 60_000; // the origin is fuller than our budget allows for
    for (let i = 20; i < 50; i++) {
      h.clock.t += 1;
      memory.setState(key(i), CODE, "s", "c@1", "x".repeat(1_900), true);
    }
    memory.flush();
    expect(memory.mode).toBe("storage");
    expect(h.storage.map.has(`${P}${key(49)}`)).toBe(true);
    expect(h.storage.map.has(`${P}${key(0)}`)).toBe(false);
    expect(units(h.storage.map)).toBeLessThanOrEqual(FENCE_MEMORY.maxUnits / 2);
    expect(h.storage.history.every(withinBudget)).toBe(true);
    h.storage.full = true;
    memory.settle(key(99), CODE, 640, 74);
    memory.flush();
    expect(memory.mode).toBe("memory");
    expect(memory.heightFor(key(99), CODE, 640)).toBe(74);
  });
});

describe("refusal", () => {
  it("runs on memory alone when storage is blocked, and never throws", () => {
    h.storage.blocked = true;
    const memory = createFenceMemory(h.deps);
    expect(memory.read(key(1))).toBeNull();
    memory.settle(key(1), CODE, 640, 74);
    expect(() => memory.flush()).not.toThrow();
    expect(memory.mode).toBe("memory");
    expect(memory.heightFor(key(1), CODE, 640)).toBe(74);
  });

  it("runs on memory alone when there is no storage", () => {
    const memory = createFenceMemory({ ...h.deps, storage: () => null });
    memory.settle(key(1), CODE, 640, 74);
    memory.flush();
    expect(memory.mode).toBe("memory");
    expect(memory.heightFor(key(1), CODE, 640)).toBe(74);
  });

  it("deletes corrupt, foreign-version and wrong-shape records when it reads them", () => {
    h.storage.map.set(`${P}${key(1)}`, "{not json");
    h.storage.map.set(`${P}${key(2)}`, JSON.stringify({ v: 2, at: 1, code: CODE, heights: [], state: {} }));
    h.storage.map.set(`${P}${key(3)}`, JSON.stringify({ v: 1, at: 1, code: CODE, heights: [[1, "x"]], state: {} }));
    h.storage.map.set("bb.other", "kept");
    const memory = createFenceMemory(h.deps);
    for (const i of [1, 2, 3]) expect(memory.read(key(i))).toBeNull();
    expect([...h.storage.map.keys()]).toEqual(["bb.other"]);
  });
});

describe("the session sweep", () => {
  function seedOld() {
    const memory = createFenceMemory(h.deps);
    memory.settle(key(1), CODE, 640, 74);
    memory.setState(key(1), CODE, "s", "c@1", 7, true);
    memory.settle(key(2), CODE, 640, 80);
    memory.setState(key(2), CODE, "s", "c@1", 8, true);
    memory.flush();
    h.clock.t += 31 * DAY;
  }

  it("drops state unread for 31 days at the next session's sweep, keeping its heights, once per session", () => {
    seedOld();
    const next = harness(h.storage, h.clock);
    const memory = createFenceMemory(next.deps);
    memory.read(key(50)); // the first fence mount schedules the sweep
    expect(next.idles).toHaveLength(1);
    next.runIdle();
    const stored = JSON.parse(h.storage.map.get(`${P}${key(1)}`)!);
    expect(stored.state).toEqual({});
    expect(stored.heights).toEqual([[640, 74]]);
    memory.read(key(51));
    expect(next.idles).toHaveLength(0);
  });

  it("expires a cached key through the cache and the flush", () => {
    seedOld();
    const next = harness(h.storage, h.clock);
    const memory = createFenceMemory(next.deps);
    memory.heightFor(key(1), CODE, 640); // cached, no expiry write yet
    const sets = h.storage.sets;
    next.runIdle();
    expect(memory.getState(key(1), CODE, "s", "c@1")).toBeUndefined();
    expect(h.storage.sets).toBe(sets + 1); // key(2), not in the cache, rewritten in place
    memory.flush();
    expect(JSON.parse(h.storage.map.get(`${P}${key(1)}`)!).state).toEqual({});
  });

  it("works one record per slice and does not skip a key after removing a corrupt one", () => {
    seedOld();
    const keys = [...h.storage.map.keys()];
    const corrupt = new Map([[`${P}corrupt#openui-lang#0`, "{"]]);
    h.storage.map = new Map([...corrupt, ...h.storage.map]);
    const next = harness(h.storage, h.clock);
    const memory = createFenceMemory(next.deps);
    memory.read(key(50));
    next.runIdle(0); // a slice with no time still handles one record
    expect([...h.storage.map.keys()]).toEqual(keys);
    for (const k of keys) expect(JSON.parse(h.storage.map.get(k)!).state).toEqual({});
  });

  it("does not run in memory-only mode", () => {
    seedOld();
    h.storage.blocked = true;
    const next = harness(h.storage, h.clock);
    const memory = createFenceMemory(next.deps);
    memory.read(key(50));
    next.runIdle();
    h.storage.blocked = false;
    expect(JSON.parse(h.storage.map.get(`${P}${key(1)}`)!).state).not.toEqual({});
  });
});

describe("clearAll", () => {
  it("clears storage in memory-only mode too", () => {
    h.storage.map.set("bb.other", "kept");
    h.storage.map.set(`${P}${key(1)}`, "{}");
    h.storage.blocked = true;
    const memory = createFenceMemory(h.deps);
    memory.read(key(2));
    expect(memory.mode).toBe("memory");
    h.storage.blocked = false;
    memory.clearAll();
    expect([...h.storage.map.keys()]).toEqual(["bb.other"]);
    h.storage.blocked = true;
    expect(() => memory.clearAll()).not.toThrow();
  });

  it("removes every key of ours and nothing else, and empties pending writes", () => {
    h.storage.map.set("bb.other", "kept");
    const memory = createFenceMemory(h.deps);
    memory.settle(key(1), CODE, 640, 74);
    memory.flush();
    memory.settle(key(2), CODE, 640, 74); // pending
    memory.clearAll();
    memory.flush();
    h.runTimers();
    expect([...h.storage.map.keys()]).toEqual(["bb.other"]);
    expect(memory.read(key(1))).toBeNull();
    expect(memory.heightFor(key(2), CODE, 640)).toBeNull();
  });

  it("counts each card once: stored, written but pending, or session-only state", () => {
    const memory = createFenceMemory(h.deps);
    expect(memory.clearAll()).toEqual({ outcome: "cleared", cards: 0 });
    memory.settle(key(1), CODE, 640, 74);
    memory.setState(key(1), CODE, "s", "c@1", 1, true);
    memory.flush(); // key(1): stored and cached
    h.storage.map.set(`${P}${key(2)}`, "not a record"); // key(2): stored only, even unreadable
    memory.settle(key(3), CODE, 640, 74); // key(3): pending
    memory.setState(key(4), CODE, "s", "c@1", "typed", false); // key(4): a record and session state
    memory.read(key(5)); // key(5): read, nothing there
    expect(memory.clearAll()).toEqual({ outcome: "cleared", cards: 4 });
    expect(memory.clearAll()).toEqual({ outcome: "cleared", cards: 0 });
  });

  it("tells other windows by setting and removing a key outside the prefix, leaving nothing behind", () => {
    h.storage.map.set("bb.other", "kept");
    const memory = createFenceMemory(h.deps);
    memory.settle(key(1), CODE, 640, 74);
    memory.flush();
    const before = h.storage.history.length;
    memory.clearAll();
    const steps = h.storage.history.slice(before).map((map) => [...map.keys()].sort());
    expect(steps).toEqual([["bb.other"], ["bb.other", FENCE_MEMORY.clearKey].sort(), ["bb.other"]]);
    expect(FENCE_MEMORY.clearKey.startsWith(P)).toBe(false);
  });

  it("goes up in clears() and tells each onClear listener, until it unsubscribes", () => {
    const memory = createFenceMemory(h.deps);
    const heard: number[] = [];
    const stop = memory.onClear(() => heard.push(memory.clears()));
    expect(memory.clears()).toBe(0);
    memory.clearAll();
    memory.clearAll();
    stop();
    memory.clearAll();
    expect([heard, memory.clears()]).toEqual([[1, 2], 3]);
  });

  it("warns again about over-cap state after a clear", () => {
    const memory = createFenceMemory(h.deps);
    const big = "x".repeat(FENCE_MEMORY.stateMaxUnits);
    memory.setState(key(1), CODE, "s", "c@1", big, true);
    memory.clearAll();
    memory.setState(key(1), CODE, "s", "c@1", big, true);
    expect(h.warnings).toHaveLength(2);
  });

  it("still removes our keys after dispose, and writes nothing back", () => {
    const memory = createFenceMemory(h.deps);
    memory.settle(key(1), CODE, 640, 74);
    memory.flush();
    memory.settle(key(2), CODE, 640, 74);
    memory.dispose();
    expect(memory.clearAll()).toEqual({ outcome: "cleared", cards: 2 });
    memory.settle(key(3), CODE, 640, 74);
    memory.flush();
    h.runTimers();
    expect([...h.storage.map.keys()]).toEqual([]);
  });
});

const ANSWER = ["@answer", "interactive/button@1#answer"] as const;
const SENT = { sent: "Yes", source: "yes" };
const card = (i: number) => `${P}${key(i)}`;
const sentOf = (i: number) => `${P}${sentKey(key(i))}`;
const freshReader = () => createFenceMemory(harness(h.storage, h.clock).deps);
describe("sent answers in records of their own", () => {
  it("keeps a sent answer under its own key, apart from the card's heights and state", () => {
    const memory = createFenceMemory(h.deps);
    memory.settle(key(1), CODE, 640, 74);
    memory.setState(key(1), CODE, ...ANSWER, SENT, true);
    memory.flush();
    expect(JSON.parse(h.storage.map.get(card(1))!)).toMatchObject({ heights: [[640, 74]], state: {} });
    expect(JSON.parse(h.storage.map.get(sentOf(1))!)).toMatchObject({ code: CODE, heights: [], state: { "@answer": { contract: ANSWER[1], value: SENT } } });
    expect(freshReader().getState(key(1), CODE, ...ANSWER)).toEqual(SENT);
  });

  it("never touches a sent record in a clear, removes the card record, and counts the card", () => {
    const memory = createFenceMemory(h.deps);
    memory.settle(key(1), CODE, 640, 74);
    memory.setState(key(1), CODE, "s", "c@1", 3, true);
    memory.setState(key(1), CODE, ...ANSWER, SENT, true);
    memory.flush();
    const before = h.storage.map.get(sentOf(1));
    const writes = h.storage.history.length;
    expect(memory.clearAll()).toEqual({ outcome: "cleared", cards: 1 });
    expect(h.storage.history.slice(writes).every((map) => map.get(sentOf(1)) === before)).toBe(true);
    expect([...h.storage.map.keys()]).toEqual([sentOf(1)]);
    expect([memory.getState(key(1), CODE, ...ANSWER), memory.getState(key(1), CODE, "s", "c@1"), memory.heightFor(key(1), CODE, 640)]).toEqual([SENT, undefined, null]);
    expect(memory.clearAll()).toEqual({ outcome: "cleared", cards: 0 });
  });

  it("keeps a sent answer not yet written queued through a clear, and writes it after", () => {
    const memory = createFenceMemory(h.deps);
    memory.settle(key(1), CODE, 640, 74);
    memory.setState(key(1), CODE, ...ANSWER, SENT, true); // pending
    memory.clearAll();
    expect(memory.getState(key(1), CODE, ...ANSWER)).toEqual(SENT);
    h.runTimers();
    expect([freshReader().getState(key(1), CODE, ...ANSWER), h.storage.map.has(card(1))]).toEqual([SENT, false]);
  });

  it("does not read back a card record whose read the clear was refused, once storage answers again", () => {
    const writer = createFenceMemory(harness(h.storage, h.clock).deps);
    writer.settle(key(1), CODE, 640, 74);
    writer.flush();
    const memory = createFenceMemory(h.deps);
    h.storage.beforeGet = (k) => {
      if (k === card(1)) throw new DOMException("refused", "SecurityError");
    };
    expect(memory.clearAll()).toMatchObject({ outcome: "incomplete", remaining: null });
    h.storage.beforeGet = null;
    expect(h.storage.map.has(card(1))).toBe(true); // left alone
    expect(memory.heightFor(key(1), CODE, 640)).toBeNull();
  });

  it("counts a card with session-only state", () => {
    const memory = createFenceMemory(h.deps);
    memory.setState(key(1), CODE, "s", "c@1", "typed", false);
    expect(memory.clearAll()).toEqual({ outcome: "cleared", cards: 1 });
  });

  it("evicts every card record before any sent record, so a card is not unfolded for room", () => {
    const memory = createFenceMemory(h.deps);
    memory.setState(key(0), CODE, ...ANSWER, SENT, true); // the oldest use of all
    memory.flush();
    for (let i = 1; i <= FENCE_MEMORY.maxRecords; i++) {
      h.clock.t += 1;
      memory.settle(key(i), CODE, 640, 74);
    }
    memory.flush();
    expect(h.storage.map.has(sentOf(0))).toBe(true);
    expect(count(h.storage.map)).toBeLessThanOrEqual(FENCE_MEMORY.maxRecords);
    expect(freshReader().getState(key(0), CODE, ...ANSWER)).toEqual(SENT);
  });
});

describe("the clear rule, across two windows and every refusal (storage now is the only truth)", () => {
  type Refusal = (storage: StubStorage, access: (refused: boolean) => void) => void;

  /**
   * Stale: settled key(1) and key(2) (heights only) and caches key(1) without the answer.
   * Writer: read key(1), then sent an answer for it and flushed. Storage: key(1) and key(2) card
   * records with heights, and key(1)'s sent record.
   */
  function twoWindows() {
    const stale = createFenceMemory(h.deps);
    const hW = harness(h.storage, h.clock);
    const writer = createFenceMemory(hW.deps);
    stale.settle(key(1), CODE, 640, 74);
    stale.settle(key(2), CODE, 640, 80);
    stale.flush();
    h.clock.t += 1_000;
    writer.read(key(1));
    writer.setState(key(1), CODE, ...ANSWER, SENT, true);
    writer.flush();
    expect(JSON.parse(h.storage.map.get(sentOf(1))!).state["@answer"].value).toEqual(SENT);
    // Both windows listen, as the plugin's overlay has them do.
    stale.listen();
    writer.listen();
    expect([h.remote.length, hW.remote.length]).toEqual([1, 1]);
    return { stale: { memory: stale, h }, writer: { memory: writer, h: hW } };
  }

  it.each<[string, Refusal, Record<string, unknown>]>([
    ["nothing refused", () => {}, { outcome: "cleared", cards: 2 }],
    ["storage access refused (the getter throws)", (_, access) => access(true), { outcome: "incomplete", remaining: null }],
    ["the list refused", (s) => void (s.refuseList = true), { outcome: "incomplete", remaining: null }],
    ["the read of the answered card's record refused", (s) => void (s.beforeGet = (k) => { if (k === card(1)) throw new DOMException("refused", "SecurityError"); }), { outcome: "incomplete", remaining: null }],
    ["the removal of the answered card's record refused", (s) => void s.refuseRemove.add(card(1)), { outcome: "incomplete", remaining: 1 }],
    ["the removal of the answered card's record ignored", (s) => void s.ignoreRemove.add(card(1)), { outcome: "incomplete", remaining: 1 }],
    ["the removal of the other card's record refused", (s) => void s.refuseRemove.add(card(2)), { outcome: "incomplete", remaining: 1 }],
    ["the read-back of the answered card's record refused", (s) => void (s.beforeGet = (k, reads) => { if (k === card(1) && reads >= 1) throw new DOMException("refused", "SecurityError"); }), { outcome: "incomplete", remaining: null }],
    ["the notice refused", (s) => void s.refuseSet.add(FENCE_MEMORY.clearKey), { outcome: "unannounced", cards: 2 }],
    ["every write and removal of the sent key refused", (s) => (s.refuseSet.add(sentOf(1)), s.refuseRemove.add(sentOf(1))), { outcome: "cleared", cards: 2 }],
  ])("%s", (_, refuse, expected) => {
    for (const clearer of ["stale", "writer"] as const) {
      h = harness();
      const windows = twoWindows();
      const listener = windows[clearer === "stale" ? "writer" : "stale"];
      const access = (refused: boolean) => {
        windows.stale.h.access.refused = refused;
        windows.writer.h.access.refused = refused;
      };
      const sentBefore = h.storage.map.get(sentOf(1));
      refuse(h.storage, access);
      h.storage.resetReads();
      const before = h.storage.history.length;
      expect(windows[clearer].memory.clearAll(), clearer).toMatchObject(expected);
      // The listener hears only a notice that was written, and cleans up under the same refusals.
      if (h.storage.history.slice(before).some((map) => map.has(FENCE_MEMORY.clearKey))) for (const deliver of listener.h.remote) deliver();
      // The sent record is byte for byte what the writer wrote, at every step of the clear and the cleanup.
      expect(h.storage.history.slice(before).every((map) => map.get(sentOf(1)) === sentBefore), clearer).toBe(true);
      expect(windows.writer.memory.getState(key(1), CODE, ...ANSWER), clearer).toEqual(SENT);
      // A reload with nothing refused still has the answer.
      access(false);
      h.storage.refuseList = false;
      h.storage.beforeGet = null;
      for (const set of [h.storage.refuseSet, h.storage.ignoreSet, h.storage.refuseRemove, h.storage.ignoreRemove]) set.clear();
      expect(freshReader().getState(key(1), CODE, ...ANSWER), clearer).toEqual(SENT);
      // A retry finishes: only the sent record is left, unchanged.
      expect(windows[clearer].memory.clearAll(), clearer).toMatchObject({ outcome: "cleared" });
      for (const deliver of listener.h.remote) deliver();
      for (const w of [windows.stale, windows.writer]) w.h.runTimers();
      const reader = freshReader();
      expect([reader.getState(key(1), CODE, ...ANSWER), reader.heightFor(key(1), CODE, 640), reader.read(key(2))], clearer).toEqual([SENT, null, null]);
      expect([[...h.storage.map.keys()], h.storage.map.get(sentOf(1)) === sentBefore], clearer).toEqual([[sentOf(1)], true]);
    }
  });

  it("keeps an answer another window sends and writes between the clear's read and its removal, then closes, on a reload with no event", () => {
    const clearer = createFenceMemory(h.deps);
    const hW = harness(h.storage, h.clock);
    const writer = createFenceMemory(hW.deps);
    clearer.settle(key(1), CODE, 640, 74);
    clearer.flush();
    writer.read(key(1));
    let landed = false;
    h.storage.afterGet = (k) => {
      if (k !== card(1) || landed) return;
      landed = true;
      writer.setState(key(1), CODE, ...ANSWER, SENT, true);
      writer.flush();
      writer.dispose(); // closes: it never hears of the clear
    };
    expect(clearer.clearAll()).toMatchObject({ outcome: "cleared" });
    h.storage.afterGet = null;
    expect(landed).toBe(true);
    const reader = freshReader();
    expect([reader.getState(key(1), CODE, ...ANSWER), reader.heightFor(key(1), CODE, 640)]).toEqual([SENT, null]);
  });
});

describe("what a clear says when storage does not let it finish", () => {
  const stored = (i: number) => `${P}${key(i)}`;
  it.each<[string, (s: StubStorage) => void, unknown, string[]]>([
    ["a key whose removal throws", (s) => s.refuseRemove.add(stored(1)), { outcome: "incomplete", cards: 2, remaining: 1 }, [stored(1)]],
    ["a key whose removal does nothing", (s) => s.ignoreRemove.add(stored(2)), { outcome: "incomplete", cards: 2, remaining: 1 }, [stored(2)]],
    ["the news refused", (s) => s.refuseSet.add(FENCE_MEMORY.clearKey), { outcome: "unannounced", cards: 2 }, []],
    ["a key left and the news refused", (s) => (s.refuseRemove.add(stored(1)), s.refuseSet.add(FENCE_MEMORY.clearKey)), { outcome: "incomplete", cards: 2, remaining: 1 }, [stored(1)]],
    ["the news's own removal refused (the news went out)", (s) => s.refuseRemove.add(FENCE_MEMORY.clearKey), { outcome: "cleared", cards: 2 }, [FENCE_MEMORY.clearKey]],
    ["storage blocked", (s) => void (s.blocked = true), { outcome: "incomplete", cards: 2, remaining: null }, [stored(1), stored(2)]],
  ])("%s", (_, refuse, result, left) => {
    const memory = createFenceMemory(h.deps);
    memory.settle(key(1), CODE, 640, 74);
    memory.settle(key(2), CODE, 640, 74);
    memory.flush();
    refuse(h.storage);
    expect(memory.clearAll()).toEqual(result);
    expect([...h.storage.map.keys()].sort()).toEqual(left.sort());
    // This window forgets either way, and its fences hear of it.
    expect([memory.heightFor(key(1), CODE, 640), memory.clears()]).toEqual([null, 1]);
  });

  it("is finished with no storage at all: nothing kept, no window to tell", () => {
    const memory = createFenceMemory({ ...h.deps, storage: () => null });
    memory.settle(key(1), CODE, 640, 74);
    expect(memory.clearAll()).toEqual({ outcome: "cleared", cards: 1 });
  });

  it("tells again after a marker its removal left behind, and finishes once storage lets it", () => {
    const memory = createFenceMemory(h.deps);
    h.storage.refuseRemove.add(FENCE_MEMORY.clearKey);
    memory.clearAll();
    const first = h.storage.map.get(FENCE_MEMORY.clearKey);
    memory.clearAll();
    expect(h.storage.map.get(FENCE_MEMORY.clearKey)).not.toBe(first);
    h.storage.refuseRemove.clear();
    memory.settle(key(1), CODE, 640, 74);
    memory.flush();
    h.storage.refuseRemove.add(`${P}${key(1)}`);
    expect(memory.clearAll().outcome).toBe("incomplete");
    h.storage.refuseRemove.clear();
    expect(memory.clearAll()).toEqual({ outcome: "cleared", cards: 1 });
    expect([...h.storage.map.keys()]).toEqual([]);
  });
});

describe("a clear in another window", () => {
  it("drops this window's cache, pending writes and session state, removes the keys it held, and goes up in clears()", () => {
    const a = createFenceMemory(h.deps);
    const hB = harness(h.storage, h.clock);
    const b = createFenceMemory(hB.deps);
    b.listen();
    a.settle(key(1), CODE, 640, 74);
    a.flush();
    b.setState(key(2), CODE, "s", "c@1", 7, true);
    b.setState(key(3), CODE, "s", "c@1", "typed", false);
    b.flush();
    b.settle(key(4), CODE, 640, 90); // pending in B
    expect(a.clearAll()).toEqual({ outcome: "cleared", cards: 2 }); // key(1) and key(2), both stored
    // B's flush lands after A's removal and before B hears of it: key(2) and key(4) come back.
    b.setState(key(2), CODE, "s", "c@1", 8, true);
    b.flush();
    expect([...h.storage.map.keys()].sort()).toEqual([`${P}${key(2)}`, `${P}${key(4)}`]);
    const heard: number[] = [];
    b.onClear(() => heard.push(b.clears()));
    for (const deliver of hB.remote) deliver();
    expect([...h.storage.map.keys()]).toEqual([]);
    expect([b.getState(key(2), CODE, "s", "c@1"), b.getState(key(3), CODE, "s", "c@1"), b.heightFor(key(4), CODE, 640)]).toEqual([undefined, undefined, null]);
    hB.runTimers();
    b.flush();
    expect([...h.storage.map.keys()]).toEqual([]);
    expect([heard, a.clears(), b.clears()]).toEqual([[1], 1, 1]);
  });

  it("leaves a key this window never held, and does not tell the other windows again", () => {
    const hB = harness(h.storage, h.clock);
    const b = createFenceMemory(hB.deps);
    b.listen();
    h.storage.map.set(`${P}${key(9)}`, "{}"); // written after the clear by a third window
    b.read(key(1));
    const before = h.storage.history.length;
    for (const deliver of hB.remote) deliver();
    expect(h.storage.map.has(`${P}${key(9)}`)).toBe(true);
    expect(h.storage.history.slice(before).some((map) => map.has(FENCE_MEMORY.clearKey))).toBe(false);
  });

  it("is heard only while listen() is held: none at creation, one listener however many hold it, none after the last stop", () => {
    const memory = createFenceMemory(h.deps);
    expect(h.remote).toHaveLength(0);
    const a = memory.listen();
    const b = memory.listen();
    expect(h.remote).toHaveLength(1);
    a();
    a(); // a second stop of the same hold counts once
    expect(h.remote).toHaveLength(1);
    b();
    expect(h.remote).toHaveLength(0);
    // Fence attach is not a listen: it holds the hide listener only.
    const detach = memory.attach();
    expect([h.remote.length, h.hide.length]).toEqual([0, 1]);
    detach();
  });

  it("is not heard after dispose, and a listen() after dispose adds nothing", () => {
    const memory = createFenceMemory(h.deps);
    const stop = memory.listen();
    expect(h.remote).toHaveLength(1);
    memory.dispose();
    expect(h.remote).toHaveLength(0);
    stop();
    memory.listen(); // would be a first listen
    expect(h.remote).toHaveLength(0);
    const unused = createFenceMemory(h.deps);
    unused.dispose();
    unused.listen();
    expect(h.remote).toHaveLength(0);
  });

  it("listening again rereads the card records taken from storage; a pending write, a card never stored, session state and sent answers stay", () => {
    const memory = createFenceMemory(h.deps);
    const stop = memory.listen();
    memory.settle(key(1), CODE, 640, 74);
    memory.setState(key(5), CODE, ...ANSWER, SENT, true);
    memory.settle(key(6), CODE, 640, 60);
    memory.flush();
    memory.settle(key(6), CODE, 800, 50); // stored, with a write pending
    memory.read(key(2)); // absent
    memory.setState(key(3), CODE, "s", "c@1", "typed", false); // session only: a record made here, never stored
    memory.setState(key(4), CODE, "s", "c@1", 5, true); // pending
    stop();
    // Unheard meanwhile: another window clears key(1), and a third writes key(2).
    h.storage.removeItem(card(1));
    h.storage.setItem(card(2), JSON.stringify({ v: 1, at: h.clock.t, code: CODE, heights: [[640, 90]], state: {} }));
    memory.listen();
    const reads: string[] = [];
    h.storage.beforeGet = (k) => void reads.push(k);
    expect([
      memory.heightFor(key(1), CODE, 640),
      memory.heightFor(key(2), CODE, 640),
      memory.getState(key(3), CODE, "s", "c@1"),
      memory.getState(key(4), CODE, "s", "c@1"),
      memory.getState(key(5), CODE, ...ANSWER),
      memory.heightFor(key(6), CODE, 800),
    ]).toEqual([null, 90, "typed", 5, SENT, 50]);
    expect(reads).toEqual([card(1), card(2)]);
    // The card made here still holds: a second session value on it keeps the first.
    memory.setState(key(3), CODE, "t", "c@1", "more", false);
    expect(memory.getState(key(3), CODE, "s", "c@1")).toBe("typed");
    h.runTimers();
    expect(JSON.parse(h.storage.map.get(card(4))!).state.s.value).toBe(5);
    expect(JSON.parse(h.storage.map.get(card(6))!).heights).toEqual([[640, 60], [800, 50]]);
    expect(h.storage.map.has(card(1))).toBe(false);
  });

  it("the first listen rereads nothing, and in memory mode a later one keeps the cache", () => {
    const memory = createFenceMemory(h.deps);
    memory.settle(key(1), CODE, 640, 74);
    memory.flush();
    const reads: string[] = [];
    h.storage.beforeGet = (k) => void reads.push(k);
    memory.listen()();
    expect([memory.heightFor(key(1), CODE, 640), reads]).toEqual([74, []]);
    h.storage.blocked = true;
    memory.settle(key(2), CODE, 640, 80);
    memory.flush(); // refused: memory mode
    expect(memory.mode).toBe("memory");
    memory.listen();
    expect([memory.heightFor(key(1), CODE, 640), memory.heightFor(key(2), CODE, 640)]).toEqual([74, 80]);
  });
});

describe("watch", () => {
  it("tells every listener on the same entry a stored or session value, synchronously, until it unsubscribes", () => {
    const memory = createFenceMemory(h.deps);
    const a: unknown[] = [];
    const b: unknown[] = [];
    const stopA = memory.watch(key(1), CODE, "s", "c@1", (v) => a.push(v));
    memory.watch(key(1), CODE, "s", "c@1", (v) => b.push(v));
    expect(memory.setState(key(1), CODE, "s", "c@1", 3, true)).toBe("kept");
    expect(memory.setState(key(1), CODE, "s", "c@1", "typed", false)).toBe("memory");
    expect(a).toEqual([3, "typed"]);
    expect(b).toEqual([3, "typed"]);
    stopA();
    memory.setState(key(1), CODE, "s", "c@1", 4, true);
    expect(a).toEqual([3, "typed"]);
    expect(b).toEqual([3, "typed", 4]);
  });

  it("sees the new value from inside the listener", () => {
    const memory = createFenceMemory(h.deps);
    let seen: unknown;
    memory.watch(key(1), CODE, "s", "c@1", () => (seen = memory.getState(key(1), CODE, "s", "c@1")));
    memory.setState(key(1), CODE, "s", "c@1", "typed", false);
    expect(seen).toBe("typed");
  });

  it("tells no one of a refused value, or of another key, code, component or contract", () => {
    const memory = createFenceMemory(h.deps);
    const heard: unknown[] = [];
    memory.watch(key(1), CODE, "s", "c@1", (v) => heard.push(v));
    expect(memory.setState(key(1), CODE, "s", "c@1", () => 1, true)).toBe("refused");
    memory.setState(key(2), CODE, "s", "c@1", 1, true);
    memory.setState(key(1), OTHER, "s", "c@1", 1, true);
    memory.setState(key(1), CODE, "t", "c@1", 1, true);
    memory.setState(key(1), CODE, "s", "c@2", 1, true);
    expect(heard).toEqual([]);
  });

  it("fires nothing on load, flush, clearAll or attach", () => {
    const memory = createFenceMemory(h.deps);
    memory.setState(key(1), CODE, "s", "c@1", 1, true);
    memory.flush();
    const next = createFenceMemory(harness(h.storage, h.clock).deps);
    const heard: unknown[] = [];
    next.watch(key(1), CODE, "s", "c@1", (v) => heard.push(v));
    next.attach();
    expect(next.getState(key(1), CODE, "s", "c@1")).toBe(1);
    next.flush();
    next.clearAll();
    expect(heard).toEqual([]);
  });
});

describe("dispose", () => {
  it("drops the pending flush and the hide listener, and nothing it is told later reaches storage", () => {
    const memory = createFenceMemory(h.deps);
    memory.attach();
    memory.setState(key(1), CODE, "s", "c@1", 1, true);
    memory.dispose();
    expect(h.hide).toHaveLength(0);
    memory.setState(key(1), CODE, "s", "c@1", 2, true);
    memory.settle(key(2), CODE, 640, 74);
    memory.flush();
    h.runTimers();
    h.runIdle();
    expect(h.timers.filter((t) => t.live)).toHaveLength(0);
    expect(h.storage.sets).toBe(0);
    expect(memory.getState(key(1), CODE, "s", "c@1")).toBe(2);
  });
});
