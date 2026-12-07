// Every thread's answer sheet, and the only code that writes a pick into a
// draft or folds one at a submission. App side.
//
// - A pick goes through the oldest thread-scope composer of the fence's own
//   thread (composers.ts), rechecked at the click, by one functional
//   `replace` whose updater is `stage` over BB's latest snapshot. Nothing is
//   ever submitted or sent.
// - The overlay checks each listed draft on every change. A draft can be in
//   one of three states. If the block is there, it is present. If the draft
//   is cleared after a check that found the block, it is held: BB clears the
//   draft before it reports a submission. Anything else withdraws the pick.
// - Entering held moves the sheet into a held set, and the live sheet starts
//   empty, so a pick made while the server accepts the send stays apart
//   (R1). A notice folds the held set. Without one, it folds the live sheet,
//   if the last check found its block and the draft no longer holds it. The
//   fold is idempotent: a second handle's notice finds nothing.
// - Each handle on a thread with a sheet or a held set has exactly one
//   `onSubmitted` listener. It is disposed when that thread's sheet and held
//   set are both empty, when the handle leaves, or at detach.
// - If BB has not yet applied a replace when the readback runs, the pick is
//   pending (B4). The next check confirms it or reverts it with a note, and a
//   notice while it is pending drops it (M3).
import type { ComposerMention } from "@get-bb/plugin-sdk/app";
import type { ComposerFeed, ComposerHandle } from "./composers";
import { EMPTY_SHEET, findBlock, samePick, stage, type Draft, type Mention, type Sheet, type Slot, type StageResult } from "./sheet";
import type { SheetStorage } from "./storage";

export type PickOutcome = "added" | "switched" | "removed" | "failed" | "no-composer";
/** What the card's status line says last: the store's own outcomes, and the dispatcher's refusals. */
export type NoteKind = "added" | "removed" | "sent" | "failed" | "refused" | "no-composer";
export interface Note {
  kind: NoteKind;
  /** Grows with every note, so a repeated note still announces. */
  seq: number;
}

type Snapshot = ComposerHandle["draft"];

export interface AnswersStoreDeps {
  feed: ComposerFeed;
  storage: SheetStorage;
  /** Write the fence's sent entry. Called once per slot at a fold. */
  recordSent(slot: Slot): void;
}

export interface AnswersStore {
  /** Stage, switch or withdraw this fence's pick in its thread's draft. */
  pick(threadId: string, slot: Slot): PickOutcome;
  /** The overlay's check of one listed draft, on every change. */
  check(threadId: string, draft: Snapshot): void;
  /** The pick staged for this fence and code (live, else held), or null. */
  staged(threadId: string, fenceKey: string, code: string): Slot | null;
  /** The latest note for this fence under this code, or null. */
  note(fenceKey: string, code: string): Note | null;
  /** Set a note from outside the store: a refused click, or no composer. */
  say(fenceKey: string, code: string, kind: NoteKind): void;
  subscribe(listener: () => void): () => void;
  getVersion(): number;
  /** Start listening for submissions. The returned function disposes every listener. */
  attach(): () => void;
}

interface ThreadState {
  live: Sheet;
  /** The last check that was not held, or the pick's readback, found the live block. */
  present: boolean;
  /** A pick the readback did not show yet: the sheet to go back to, and the fence to note. */
  pending: { confirmed: Sheet; fenceKey: string; code: string } | null;
  /** The slots of a submission BB has not reported yet. */
  held: Sheet | null;
  /** The held thread's last handle left before the notice came (H1). */
  orphaned: boolean;
  lastDraft: Snapshot | null;
}

const isCleared = (d: Snapshot) => d.text === "" && d.mentions.length === 0 && d.attachments.length === 0;
/** BB's `isEmpty`: no text but whitespace, no mentions, no attachments. */
const isEmptyLikeBb = (text: string, d: Snapshot) => text.trim() === "" && d.mentions.length === 0 && d.attachments.length === 0;
const asDraft = (d: Snapshot): Draft => ({ text: d.text, mentions: d.mentions as readonly Mention[] });
const sameMentions = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((m, i) => m === b[i]);

/** The notes kept for the session, across every card: enough for the cards on screen, never unbounded. */
export const ANSWER_NOTES_MAX = 64;

