// What a fence remembers past its own mount: the settled height per width,
// and component state, per fence key (`${message.id}#${language}#${index}`,
// the key the SDK documents for this). App side.
//
// - One record per fence in localStorage, under `gnx.fence.v1:<key>`. Each
//   carries its own last use; there is no shared index.
// - An in-memory cache is the source of truth in a session. Reads are
//   synchronous, so a mount sees its record before its first paint. Writes
//   go to the cache and a dirty set; one shared timer, a page hide or a hidden
//   tab flushes them.
// - The budget: at most 300 of our keys and 98,304 UTF-16 code units (192 KiB)
//   of key plus value. Every flush starts with a census of our keys (lengths
//   only), so two windows cannot both pass it. Evictions come before writes,
//   and the check counts only growth, so any prefix of a flush's writes, and so
//   a kill at any point, stays within the budget.
// - State expires 30 days after its last use: on read, when its record is
//   rewritten, when eviction parses it, and in one idle sweep per session.
//   State a contract does not let persist stays in memory.
// - Any refusal (no storage, blocked, quota after one eviction and retry)
//   leaves the store on its cache for the session. Nothing here throws into
//   rendering, and nothing makes a request.
// - A sent answer ("@" entries) has a record of its own, `@<fence key>`,
//   apart from the card record (heights and card state). Eviction takes card
//   records before any sent record.
// - clearAll (Settings → Generative UI) empties the card records' cache,
//   pending writes and session state, removes the card records, and says so
//   to other windows by setting and removing one key outside the prefix. A
//   clear never touches a sent record. Every window then bumps clears(),
//   which mounted fences fold into their program's key, so they remount and
//   read again. A window told of a clear also removes the card records it
//   holds, in case its flush landed between the clear and the news of it.
//   A window hears of other windows' clears only while the plugin's overlay
//   holds listen() (features/genui/app.tsx), so turning the plugin off leaves
//   no listener on the page. Listening again rereads the card records, since
//   a clear may have come and gone meanwhile.

export const FENCE_MEMORY = {
  prefix: "gnx.fence.v1:",
  /** Set and removed at once by a clear: the other windows' storage event. Outside the prefix, so no census counts it. */
  clearKey: "gnx.fence-clear.v1",
  maxRecords: 300,
  /** 192 KiB at 2 bytes per UTF-16 code unit. */
  maxUnits: 98_304,
  /** 4 KiB of serialized state per record. */
  stateMaxUnits: 2_048,
  maxWidths: 4,
  stateTtlMs: 30 * 24 * 60 * 60 * 1000,
  /** A stored last use older than this is written with the next flush. */
  atStaleMs: 60 * 60 * 1000,
  flushMs: 250,
  evictTarget: 0.9,
  quotaTarget: 0.5,
  sweepFallbackMs: 2_000,
  width: [1, 10_000] as const,
  height: [1, 20_000] as const,
} as const;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

interface StateEntry {
  contract: string;
  value: Json;
  at: number;
}

export interface FenceRecord {
  v: 1;
  at: number;
  code: string;
  /** [width, height] pairs, oldest first. */
  heights: Array<[number, number]>;
  state: Record<string, StateEntry>;
}

export interface FenceMemoryDeps {
  storage(): Storage | null;
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
  idle(fn: (deadline: { timeRemaining(): number }) => void): void;
  /** Calls `fn` on page hide and on the tab turning hidden; returns the unsubscribe. */
  onHide(fn: () => void): () => void;
  /** Calls `fn` when another window clears fence memory (sets FENCE_MEMORY.clearKey) or empties the storage; returns the unsubscribe. */
  onRemoteClear(fn: () => void): () => void;
  warn(message: string): void;
}

/**
 * What a clear did. "cleared": no card record is left in storage and the
 * other windows were told (or there is no storage). "incomplete": `remaining`
 * card records are still stored, or null when storage could not be read.
 * "unannounced": no card record is left, but the news for other windows
 * could not be written.
 */
