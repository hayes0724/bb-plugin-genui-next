// Thread sheets in localStorage: bounded, least recently used first, and
// never in the way: refused or broken storage leaves the session in memory.
import { describe, expect, it } from "vitest";
import { ANSWERS_STORAGE, createSheetStorage } from "./storage";
import { EMPTY_SHEET, type Sheet } from "./sheet";

class MemoryStorage {
  data = new Map<string, string>();
  writes = 0;
  failWrites = false;
  get length() {
    return this.data.size;
  }
  key(i: number) {
    return [...this.data.keys()][i] ?? null;
  }
  getItem(k: string) {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    if (this.failWrites) throw new DOMException("full", "QuotaExceededError");
    this.writes += 1;
    this.data.set(k, v);
  }
  removeItem(k: string) {
    this.data.delete(k);
  }
  clear() {
    this.data.clear();
  }
}

const sheet = (...texts: string[]): Sheet => ({
  slots: texts.map((text, i) => ({ fenceKey: `m#openui-lang#${i}`, code: "3:abc", source: "yes", text })),
  block: texts.join("\n"),
  separator: "\n\n",
});

function setup(initial?: string) {
  const backing = new MemoryStorage();
  if (initial !== undefined) backing.setItem(ANSWERS_STORAGE.key, initial);
  let clock = 1_000;
  const storage = createSheetStorage({ storage: () => backing as unknown as Storage, now: () => (clock += 1) });
  return { backing, storage };
}

describe("sheet storage", () => {
  it("keeps a thread's sheet across a fresh load", () => {
    const { backing, storage } = setup();
    storage.save("t1", sheet("Yes"));
    const again = createSheetStorage({ storage: () => backing as unknown as Storage, now: () => 5 });
    expect(again.load("t1")).toEqual(sheet("Yes"));
    expect(again.load("t2")).toBeNull();
  });

  it("removes a thread whose sheet empties", () => {
    const { backing, storage } = setup();
    storage.save("t1", sheet("Yes"));
    storage.save("t1", EMPTY_SHEET);
    expect(storage.load("t1")).toBeNull();
    expect(JSON.parse(backing.getItem(ANSWERS_STORAGE.key)!).threads).toEqual({});
  });

  it(`keeps at most ${ANSWERS_STORAGE.maxThreads} threads, dropping the least recently used`, () => {
    const { storage } = setup();
    for (let i = 0; i < ANSWERS_STORAGE.maxThreads; i++) storage.save(`t${i}`, sheet("A"));
    storage.load("t0"); // a read is a use
    storage.save("new", sheet("B"));
    expect(storage.load("t0")).not.toBeNull();
    expect(storage.load("t1")).toBeNull();
    expect(storage.load("new")).toEqual(sheet("B"));
  });

  it("keeps a sheet past the slot or text bounds in memory only", () => {
    const { backing, storage } = setup();
    const many = sheet(...Array.from({ length: ANSWERS_STORAGE.maxSlots + 1 }, (_, i) => `a${i}`));
    storage.save("t1", many);
    expect(storage.load("t1")).toEqual(many);
    expect(backing.getItem(ANSWERS_STORAGE.key)).toBe(JSON.stringify({ v: 1, threads: {} }));
    const long = sheet("x".repeat(ANSWERS_STORAGE.maxText + 1));
    storage.save("t2", long);
    expect(storage.load("t2")).toEqual(long);
    expect(JSON.parse(backing.getItem(ANSWERS_STORAGE.key)!).threads.t2).toBeUndefined();
  });

  it.each([
    ["not JSON", "{"],
    ["another version", JSON.stringify({ v: 2, threads: { t1: { at: 1, ...sheet("Yes") } } })],
    ["a slot with no text", JSON.stringify({ v: 1, threads: { t1: { at: 1, block: "Yes", separator: "", slots: [{ fenceKey: "f", code: "c", source: "b" }] } } })],
    ["a slot with no source", JSON.stringify({ v: 1, threads: { t1: { at: 1, block: "Yes", separator: "", slots: [{ fenceKey: "f", code: "c", text: "Yes" }] } } })],
    ["a block that is not its slots", JSON.stringify({ v: 1, threads: { t1: { at: 1, block: "No", separator: "", slots: [{ fenceKey: "f", code: "c", source: "b", text: "Yes" }] } } })],
    ["an odd separator", JSON.stringify({ v: 1, threads: { t1: { at: 1, block: "Yes", separator: "x", slots: [{ fenceKey: "f", code: "c", source: "b", text: "Yes" }] } } })],
    ["two slots for one fence", JSON.stringify({ v: 1, threads: { t1: { at: 1, block: "A\nB", separator: "", slots: [{ fenceKey: "f", code: "c", source: "a", text: "A" }, { fenceKey: "f", code: "c", source: "b", text: "B" }] } } })],
  ])("ignores a stored entry with %s", (_, raw) => {
    const { storage } = setup(raw);
    expect(storage.load("t1")).toBeNull();
  });

  it("keeps a valid thread beside a broken one", () => {
    const raw = JSON.stringify({ v: 1, threads: { t1: { at: 1, ...sheet("Yes") }, t2: { at: 2, block: 3 } } });
    const { storage } = setup(raw);
    expect(storage.load("t1")).toEqual(sheet("Yes"));
    expect(storage.load("t2")).toBeNull();
  });

  it("stays in memory for the session once a write is refused", () => {
    const { backing, storage } = setup();
    backing.failWrites = true;
    storage.save("t1", sheet("Yes"));
    expect(storage.load("t1")).toEqual(sheet("Yes"));
    backing.failWrites = false;
    const before = backing.writes;
    storage.save("t2", sheet("No"));
    expect(backing.writes).toBe(before);
    expect(storage.load("t2")).toEqual(sheet("No"));
  });

  it("works with no storage at all", () => {
    const storage = createSheetStorage({ storage: () => null, now: () => 1 });
    storage.save("t1", sheet("Yes"));
    expect(storage.load("t1")).toEqual(sheet("Yes"));
  });

  it("never throws when reading storage throws", () => {
    const storage = createSheetStorage({
      storage: () => {
        throw new Error("blocked");
      },
      now: () => 1,
    });
    expect(storage.load("t1")).toBeNull();
    expect(() => storage.save("t1", sheet("Yes"))).not.toThrow();
  });
});
