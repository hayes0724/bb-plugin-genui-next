// Decides which RPC answer may replace the snapshot on screen. Shared by the
// overlay and the editor; no React and no SDK imports.
//
// Answers can arrive in any order: a read sent on mount may answer after one
// sent on a realtime signal, a reconnect, or a focus. The server publishes
// `background:changed` after every change, and each signal sends a new read,
// so the read sent last always reflects the latest change. An answer is
// therefore only shown if nothing sent after it has been shown already.
//
// A change (a write that answers with a snapshot) is preferred over reads sent
// while it was in flight: the server may have answered those either side of
// it, and the change is what the person just did. Its own signal follows and
// sends a read that settles any doubt. Among themselves, changes keep the order
// they were sent in.

/** Call with the answer's arrival: true when it may be shown, and records it. */
export type Admit = () => boolean;

/** Call when a request fails: true when no newer answer has been shown yet. */
export type Current = () => boolean;

export interface SnapshotOrder {
  /** Takes a place for a read about to be sent. */
  read(): { admit: Admit; current: Current };
  /** Takes a place for a write about to be sent. */
  write(): { admit: Admit };
}

export function createSnapshotOrder(): SnapshotOrder {
  let sent = 0;
  // Reads sent at or before this place answer with something already outdated.
  let readFloor = 0;
  // Writes sent at or before this place were overtaken by a newer write's answer.
  let writeFloor = 0;
  return {
    read() {
      const place = ++sent;
      return {
        admit: () => {
          if (place <= readFloor) return false;
          readFloor = place;
          return true;
        },
        current: () => place > readFloor,
      };
    },
    write() {
      const place = ++sent;
      return {
        admit: () => {
          if (place <= writeFloor) return false;
          writeFloor = place;
          readFloor = sent;
          return true;
        },
      };
    },
  };
}