export function createAnswersStore(deps: AnswersStoreDeps): AnswersStore {
  const threads = new Map<string, ThreadState>();
  const notes = new Map<string, Note>();
  const listeners = new Set<() => void>();
  const subscriptions = new Map<ComposerHandle, { threadId: string; dispose: () => void }>();
  let version = 0;
  let seq = 0;
  let attached = false;

  /** The thread's state, loading its stored sheet once. Null when it has nothing and `create` is false. */
  function stateOf(threadId: string, create: boolean): ThreadState | null {
    let t = threads.get(threadId);
    if (t !== undefined) return t;
    const stored = deps.storage.load(threadId);
    if (stored === null && !create) return null;
    t = { live: stored ?? EMPTY_SHEET, present: false, pending: null, held: null, orphaned: false, lastDraft: null };
    threads.set(threadId, t);
    return t;
  }

  const noteKey = (fenceKey: string, code: string) => `${fenceKey}\u0000${code}`;
  /** Sets a note as the newest; past the cap, the least recently set goes. */
  function setNote(fenceKey: string, code: string, kind: NoteKind) {
    const key = noteKey(fenceKey, code);
    notes.delete(key);
    notes.set(key, { kind, seq: ++seq });
    if (notes.size > ANSWER_NOTES_MAX) notes.delete(notes.keys().next().value!);
  }

  function setLive(threadId: string, t: ThreadState, sheet: Sheet) {
    t.live = sheet;
    deps.storage.save(threadId, sheet);
  }

  function commit() {
    version += 1;
    sync();
    for (const listener of [...listeners]) listener();
  }

  /** One listener per handle of a thread with a sheet or held set; none otherwise. */
  function sync() {
    const wanted = new Map<ComposerHandle, string>();
    if (attached) {
      for (const threadId of deps.feed.threads()) {
        const t = threads.get(threadId);
        if (t === undefined || (t.live.block === null && t.held === null)) continue;
        for (const h of deps.feed.threadComposers(threadId)) wanted.set(h, threadId);
      }
      for (const [threadId, t] of threads) {
        if (t.held !== null && deps.feed.threadComposers(threadId).length === 0 && !t.orphaned) {
          t.orphaned = true;
          t.lastDraft = null;
        }
      }
    }
    for (const [h, sub] of subscriptions) {
      if (wanted.get(h) === sub.threadId) continue;
      sub.dispose();
      subscriptions.delete(h);
    }
    for (const [h, threadId] of wanted) {
      if (subscriptions.has(h)) continue;
      subscriptions.set(h, { threadId, dispose: h.onSubmitted(() => submitted(threadId, h)) });
    }
  }

  function submitted(threadId: string, handle: ComposerHandle) {
    const t = threads.get(threadId);
    if (t === undefined) return;
    if (t.pending !== null) {
      // M3: no fold and no note; back to the last confirmed sheet.
      setLive(threadId, t, t.pending.confirmed);
      t.pending = null;
      commit();
      return;
    }
    let sent: readonly Slot[] = [];
    if (t.held !== null) {
      sent = t.held.slots;
      t.held = null;
      t.orphaned = false;
    } else if (t.live.block !== null && t.present && findBlock(asDraft(handle.draft), t.live.block) === null) {
      sent = t.live.slots;
      setLive(threadId, t, EMPTY_SHEET);
      t.present = false;
    }
    if (sent.length === 0) return;
    for (const s of sent) {
      try {
        deps.recordSent(s);
      } catch {
        // The fold stands; only the sent mark is lost.
      }
      setNote(s.fenceKey, s.code, "sent");
    }
    // What is left is judged against the draft as it is now (L1: a pick sent during the hold, before the first send was accepted, is withdrawn here, never folded).
    t.lastDraft = null;
    checkState(threadId, t, handle.draft);
    commit();
  }

  /** Brings the thread's state up to this draft. True when anything changed. */
  function checkState(threadId: string, t: ThreadState, snapshot: Snapshot): boolean {
    if (t.lastDraft === snapshot) return false;
    t.lastDraft = snapshot;
    const draft = asDraft(snapshot);
    let changed = false;

    if (t.pending !== null) {
      if (t.live.block !== null && findBlock(draft, t.live.block) !== null) {
        t.present = true;
      } else {
        setNote(t.pending.fenceKey, t.pending.code, "failed");
        setLive(threadId, t, t.pending.confirmed);
      }
      t.pending = null;
      changed = true;
    }

    if (t.held !== null) {
      if (!t.orphaned && t.held.block !== null && findBlock(draft, t.held.block) !== null) {
        // A failed send's restore: BB's draft wins over a pick made during the hold.
        for (const s of t.live.slots) setNote(s.fenceKey, s.code, "failed");
        setLive(threadId, t, t.held);
        t.held = null;
        t.present = true;
        return true;
      }
      // D1: the draft with our live block (and the separator before it) spliced out, judged by BB's isEmpty.
      const liveAt = t.live.block === null ? null : findBlock(draft, t.live.block);
      let rest = draft.text;
      if (liveAt !== null) {
        const sepFrom = liveAt.from - t.live.separator.length;
        const from = sepFrom >= 0 && draft.text.slice(sepFrom, liveAt.from) === t.live.separator ? sepFrom : liveAt.from;
        rest = draft.text.slice(0, from) + draft.text.slice(liveAt.to);
      }
      if (!t.orphaned && isEmptyLikeBb(rest, snapshot)) {
        t.present = liveAt !== null;
        return changed;
      }
      // Withdrawn, or orphaned (H1): the notice will not come.
      t.held = null;
      t.orphaned = false;
      changed = true;
    }

    if (t.live.block !== null) {
      if (findBlock(draft, t.live.block) !== null) {
        t.present = true;
      } else if (isCleared(snapshot) && t.present) {
        t.held = t.live;
        setLive(threadId, t, EMPTY_SHEET);
        changed = true;
      } else {
        setLive(threadId, t, EMPTY_SHEET);
        t.present = false;
        changed = true;
      }
    }
    return changed;
  }

  return {
    pick(threadId, slot) {
      const handle = deps.feed.threadComposers(threadId)[0];
      if (handle === undefined || handle.scope.kind !== "thread" || handle.scope.threadId !== threadId) return "no-composer";
      const t = stateOf(threadId, true)!;
      checkState(threadId, t, handle.draft);

      const prior = t.live.slots.find((s) => s.fenceKey === slot.fenceKey);
      const outcome: PickOutcome = prior === undefined ? "added" : samePick(prior, slot) ? "removed" : "switched";
      const before = handle.draft;
      let result: StageResult | null = null;
      let noop = false;
      try {
        handle.replace((current) => {
          const r = stage(asDraft(current), t.live, { kind: "pick", slot });
          result = r;
          noop = r.draft.text === current.text && sameMentions(r.draft.mentions, current.mentions);
          return noop ? current : { text: r.draft.text, mentions: r.draft.mentions as readonly ComposerMention[] };
        });
      } catch {
        result = null;
      }
      const done = result as StageResult | null;
      const after = handle.draft;
      if (done === null || (!noop && after !== before && after.text !== done.draft.text)) {
        setNote(slot.fenceKey, slot.code, "failed");
        commit();
        return "failed";
      }
      if (!noop && after === before) {
        // B4: not visible yet. Keep the first confirmed sheet across further pending picks.
        t.pending = { confirmed: t.pending?.confirmed ?? t.live, fenceKey: slot.fenceKey, code: slot.code };
      }
      setLive(threadId, t, done.sheet);
      t.present = done.sheet.block !== null;
      t.lastDraft = null;
      setNote(slot.fenceKey, slot.code, done.sheet.slots.some((s) => s.fenceKey === slot.fenceKey) ? "added" : "removed");
      commit();
      return done.sheet.slots.some((s) => s.fenceKey === slot.fenceKey) ? outcome : "removed";
    },

    check(threadId, draft) {
      const t = stateOf(threadId, false);
      if (t === null) return;
      if (checkState(threadId, t, draft)) commit();
    },

    staged(threadId, fenceKey, code) {
      const t = stateOf(threadId, false);
      if (t === null) return null;
      const match = (sheet: Sheet | null) => sheet?.slots.find((s) => s.fenceKey === fenceKey && s.code === code) ?? null;
      return match(t.live) ?? match(t.held);
    },

    note: (fenceKey, code) => notes.get(noteKey(fenceKey, code)) ?? null,

    say(fenceKey, code, kind) {
      setNote(fenceKey, code, kind);
      commit();
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getVersion: () => version,

    attach() {
      attached = true;
      const off = deps.feed.subscribe(sync);
      sync();
      return () => {
        off();
        attached = false;
        sync();
      };
    },
  };
}