export type ClearResult =
  | { outcome: "cleared"; cards: number }
  | { outcome: "incomplete"; cards: number; remaining: number | null }
  | { outcome: "unannounced"; cards: number };

export interface FenceMemory {
  /** The record for `key`, or null. Marks the first fence mount (census, sweep). */
  read(key: string): Readonly<FenceRecord> | null;
  /** The settled height for this code at this width, or null. */
  heightFor(key: string, code: string, width: number): number | null;
  /**
   * Keeps `height` as the newest settled height at `width`. When the record
   * already holds exactly that as its newest, nothing changes and nothing is
   * written: a fence that mounts again, or is measured again at the same
   * size, does not rewrite its record (its last use is kept lazily, as a
   * read's is).
   */
  settle(key: string, code: string, width: number, height: number): void;
  /** The kept value for this component under `contract`, only if it was kept for this `code`. */
  getState(key: string, code: string, componentId: string, contract: string): unknown;
  /** "kept" (persisted), "memory" (this session only) or "refused" (not JSON). */
  setState(key: string, code: string, componentId: string, contract: string, value: unknown, persist: boolean): "kept" | "memory" | "refused";
  /**
   * Calls `listener` with each value setState keeps for this same entry
   * ("kept" or "memory", never "refused"), synchronously, after the value is
   * readable. In memory only: loading, flushing, clearAll and attach fire
   * nothing. Returns the unsubscribe.
   */
  watch(key: string, code: string, componentId: string, contract: string, listener: (value: unknown) => void): () => void;
  flush(): void;
  /**
   * Forgets every card: the card records' pending writes, cache, session
   * state and keys in storage, whatever the mode, and tells the other
   * windows. Sent answers (their own records, `sentKey`) are never touched.
   * Says how many cards (fence keys) had a card record, stored or in
   * memory, or session state, and whether storage let it finish. This window
   * forgets either way; watch() hears nothing; clears() goes up here and in
   * the windows told.
   */
  clearAll(): ClearResult;
  /** How many clears this window has seen, its own and other windows'. */
  clears(): number;
  /** Calls `listener` after each clear this window sees; returns the unsubscribe. For useSyncExternalStore with clears(). */
  onClear(listener: () => void): () => void;
  /** Teardown: drops the pending flush and the hide and other-window clear listeners. Nothing this memory is told afterwards reaches storage, except a clearAll, which still clears it. */
  dispose(): void;
  /** Listens for page hide while at least one fence is attached; returns the detach. */
  attach(): () => void;
  /**
   * Listens for other windows' clears until the returned stop; the plugin's
   * overlay holds it while the plugin is on. Counted: the last stop drops the
   * listener. A first listen after a stop rereads from storage every card
   * record it had read or written there (not one with a write pending), as
   * another window may have cleared meanwhile; sent answers and session state
   * stay.
   */
  listen(): () => void;
  readonly mode: "storage" | "memory";
}

