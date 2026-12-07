// The window's answers: one store over the overlay's composer feed and the
// thread sheets in localStorage, folding into each fence's sent entry. App
// side.
//
// A fence's sent entry is one fence-memory state entry, `@answer` (no
// statement or `$variable` starts with `@`), under the Button's action
// contract. It holds `{ sent: text }`, is written once at the fold for the
// slot's fence and code, and is read only for that code, so a regenerated
// program shows nothing sent.
import { fenceMemory, type FenceMemory } from "../fence/fence-memory";
import { composerFeed } from "./composers";
import type { Slot } from "./sheet";
import { sheetStorage } from "./storage";
import { createAnswersStore, type AnswersStore } from "./store";

export const SENT_STATE = { componentId: "@answer", contract: "interactive/button@1#answer" } as const;

export function writeSent(memory: FenceMemory, slot: Slot): void {
  memory.setState(slot.fenceKey, slot.code, SENT_STATE.componentId, SENT_STATE.contract, { sent: slot.text }, true);
}

/** The text sent from this fence under this code, or null. */
export function readSent(memory: FenceMemory, key: string, code: string): string | null {
  const value = memory.getState(key, code, SENT_STATE.componentId, SENT_STATE.contract) as { sent?: unknown } | undefined;
  return typeof value?.sent === "string" ? value.sent : null;
}

export const answersStore: AnswersStore = createAnswersStore({
  feed: composerFeed,
  storage: sheetStorage,
  recordSent: (slot) => writeSent(fenceMemory, slot),
});
