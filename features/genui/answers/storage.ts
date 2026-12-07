// Thread answer sheets in localStorage, so a staged pick survives a reload
// as BB's own draft does. App side.
//
// One key, `genui-next:answers`, holding `{ v: 1, threads: { [threadId]:
// { at, block, separator, slots } } }`. At most 64 threads, least recently
// used dropped first; a sheet past 8 slots or 500 characters a slot stays in
// memory only. Sheets change on picks and folds, never on keystrokes, so
// every change is written through at once. Memory is the source of truth in
// a session: storage is read once, and a refused write leaves the rest of
// the session in memory. Nothing here throws.
import type { Sheet, Slot } from "./sheet";

export const ANSWERS_STORAGE = {
  key: "genui-next:answers",
  maxThreads: 64,
  maxSlots: 8,
  maxText: 500,
} as const;

export interface SheetStorageDeps {
  storage(): Storage | null;
  now(): number;
}

export interface SheetStorage {
  /** The thread's sheet, or null when it has none. A read counts as a use. */
  load(threadId: string): Sheet | null;
  /** Keep the thread's sheet; an empty one removes the thread. */
  save(threadId: string, sheet: Sheet): void;
}

interface Entry {
  at: number;
  sheet: Sheet;
  /** Within the bounds, so it may be written. */
  storable: boolean;
}

const SEPARATORS = new Set(["", "\n", "\n\n"]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function parseSlot(value: unknown): Slot | null {
  if (!isRecord(value)) return null;
  const { fenceKey, code, source, text } = value;
  if (typeof fenceKey !== "string" || typeof code !== "string" || typeof source !== "string" || typeof text !== "string") return null;
  return { fenceKey, code, source, text };
}

/** A stored sheet, or null when anything about it is off. */
function parseSheet(value: unknown): { at: number; sheet: Sheet } | null {
  if (!isRecord(value)) return null;
  const { at, block, separator, slots } = value;
  if (typeof at !== "number" || !Number.isFinite(at) || typeof block !== "string" || typeof separator !== "string" || !SEPARATORS.has(separator)) return null;
  if (!Array.isArray(slots) || slots.length === 0) return null;
  const parsed = slots.map(parseSlot);
  if (parsed.some((s) => s === null)) return null;
  const good = parsed as Slot[];
  if (new Set(good.map((s) => s.fenceKey)).size !== good.length) return null;
  if (good.map((s) => s.text).join("\n") !== block) return null;
  if (!withinBounds(good)) return null;
  return { at, sheet: { slots: good, block, separator } };
}

const withinBounds = (slots: readonly Slot[]) => slots.length <= ANSWERS_STORAGE.maxSlots && slots.every((s) => s.text.length <= ANSWERS_STORAGE.maxText);

export function createSheetStorage(deps: SheetStorageDeps): SheetStorage {
  let entries: Map<string, Entry> | null = null;
  let refused = false;

  const storage = (): Storage | null => {
    if (refused) return null;
    try {
      return deps.storage();
    } catch {
      refused = true;
      return null;
    }
  };

  const loaded = (): Map<string, Entry> => {
    if (entries !== null) return entries;
    entries = new Map();
    try {
      const raw = storage()?.getItem(ANSWERS_STORAGE.key) ?? null;
      const parsed: unknown = raw === null ? null : JSON.parse(raw);
      if (isRecord(parsed) && parsed.v === 1 && isRecord(parsed.threads)) {
        for (const [threadId, value] of Object.entries(parsed.threads)) {
          const found = parseSheet(value);
          if (found !== null) entries.set(threadId, { at: found.at, sheet: found.sheet, storable: true });
        }
      }
    } catch {
      // Unreadable: start empty. The next write replaces it.
    }
    return entries;
  };

  const write = () => {
    const target = storage();
    if (target === null) return;
    const all = loaded();
    const kept = [...all].filter(([, e]) => e.storable).sort((a, b) => b[1].at - a[1].at);
    const threads: Record<string, unknown> = {};
    for (const [threadId, { at, sheet }] of kept.slice(0, ANSWERS_STORAGE.maxThreads)) {
      threads[threadId] = { at, block: sheet.block, separator: sheet.separator, slots: sheet.slots };
    }
    try {
      target.setItem(ANSWERS_STORAGE.key, JSON.stringify({ v: 1, threads }));
    } catch {
      refused = true;
    }
  };

  return {
    load(threadId) {
      const entry = loaded().get(threadId);
      if (entry === undefined) return null;
      entry.at = deps.now();
      return entry.sheet;
    },
    save(threadId, sheet) {
      const all = loaded();
      if (sheet.slots.length === 0 || sheet.block === null) all.delete(threadId);
      else all.set(threadId, { at: deps.now(), sheet, storable: withinBounds(sheet.slots) });
      // Only stored threads count against the bound; memory keeps the rest for the session.
      const stored = [...all].filter(([, e]) => e.storable).sort((a, b) => b[1].at - a[1].at);
      for (const [threadId] of stored.slice(ANSWERS_STORAGE.maxThreads)) all.delete(threadId);
      write();
    },
  };
}

function browserStorage(): Storage | null {
  return typeof window === "undefined" ? null : window.localStorage;
}

/** The window's sheet storage. */
export const sheetStorage: SheetStorage = createSheetStorage({ storage: browserStorage, now: () => Date.now() });
