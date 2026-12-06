import { describe, expect, it } from "vitest";
import { createSnapshotOrder, type Ticket } from "./order";

// A table of request sends and answer arrivals. Each row sends requests by
// name, then lets their answers arrive in the order written, with the
// `(seq, epoch)` the server read them at; `expect` is the outcome of each
// arrival: shown, dropped, or (for a failure) whether its error is shown.
type Event =
  | { send: string }
  | { answer: string; seq: number; epoch?: string; expect: "shown" | "dropped" }
  | { fail: string; expect: "error shown" | "error hidden" }
  | { signal: { seq: number; epoch?: string }; expect: "re-read" | "skip" };

const rows: Array<{ name: string; events: Event[] }> = [
  {
    name: "7: a read answered at seq 5 after a change reply at seq 6 is dropped",
    events: [
      { send: "read" },
      { send: "change" },
      { answer: "change", seq: 6, expect: "shown" },
      { answer: "read", seq: 5, expect: "dropped" },
    ],
  },
  {
    name: "8: a download sent first that commits last is shown after a later settings change",
    events: [
      { send: "download" },
      { send: "settings" },
      { answer: "settings", seq: 8, expect: "shown" },
      { answer: "download", seq: 9, expect: "shown" },
    ],
  },
  {
    name: "9: a signal and a reply for the same seq, either order: the second is not new",
    events: [
      { send: "change" },
      { answer: "change", seq: 6, expect: "shown" },
      { signal: { seq: 6 }, expect: "skip" },
      { signal: { seq: 7 }, expect: "re-read" },
      { send: "read" },
      { answer: "read", seq: 7, expect: "shown" },
      { send: "late" },
      { answer: "late", seq: 7, expect: "dropped" },
    ],
  },
  {
    name: "a read sent after a change and answered before it still lets a newer change reply in",
    events: [
      { send: "change" },
      { send: "read" },
      { answer: "read", seq: 3, expect: "shown" },
      { answer: "change", seq: 4, expect: "shown" },
    ],
  },
  {
    name: "20: after a reinstall, a new epoch is shown only for a request sent after the shown answer",
    events: [
      { send: "straggler" },
      { send: "first" },
      { answer: "first", seq: 40, epoch: "X", expect: "shown" },
      { send: "reconnect" },
      { answer: "straggler", seq: 2, epoch: "Y", expect: "dropped" },
      { answer: "reconnect", seq: 3, epoch: "Y", expect: "shown" },
    ],
  },
  {
    name: "20a: a rollback to a lower seq under a new epoch does not freeze the client",
    events: [
      { send: "a" },
      { answer: "a", seq: 110, epoch: "X", expect: "shown" },
      { signal: { seq: 100, epoch: "Y" }, expect: "re-read" },
      { send: "reconnect" },
      { answer: "reconnect", seq: 100, epoch: "Y", expect: "shown" },
      { send: "change" },
      { answer: "change", seq: 101, epoch: "Y", expect: "shown" },
      { signal: { seq: 101, epoch: "Y" }, expect: "skip" },
    ],
  },
  {
    name: "a failure shows its error only while nothing sent after it has been shown",
    events: [
      { send: "first" },
      { send: "second" },
      { send: "third" },
      { answer: "second", seq: 2, expect: "shown" },
      { fail: "first", expect: "error hidden" },
      { fail: "third", expect: "error shown" },
    ],
  },
  {
    name: "a reply to a request sent earlier does not hide the error of one sent after it",
    events: [
      { send: "change" },
      { send: "read" },
      { answer: "change", seq: 5, expect: "shown" },
      { fail: "read", expect: "error shown" },
    ],
  },
  {
    name: "an answer equal to the one shown is not shown again, but supersedes an earlier failure",
    events: [
      { send: "mount" },
      { answer: "mount", seq: 4, expect: "shown" },
      { send: "first" },
      { send: "second" },
      { answer: "second", seq: 4, expect: "dropped" },
      { fail: "first", expect: "error hidden" },
    ],
  },
  {
    name: "before anything is shown every answer and every signal counts",
    events: [
      { signal: { seq: 1 }, expect: "re-read" },
      { send: "read" },
      { answer: "read", seq: 1, expect: "shown" },
    ],
  },
];

describe("createSnapshotOrder", () => {
  for (const row of rows) {
    it(row.name, () => {
      const order = createSnapshotOrder();
      const tickets = new Map<string, Ticket>();
      row.events.forEach((event, index) => {
        const at = `event ${index}`;
        if ("send" in event) tickets.set(event.send, order.send());
        else if ("answer" in event) {
          const admitted = tickets.get(event.answer)!.admit({ seq: event.seq, epoch: event.epoch ?? "E" });
          expect(admitted ? "shown" : "dropped", at).toBe(event.expect);
        } else if ("fail" in event) {
          expect(tickets.get(event.fail)!.current() ? "error shown" : "error hidden", at).toBe(event.expect);
        } else {
          const stamp = { seq: event.signal.seq, epoch: event.signal.epoch ?? "E" };
          expect(order.isNew(stamp) ? "re-read" : "skip", at).toBe(event.expect);
        }
      });
    });
  }

  it("treats a signal without a readable stamp as new", () => {
    const order = createSnapshotOrder();
    order.send().admit({ seq: 4, epoch: "E" });
    expect(order.isNew(null)).toBe(true);
    expect(order.isNew({ seq: "4" })).toBe(true);
  });
});
