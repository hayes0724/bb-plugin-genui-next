// The window's answers: one store over the overlay's composer feed and the
// thread sheets in localStorage, folding into each fence's sent entry. App
// side.
//
// A fence's sent entry is one fence-memory state entry, `@answer` (no
// statement or `$variable` starts with `@`), under the Button's action
// contract. It holds `{ sent: text, source }`, the answer and the Button it
// came from. It is written once at the fold for the slot's fence and code,
// and is read only for that code, so a regenerated program shows nothing
// sent.
import { fenceMemory, type FenceMemory } from "../fence/fence-memory";
import { composerFeed } from "./composers";
import type { Slot } from "./sheet";
import { sheetStorage } from "./storage";
import { createAnswersStore, type AnswersStore } from "./store";

export const SENT_STATE = { componentId: "@answer", contract: "interactive/button@1#answer" } as const;

export function writeSent(memory: FenceMemory, slot: Slot): void {
  memory.setState(slot.fenceKey, slot.code, SENT_STATE.componentId, SENT_STATE.contract, { sent: slot.text, source: slot.source }, true);
}

/** What this fence submitted under this code, and from which Button (null if the entry does not say), or null. */
export function readSent(memory: FenceMemory, key: string, code: string): { text: string; source: string | null } | null {
  const value = memory.getState(key, code, SENT_STATE.componentId, SENT_STATE.contract) as { sent?: unknown; source?: unknown } | undefined;
  if (typeof value?.sent !== "string") return null;
  return { text: value.sent, source: typeof value.source === "string" ? value.source : null };
}

export const answersStore: AnswersStore = createAnswersStore({
  feed: composerFeed,
  storage: sheetStorage,
  recordSent: (slot) => writeSent(fenceMemory, slot),
});
