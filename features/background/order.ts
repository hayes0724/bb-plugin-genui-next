// Decides which RPC answer may replace the snapshot on screen, and which
// change signals need a re-read. Shared by the overlay and the editor; no
// React and no SDK imports.
//
// Every answer carries the `seq` and `epoch` it was read at, in the same
// server transaction as its data. Within one epoch `seq` is the commit order
// of everything a client renders, so an answer is shown only if its `seq` is
// higher than the one shown: an older answer can never replace a newer one,
// whatever order the requests were sent or answered in.
//
// The epoch changes on every server start, so `seq` from different epochs is
// not comparable (a restored database can have a lower one). Across epochs
// send order decides: an answer is shown only for a request sent after the
// shown answer was accepted. Such a request reflects at least that state, and
// clients re-read when they reconnect, so nothing freezes after a restart and
// an old straggler is still dropped.
//
// A failure shows its error only while nothing sent after it has been shown
// (or confirmed: answered with the commit already shown).
import { changeSignalSchema, type ChangeSignal } from "../appearance/model";

export type Stamp = ChangeSignal;

export interface Ticket {
  /** Call with the answer's stamp: true when it may be shown, and records it. */
  admit(answer: Stamp): boolean;
  /** For a failure: true while nothing sent after this has been shown. */
  current(): boolean;
}

export interface SnapshotOrder {
  /** Takes a place for a request about to be sent. */
  send(): Ticket;
  /**
   * For a change signal: false when its commit is already shown (same epoch,
   * `seq` at or below the shown one), so no re-read is needed. A payload
   * that is not a stamp counts as new.
   */
  isNew(signal: unknown): boolean;
}

export function createSnapshotOrder(): SnapshotOrder {
  let sent = 0;
  let shown: Stamp | null = null;
  // How many requests had been sent when `shown` was accepted.
  let sentBeforeShown = 0;
  // The latest send place among shown answers, for failures.
  let latestShownPlace = 0;
  return {
    send() {
      const place = ++sent;
      return {
        admit(answer) {
          const accept =
            shown === null ||
            (answer.epoch === shown.epoch ? answer.seq > shown.seq : place > sentBeforeShown);
          if (!accept) {
            // The same commit as shown: nothing new to show, but what is
            // shown is confirmed as of this request, which supersedes the
            // failure of anything sent before it.
            if (shown !== null && answer.epoch === shown.epoch && answer.seq === shown.seq) {
              latestShownPlace = Math.max(latestShownPlace, place);
            }
            return false;
          }
          shown = { seq: answer.seq, epoch: answer.epoch };
          sentBeforeShown = sent;
          latestShownPlace = Math.max(latestShownPlace, place);
          return true;
        },
        current: () => place > latestShownPlace,
      };
    },
    isNew(signal) {
      const parsed = changeSignalSchema.safeParse(signal);
      if (!parsed.success || shown === null) return true;
      return parsed.data.epoch !== shown.epoch || parsed.data.seq > shown.seq;
    },
  };
}