/** A 53-bit string hash (cyrb53), public domain. */
function hash53(text: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** The `code` of a record: the normalized text's length and hash. */
export const fenceCode = (normalized: string): string => `${normalized.length}:${hash53(normalized).toString(36)}`;

/** Whether `a` and `b` are the same JSON value, structurally. */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (typeof a === "number") return typeof b === "number" && Number.isFinite(a) && a === b;
  if (a === null || typeof a === "string" || typeof a === "boolean") return a === b;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => jsonEqual(item, b[i]));
  if (typeof a === "object" && Object.getPrototypeOf(a) === Object.prototype) {
    if (typeof b !== "object" || b === null || Array.isArray(b)) return false;
    const keys = Object.keys(a as object);
    const other = Object.keys(b as object);
    return keys.length === other.length && keys.every((k) => Object.hasOwn(b as object, k) && jsonEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return false;
}

/** `value` as JSON if it survives a round trip unchanged, else undefined. */
function asJson(value: unknown): Json | undefined {
  try {
    const text = JSON.stringify(value);
    if (text === undefined) return undefined;
    const parsed = JSON.parse(text) as Json;
    return jsonEqual(value, parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const clamp = (value: number, [min, max]: readonly [number, number]) => Math.min(max, Math.max(min, Math.round(value)));
const isInt = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);

/** The record in `text`, or null for anything that is not one of ours at this version. */
function parseRecord(text: string): FenceRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== 1 || typeof r.at !== "number" || typeof r.code !== "string") return null;
  if (!Array.isArray(r.heights) || r.heights.length > FENCE_MEMORY.maxWidths) return null;
  if (!r.heights.every((pair) => Array.isArray(pair) && pair.length === 2 && isInt(pair[0]) && isInt(pair[1]))) return null;
  if (typeof r.state !== "object" || r.state === null || Array.isArray(r.state)) return null;
  for (const entry of Object.values(r.state as object)) {
    const e = entry as Record<string, unknown>;
    if (typeof e !== "object" || e === null || typeof e.contract !== "string" || typeof e.at !== "number" || !("value" in e)) return null;
  }
  return raw as FenceRecord;
}

/**
 * A fence's own entries ("@…", a sent answer) are kept in a record of their
 * own, under this key: `gnx.fence.v1:@<fence key>`. Fence keys never start
 * with "@". A clear never reads, writes or removes it, so a submission that
 * lands at any moment of a clear, from any window, is untouched: nothing for
 * an answer is ever read and then rewritten.
 */
export const sentKey = (key: string): string => `@${key}`;
const isSent = (key: string): boolean => key.startsWith("@");

interface CacheEntry {
  record: FenceRecord | null;
  /** The last use as stored, or null when not in storage. */
  storedAt: number | null;
}

class Refused extends Error {}

export function createFenceMemory(deps: FenceMemoryDeps): FenceMemory {
  const P = FENCE_MEMORY.prefix;
  let mode: "storage" | "memory" = "storage";
  let mounted = false;
  let timer: unknown = null;
  let attached = 0;
  let unlisten: (() => void) | null = null;
  let listening = 0;
  /** The other windows' clear listener, while listen() is held. */
  let unlistenRemote: (() => void) | null = null;
  /** Whether listen() was held before: a later first listen may follow a clear this window did not hear. */
  let listenedBefore = false;
  const cache = new Map<string, CacheEntry>();
  const dirty = new Set<string>();
  /** Session-only state: refused over the cap, or not allowed to persist. */
  const volatile = new Map<string, Map<string, { code: string; contract: string; value: Json }>>();
  const warned = new Set<string>();
  const listeners = new Map<string, Set<(value: unknown) => void>>();
  const entryOf = (key: string, code: string, componentId: string, contract: string) => JSON.stringify([key, code, componentId, contract]);
  let disposed = false;
  let clearCount = 0;
  /** This window's clear notices, so each marker value differs. */
  let notices = 0;
  const clearListeners = new Set<() => void>();

  const toMemory = () => {
    mode = "memory";
    dirty.clear();
  };

  /** The storage, or throws Refused (and switches to memory). */
  const store = (): Storage => {
    if (mode === "memory") throw new Refused();
    let storage: Storage | null = null;
    try {
      storage = deps.storage();
    } catch {
      storage = null;
    }
    if (storage === null) {
      toMemory();
      throw new Refused();
    }
    return storage;
  };

  /** Our key names, collected before anything is removed. */
  const ourKeys = (storage: Storage): string[] => {
    const names: string[] = [];
    const n = storage.length;
    for (let i = 0; i < n; i++) {
      const name = storage.key(i);
      if (name !== null && name.startsWith(P)) names.push(name);
    }
    return names;
  };

  /** Each of our keys' size in code units (key + value). */
  const census = (storage: Storage): Map<string, number> => {
    const sizes = new Map<string, number>();
    for (const name of ourKeys(storage)) {
      const value = storage.getItem(name);
      if (value !== null) sizes.set(name, name.length + value.length);
    }
    return sizes;
  };

  /** Drops state entries past their time. True when something was dropped. */
  const expire = (record: FenceRecord, now = deps.now()): boolean => {
    let dropped = false;
    for (const [id, entry] of Object.entries(record.state)) {
      if (now - entry.at > FENCE_MEMORY.stateTtlMs) {
        delete record.state[id];
        dropped = true;
      }
    }
    return dropped;
  };

  const markDirty = (key: string) => {
    if (disposed) return;
    dirty.add(key);
    if (timer === null) timer = deps.setTimer(flush, FENCE_MEMORY.flushMs);
  };

  const guarded = <T,>(fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch (error) {
      if (!(error instanceof Refused)) toMemory();
      return fallback;
    }
  };

  /** The first fence mount: one census (does storage answer?) and the sweep. */
  const firstMount = () => {
    if (mounted) return;
    mounted = true;
    const ok = guarded(() => {
      census(store());
      return true;
    }, false);
    if (ok) deps.idle(sweepStep(guarded(() => ourKeys(store()), [] as string[])));
  };

  const load = (key: string): CacheEntry => {
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const entry: CacheEntry = { record: null, storedAt: null };
    guarded(() => {
      const storage = store();
      const text = storage.getItem(P + key);
      if (text === null) return;
      const record = parseRecord(text);
      if (record === null) storage.removeItem(P + key);
      else Object.assign(entry, { record, storedAt: record.at });
    }, undefined);
    cache.set(key, entry);
    return entry;
  };

  const read = (key: string): FenceRecord | null => {
    firstMount();
    const entry = load(key);
    const record = entry.record;
    if (record === null) return null;
    const now = deps.now();
    if (expire(record, now)) markDirty(key);
    record.at = now;
    if (entry.storedAt !== null && now - entry.storedAt > FENCE_MEMORY.atStaleMs) markDirty(key);
    return record;
  };

  /** The record for `key` under `code`, created (and session state dropped) when absent or stale. */
  const recordFor = (key: string, code: string): FenceRecord => {
    const current = read(key);
    if (current !== null && current.code === code) return current;
    const record: FenceRecord = { v: 1, at: deps.now(), code, heights: [], state: {} };
    load(key).record = record;
    volatile.delete(key);
    return record;
  };

  // ---- Flush ------------------------------------------------------------------------
  /**
   * Whether our keys plus the pending writes fit in `units` and `count`.
   * Growth counts only records that grow, and a new record as one more key,
   * so every prefix of the writes fits when they all do.
   */
  function fits(sizes: Map<string, number>, pending: Map<string, string>, units: number, count: number) {
    let used = 0;
    for (const size of sizes.values()) used += size;
    let growth = 0;
    let added = 0;
    for (const [key, value] of pending) {
      const old = sizes.get(P + key) ?? 0;
      growth += Math.max(0, P.length + key.length + value.length - old);
      if (old === 0) added++;
    }
    return used + growth <= units && sizes.size + added <= count;
  }

  /** Card records least recent first, then sent records likewise: our stored keys (parsed) and the dirty records, by last use. */
  function evict(storage: Storage, sizes: Map<string, number>, pending: Map<string, string>, targetUnits: number, targetCount: number) {
    const now = deps.now();
    const lastUse = new Map<string, number>();
    for (const name of [...sizes.keys()]) {
      const key = name.slice(P.length);
      const text = storage.getItem(name);
      const record = text === null ? null : parseRecord(text);
      if (record === null) {
        storage.removeItem(name);
        sizes.delete(name);
        continue;
      }
      const cached = cache.get(key)?.record;
      lastUse.set(key, Math.max(record.at, cached?.at ?? 0));
      if (!pending.has(key) && expire(record, now)) {
        // Kept or not, its expired state goes; if it stays it is rewritten smaller.
        const cachedRecord = cache.get(key)?.record;
        if (cachedRecord) expire(cachedRecord, now);
        pending.set(key, JSON.stringify(cachedRecord ?? record));
      }
    }
    for (const key of pending.keys()) if (!lastUse.has(key)) lastUse.set(key, cache.get(key)?.record?.at ?? 0);
    // Card records go first, least recent first; a sent record (one per fence, small) only after every card record.
    const order = [...lastUse.entries()].sort((a, b) => Number(isSent(a[0])) - Number(isSent(b[0])) || a[1] - b[1]).map(([key]) => key);
    for (const key of order) {
      if (fits(sizes, pending, targetUnits, targetCount)) break;
      if (sizes.has(P + key)) {
        storage.removeItem(P + key);
        sizes.delete(P + key);
      }
      pending.delete(key);
      cache.delete(key);
      volatile.delete(key);
    }
  }

  function flush() {
    if (timer !== null) {
      deps.clearTimer(timer);
      timer = null;
    }
    if (dirty.size === 0) return;
    if (mode === "memory") {
      dirty.clear();
      return;
    }
    const keys = [...dirty];
    dirty.clear();
    guarded(() => {
      const storage = store();
      const sizes = census(storage);
      const now = deps.now();
      const pending = new Map<string, string>();
      for (const key of keys) {
        const record = cache.get(key)?.record;
        if (!record) continue; // evicted or cleared meanwhile: never written back
        expire(record, now);
        pending.set(key, JSON.stringify(record));
      }
      if (!fits(sizes, pending, FENCE_MEMORY.maxUnits, FENCE_MEMORY.maxRecords)) {
        evict(storage, sizes, pending, FENCE_MEMORY.maxUnits * FENCE_MEMORY.evictTarget, FENCE_MEMORY.maxRecords * FENCE_MEMORY.evictTarget);
      }
      const write = (retried: boolean) => {
        for (const [key, value] of [...pending]) {
          try {
            storage.setItem(P + key, value);
          } catch (error) {
            if (retried || error instanceof Refused) throw error;
            const fresh = census(storage);
            sizes.clear();
            for (const [name, size] of fresh) sizes.set(name, size);
            evict(storage, sizes, pending, FENCE_MEMORY.maxUnits * FENCE_MEMORY.quotaTarget, FENCE_MEMORY.maxRecords * FENCE_MEMORY.quotaTarget);
            write(true);
            return;
          }
          sizes.set(P + key, P.length + key.length + value.length);
          pending.delete(key);
          const entry = cache.get(key);
          if (entry?.record) entry.storedAt = entry.record.at;
        }
      };
      write(false);
    }, undefined);
  }

  /** setState's work for a JSON value, before listeners hear of it. */
  function keep(fenceKey: string, code: string, componentId: string, contract: string, json: Json, persist: boolean): "kept" | "memory" {
    const key = componentId.startsWith("@") ? sentKey(fenceKey) : fenceKey;
    const record = recordFor(key, code);
    const keepInSession = () => {
      let entries = volatile.get(key);
      if (entries === undefined) volatile.set(key, (entries = new Map()));
      entries.set(componentId, { code, contract, value: json });
      return "memory" as const;
    };
    if (!persist) {
      if (componentId in record.state) {
        delete record.state[componentId];
        markDirty(key);
      }
      return keepInSession();
    }
    const next = { ...record.state, [componentId]: { contract, value: json, at: deps.now() } };
    if (JSON.stringify(next).length > FENCE_MEMORY.stateMaxUnits) {
      if (!warned.has(key)) {
        warned.add(key);
        deps.warn(`A card's remembered state is over 4 KiB; the new value is kept for this session only (${key}).`);
      }
      return keepInSession();
    }
    record.state = next;
    record.at = deps.now();
    volatile.get(key)?.delete(componentId);
    markDirty(key);
    return "kept";
  }

  /** Page hide: every record used since it was stored is written with its last use, then the flush. */
  function flushOnHide() {
    for (const [key, entry] of cache) if (entry.record !== null && entry.record.at !== entry.storedAt) dirty.add(key);
    flush();
  }

  // ---- Sweep --------------------------------------------------------------------------
  function sweepStep(names: string[]) {
    const step = (deadline: { timeRemaining(): number }) => {
      if (mode === "memory") return;
      const ok = guarded(() => {
        const storage = store();
        do {
          const name = names.shift();
          if (name === undefined) break;
          const key = name.slice(P.length);
          const cached = cache.get(key);
          if (cached !== undefined) {
            if (cached.record && expire(cached.record)) markDirty(key);
            continue;
          }
          const text = storage.getItem(name);
          if (text === null) continue;
          const record = parseRecord(text);
          if (record === null) storage.removeItem(name);
          else if (expire(record)) storage.setItem(name, JSON.stringify(record));
        } while (names.length > 0 && deadline.timeRemaining() > 1);
        return true;
      }, false);
      if (ok && names.length > 0) deps.idle(step);
    };
    return step;
  }

  // ---- Clear --------------------------------------------------------------------------
  /**
   * Drops the card records' pending writes, cache, session state and size
   * warnings. Sent records stay, a pending write of one still queued. Storage
   * is the caller's.
   */
  function forget() {
    if (timer !== null) {
      deps.clearTimer(timer);
      timer = null;
    }
    for (const key of [...dirty]) if (!isSent(key)) dirty.delete(key);
    for (const key of [...cache.keys()]) if (!isSent(key)) cache.delete(key);
    for (const key of [...volatile.keys()]) if (!isSent(key)) volatile.delete(key);
    for (const key of [...warned]) if (!isSent(key)) warned.delete(key);
    if (dirty.size > 0 && !disposed) timer = deps.setTimer(flush, FENCE_MEMORY.flushMs);
  }

  function cleared() {
    clearCount++;
    for (const listener of [...clearListeners]) listener();
  }

  /**
   * The clear, over storage as it is now, never over what this window
   * believes is stored. It touches card records only: a sent record
   * (`sentKey`) is never read, written or removed, so no answer can be lost
   * to a clear whatever another window does meanwhile. Each card key is
   * listed and read fresh, removed, and read back; it is done when gone. A
   * key that cannot be read is left alone and makes the result unknown, as
   * does a refused list or read-back. `keys` is "all" or the keys to clear.
   * A key done is read fresh from storage from then on; one not done is
   * cached as empty, so this window reads back none of what it cleared.
   */
  function clearStored(storage: Storage, keys: "all" | readonly string[]): { had: Set<string>; left: number; unknown: boolean } {
    const had = new Set<string>();
    let left = 0;
    let unknown = false;
    let names: string[] = [];
    if (keys === "all") {
      try {
        names = ourKeys(storage)
          .map((name) => name.slice(P.length))
          .filter((key) => !isSent(key));
      } catch {
        unknown = true;
      }
    } else names = keys.filter((key) => !isSent(key));
    for (const key of names) {
      const name = P + key;
      let text: string | null;
      try {
        text = storage.getItem(name);
      } catch {
        unknown = true;
        cache.set(key, { record: null, storedAt: null });
        continue;
      }
      if (text === null) continue;
      had.add(key);
      try {
        storage.removeItem(name);
      } catch {
        // refused: the read-back says what is left
      }
      let after: string | null;
      try {
        after = storage.getItem(name);
      } catch {
        unknown = true;
        cache.set(key, { record: null, storedAt: null });
        continue;
      }
      if (after === null) cache.delete(key);
      else {
        left++;
        cache.set(key, { record: null, storedAt: null });
      }
    }
    return { had, left, unknown };
  }

  /** Storage for a clear: null when there is none (no window), undefined when it was refused. */
  const clearStorage = (): Storage | null | undefined => {
    try {
      return deps.storage();
    } catch {
      return undefined;
    }
  };

  /**
   * Another window cleared. Our flush may have landed between its clear and
   * this news, so the keys this window held are cleared again by the same
   * rule (a card used afresh in a third window meanwhile loses only that use).
   */
  function remoteClear() {
    if (disposed) return;
    const held = [...cache.keys()].filter((key) => !isSent(key));
    forget();
    const storage = clearStorage();
    if (storage !== null && storage !== undefined) clearStored(storage, held);
    cleared();
  }

  /**
   * A first listen after a stop: another window may have cleared while this
   * one did not listen, so each card record this cache took from storage or
   * wrote there (or found absent) is read again. One made this session and
   * never stored, and one with a write pending, stay: no clear can have
   * removed them. Sent answers, which a clear never touches, stay. In memory
   * mode the cache is all there is, so it stays.
   */
  function rereadCards() {
    if (mode !== "storage") return;
    for (const [key, entry] of [...cache]) if (!isSent(key) && !dirty.has(key) && (entry.record === null || entry.storedAt !== null)) cache.delete(key);
  }
  function stopRemote() {
    if (unlistenRemote !== null) {
      unlistenRemote();
      unlistenRemote = null;
    }
  }

  return {
    read,
    heightFor(key, code, width) {
      const record = read(key);
      if (record === null || record.code !== code) return null;
      const w = clamp(width, FENCE_MEMORY.width);
      return record.heights.find(([pw]) => pw === w)?.[1] ?? null;
    },
    settle(key, code, width, height) {
      const w = clamp(width, FENCE_MEMORY.width);
      const h = clamp(height, FENCE_MEMORY.height);
      const current = read(key);
      const newest = current !== null && current.code === code ? current.heights.at(-1) : undefined;
      if (newest !== undefined && newest[0] === w && newest[1] === h) return;
      const record = recordFor(key, code);
      record.heights = [...record.heights.filter(([pw]) => pw !== w), [w, h] as [number, number]].slice(-FENCE_MEMORY.maxWidths);
      record.at = deps.now();
      markDirty(key);
    },
    getState(key, code, componentId, contract) {
      const lookup = (where: string) => {
        const session = volatile.get(where)?.get(componentId);
        if (session !== undefined && session.code === code && session.contract === contract) return session.value;
        const record = read(where);
        if (record === null || record.code !== code) return undefined;
        const entry = record.state[componentId];
        if (entry === undefined || entry.contract !== contract) return undefined;
        entry.at = deps.now();
        return entry.value;
      };
      return lookup(componentId.startsWith("@") ? sentKey(key) : key);
    },
    setState(key, code, componentId, contract, value, persist) {
      const json = asJson(value);
      if (json === undefined) return "refused";
      const result = keep(key, code, componentId, contract, json, persist);
      for (const listener of [...(listeners.get(entryOf(key, code, componentId, contract)) ?? [])]) listener(json);
      return result;
    },
    watch(key, code, componentId, contract, listener) {
      const id = entryOf(key, code, componentId, contract);
      let set = listeners.get(id);
      if (set === undefined) listeners.set(id, (set = new Set()));
      const own = (value: unknown) => listener(value);
      set.add(own);
      return () => {
        set.delete(own);
        if (set.size === 0 && listeners.get(id) === set) listeners.delete(id);
      };
    },
    flush,
    clearAll() {
      const cards = new Set<string>();
      for (const [key, entry] of cache) if (entry.record !== null && !isSent(key) && (entry.record.heights.length > 0 || Object.keys(entry.record.state).length > 0)) cards.add(key);
      for (const [key, entries] of volatile) if (entries.size > 0 && !isSent(key)) cards.add(key);
      forget();
      // Straight to storage, whatever the mode: memory-only mode may have come from a passing refusal.
      const storage = clearStorage();
      let result: ClearResult;
      if (storage === null) {
        // No storage in this environment: nothing kept, and no window to tell through it.
        result = { outcome: "cleared", cards: cards.size };
      } else if (storage === undefined) {
        result = { outcome: "incomplete", cards: cards.size, remaining: null };
      } else {
        const done = clearStored(storage, "all");
        for (const key of done.had) cards.add(key);
        // The news for other windows, sent even when data remains: they still drop what they hold.
        // A value of its own each time, so a marker a failed removal left behind still changes.
        let told = false;
        try {
          storage.setItem(FENCE_MEMORY.clearKey, `${deps.now()}:${++notices}`);
          told = true;
          storage.removeItem(FENCE_MEMORY.clearKey);
        } catch {
          // a refused removal leaves the marker: outside the prefix, so no census counts it, and the next clear overwrites it
        }
        if (done.unknown) result = { outcome: "incomplete", cards: cards.size, remaining: null };
        else if (done.left > 0) result = { outcome: "incomplete", cards: cards.size, remaining: done.left };
        else if (!told) result = { outcome: "unannounced", cards: cards.size };
        else result = { outcome: "cleared", cards: cards.size };
      }
      cleared();
      return result;
    },
    clears: () => clearCount,
    onClear(listener) {
      const own = () => listener();
      clearListeners.add(own);
      return () => {
        clearListeners.delete(own);
      };
    },
    dispose() {
      disposed = true;
      if (timer !== null) {
        deps.clearTimer(timer);
        timer = null;
      }
      toMemory();
      if (unlisten !== null) {
        unlisten();
        unlisten = null;
      }
      stopRemote();
    },
    attach() {
      if (disposed) return () => {};
      attached++;
      if (attached === 1) unlisten = deps.onHide(flushOnHide);
      let done = false;
      return () => {
        if (done) return;
        done = true;
        attached--;
        if (attached === 0 && unlisten !== null) {
          unlisten();
          unlisten = null;
        }
      };
    },
    listen() {
      if (disposed) return () => {};
      listening++;
      if (listening === 1) {
        if (listenedBefore) rereadCards();
        listenedBefore = true;
        unlistenRemote = deps.onRemoteClear(remoteClear);
      }
      let done = false;
      return () => {
        if (done) return;
        done = true;
        listening--;
        if (listening === 0) stopRemote();
      };
    },
    get mode() {
      return mode;
    },
  };
}

function browserDeps(): FenceMemoryDeps {
  return {
    // No window: no storage. A getter that throws (storage blocked) throws on, so a clear can tell refused from absent.
    storage: () => (typeof window === "undefined" ? null : window.localStorage),
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    idle: (fn) => {
      if (typeof requestIdleCallback === "function") requestIdleCallback(fn);
      else setTimeout(() => fn({ timeRemaining: () => 8 }), FENCE_MEMORY.sweepFallbackMs);
    },
    onHide: (fn) => {
      if (typeof window === "undefined") return () => {};
      const onVisibility = () => {
        if (document.visibilityState === "hidden") fn();
      };
      window.addEventListener("pagehide", fn);
      document.addEventListener("visibilitychange", onVisibility);
      return () => {
        window.removeEventListener("pagehide", fn);
        document.removeEventListener("visibilitychange", onVisibility);
      };
    },
    onRemoteClear: (fn) => {
      if (typeof window === "undefined") return () => {};
      // Another window's clear sets the key (the removal after it is ignored); a key of null is storage.clear().
      const onStorage = (event: StorageEvent) => {
        let local: Storage | null = null;
        try {
          local = window.localStorage;
        } catch {
          return;
        }
        if (event.storageArea !== local) return;
        if (event.key === null || (event.key === FENCE_MEMORY.clearKey && event.newValue !== null)) fn();
      };
      window.addEventListener("storage", onStorage);
      return () => window.removeEventListener("storage", onStorage);
    },
    warn: (message) => console.warn(message),
  };
}

/** The window's fence memory. */
export const fenceMemory: FenceMemory = createFenceMemory(browserDeps());
