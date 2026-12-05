// Decides which RPC answer may replace the snapshot on screen. Shared by the
// overlay and the editor; no React and no SDK imports.
//
// Answers can arrive in any order: a read sent on mount may answer after one
// sent on a realtime signal, a reconnect, or a focus. The server publishes
// `background:changed` after every change, and each signal sends a new read,
// so the read sent last always reflects the latest change. An answer is
// therefore only shown if nothing sent after it has been shown already.
//
// A change (a write that answers with a snapshot) takes its place the same
// way: its reply is shown only if nothing sent after it has been shown. When
// a read sent while the change was in flight won, the change's reply is only
// an acknowledgement, so the editor reads once more after every change.
//
// The order is the order requests were sent, not the order the server
// committed them; a server revision will replace it.

export interface Ticket {
  /** Call when the answer arrives: true when it may be shown, and records it. */
  admit(): boolean;
  /** For a failure: true while nothing sent after this has been shown. */
  current(): boolean;
}

export interface SnapshotOrder {
  /** Takes a place for a request about to be sent. */
  send(): Ticket;
}

export function createSnapshotOrder(): SnapshotOrder {
  let sent = 0;
  // Answers to requests sent at or before this place are outdated.
  let shown = 0;
  return {
    send() {
      const place = ++sent;
      return {
        admit: () => {
          if (place <= shown) return false;
          shown = place;
          return true;
        },
        current: () => place > shown,
      };
    },
  };
}
