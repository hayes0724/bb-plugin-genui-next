// The answers store against fake composers: where a pick lands, what a
// person's edits do to it, and when a submission folds it.
import { describe, expect, it, vi } from "vitest";
import { createComposerFeed, type ComposerHandle } from "./composers";
import type { Slot } from "./sheet";
import { createSheetStorage, type SheetStorage } from "./storage";
import { ANSWER_NOTES_MAX, createAnswersStore, type AnswersStore } from "./store";

type Scope = ComposerHandle["scope"];
type Snapshot = ComposerHandle["draft"];
const threadScope = (threadId: string): Scope => ({ kind: "thread", threadId, projectId: "p", environmentId: null });

/** One draft, as BB keeps it per composer key: shared by every handle on it. */
class DraftBox {
  draft: Snapshot;
  /** Runs inside replace before the updater sees the snapshot: a keystroke BB applied first. */
  beforeUpdater: (() => void) | null = null;
  /** The commit is not visible to a read right after replace (B4). */
  staleReadback = false;
  hidden: Snapshot | null = null;
  constructor(text = "", mentions: Snapshot["mentions"] = []) {
    this.draft = { text, mentions, attachments: [] };
  }
  type(text: string, mentions: Snapshot["mentions"] = this.draft.mentions) {
    this.draft = { text, mentions, attachments: this.draft.attachments };
  }
  clear() {
    this.draft = { text: "", mentions: [], attachments: [] };
  }
  /** The stale commit becomes visible with the next draft change. */
  reveal() {
    if (this.hidden !== null) this.draft = this.hidden;
    this.hidden = null;
  }
}

class FakeComposer implements ComposerHandle {
  listeners = new Set<() => void>();
  replaceCalls = 0;
  submit = vi.fn();
  throwOnReplace = false;
  constructor(
    public box: DraftBox,
    public scope: Scope,
    public key = `bb.promptbox.contents-p-${(scope as { threadId?: string }).threadId ?? "new"}-1`,
  ) {}
  get draft() {
    return this.box.draft;
  }
  replace: ComposerHandle["replace"] = (next) => {
    this.replaceCalls += 1;
    if (this.throwOnReplace) return; // BB leaves the draft unchanged
    this.box.beforeUpdater?.();
    this.box.beforeUpdater = null;
    const current = this.box.draft;
    const out = typeof next === "function" ? next(current) : next;
    if (out === current) return;
    const committed = { text: out.text, mentions: out.mentions, attachments: out.attachments ?? current.attachments };
    if (this.box.staleReadback) this.box.hidden = committed;
    else this.box.draft = committed;
  };
  onSubmitted: ComposerHandle["onSubmitted"] = (listener) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  notify() {
    for (const l of [...this.listeners]) l();
  }
}

/** A pick from the fence's button `source`; by default each answer text is its own button. */
const slot = (fenceKey: string, text: string, code = "c1", source = `b:${text}`): Slot => ({ fenceKey, code, source, text });

function memoryStorage(): SheetStorage {
  const data = new Map<string, string>();
  const backing = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  } as unknown as Storage;
  return Object.assign(createSheetStorage({ storage: () => backing, now: () => 1 }), { backing });
}

function setup(options: { storage?: SheetStorage } = {}) {
  const feed = createComposerFeed();
  const sent: Slot[] = [];
  const storage = options.storage ?? memoryStorage();
  const store = createAnswersStore({ feed, storage, recordSent: (s) => void sent.push(s) });
  const detach = store.attach();
  /** What the overlay does on every render: publish, then check each thread's draft. */
  const render = (...handles: FakeComposer[]) => {
    feed.publish(handles);
    for (const h of handles) if (h.scope.kind === "thread") store.check(h.scope.threadId, h.draft);
  };
  return { feed, store, sent, storage, detach, render };
}

const staged = (store: AnswersStore, fenceKey: string, code = "c1", thread = "t1") => store.staged(thread, fenceKey, code)?.text ?? null;

describe("a pick lands in the matching thread's draft only", () => {
  it("stages into the thread composer, after the person's text and mentions", () => {
    const { store, render } = setup();
    const box = new DraftBox("@proj hi", [{ from: 0, to: 5, label: "@proj", kind: "project", projectId: "p" }]);
    const mine = new FakeComposer(box, threadScope("t1"));
    const otherBox = new DraftBox("other");
    const other = new FakeComposer(otherBox, threadScope("t2"));
    const queuedBox = new DraftBox("queued");
    const queued = new FakeComposer(queuedBox, { kind: "queued-message", threadId: "t1", queuedMessageId: "q", projectId: "p", environmentId: null });
    const newBox = new DraftBox("new");
    const fresh = new FakeComposer(newBox, { kind: "new-thread", projectId: "p" } as Scope);
    render(fresh, queued, other, mine);
    expect(store.pick("t1", slot("f1", "Yes"))).toBe("added");
    expect(box.draft.text).toBe("@proj hi\n\nYes");
    expect(box.draft.mentions).toEqual([{ from: 0, to: 5, label: "@proj", kind: "project", projectId: "p" }]);
    expect([otherBox, queuedBox, newBox].map((b) => b.draft.text)).toEqual(["other", "queued", "new"]);
    expect(staged(store, "f1")).toBe("Yes");
  });

  it("writes through the oldest of two composers on one draft", () => {
    const { store, render } = setup();
    const box = new DraftBox();
    const page = new FakeComposer(box, threadScope("t1"));
    const chat = new FakeComposer(box, threadScope("t1"));
    render(page, chat);
    store.pick("t1", slot("f1", "Yes"));
    expect(page.replaceCalls).toBe(1);
    expect(chat.replaceCalls).toBe(0);
  });

  it("offers no staging when the thread has no composer on screen", () => {
    const { store, render } = setup();
    const other = new FakeComposer(new DraftBox(), threadScope("t2"));
    render(other);
    expect(store.pick("t1", slot("f1", "Yes"))).toBe("no-composer");
    expect(other.replaceCalls).toBe(0);
    expect(staged(store, "f1")).toBeNull();
  });

  it("rechecks the handle's scope at the click", () => {
    const { store, render } = setup();
    const h = new FakeComposer(new DraftBox(), threadScope("t1"));
    render(h);
    h.scope = threadScope("t2"); // moved on, not yet republished
    expect(store.pick("t1", slot("f1", "Yes"))).toBe("no-composer");
    expect(h.replaceCalls).toBe(0);
  });

  it("keeps a keystroke BB applied before the updater ran, and the pick (simultaneous edits)", () => {
    const { store, render } = setup();
    const box = new DraftBox("Hel");
    render(new FakeComposer(box, threadScope("t1")));
    box.beforeUpdater = () => box.type("Hello");
    expect(store.pick("t1", slot("f1", "Yes"))).toBe("added");
    expect(box.draft.text).toBe("Hello\n\nYes");
    expect(staged(store, "f1")).toBe("Yes");
  });

  it("reports switch and withdraw, with a note for the card", () => {
    const { store, render } = setup();
    const box = new DraftBox("Hi");
    render(new FakeComposer(box, threadScope("t1")));
    expect(store.pick("t1", slot("f1", "Yes"))).toBe("added");
    expect(store.note("f1", "c1")?.kind).toBe("added");
    expect(store.pick("t1", slot("f1", "No"))).toBe("switched");
    expect(store.note("f1", "c1")?.kind).toBe("added");
    expect(box.draft.text).toBe("Hi\n\nNo");
    expect(store.pick("t1", slot("f1", "No"))).toBe("removed");
    expect(store.note("f1", "c1")?.kind).toBe("removed");
    expect(box.draft.text).toBe("Hi");
    expect(staged(store, "f1")).toBeNull();
  });

  it("refuses with a note when the composer leaves the draft unchanged", () => {
    const { store, render } = setup();
    const h = new FakeComposer(new DraftBox("Hi"), threadScope("t1"));
    h.throwOnReplace = true;
    render(h);
    expect(store.pick("t1", slot("f1", "Yes"))).toBe("failed");
    expect(store.note("f1", "c1")?.kind).toBe("failed");
    expect(staged(store, "f1")).toBeNull();
  });
});

describe("the person's edits", () => {
  it("a keystroke after the block keeps it staged", () => {
    const { store, render } = setup();
    const box = new DraftBox("Hi");
    const h = new FakeComposer(box, threadScope("t1"));
    render(h);
    store.pick("t1", slot("f1", "Yes"));
    box.type(`${box.draft.text}\nthanks`);
    render(h);
    expect(staged(store, "f1")).toBe("Yes");
  });

  it("deleting the block withdraws the pick", () => {
    const { store, render } = setup();
    const box = new DraftBox("Hi");
    const h = new FakeComposer(box, threadScope("t1"));
    render(h);
    store.pick("t1", slot("f1", "Yes"));
    box.type("Hi");
    render(h);
    expect(staged(store, "f1")).toBeNull();
  });

  it("clearing the draft by hand, then typing, withdraws", () => {
    const { store, render, sent } = setup();
    const box = new DraftBox("Hi");
    const h = new FakeComposer(box, threadScope("t1"));
    render(h);
    store.pick("t1", slot("f1", "Yes"));
    box.clear();
    render(h);
    expect(staged(store, "f1")).toBe("Yes"); // held: it may be a submission
    box.type("x");
    render(h);
    expect(staged(store, "f1")).toBeNull();
    expect(h.listeners.size).toBe(0);
    expect(sent).toEqual([]);
  });
});

describe("submission", () => {
  function staged1() {
    const env = setup();
    const box = new DraftBox("Hi");
    const h = new FakeComposer(box, threadScope("t1"));
    env.render(h);
    env.store.pick("t1", slot("f1", "Yes"));
    env.render(h);
    return { ...env, box, h };
  }

  it("folds a queued send notified after the clear's re-render", () => {
    const { store, render, sent, box, h } = staged1();
    expect(h.listeners.size).toBe(1);
    box.clear();
    render(h);
    h.notify();
    expect(sent).toEqual([slot("f1", "Yes")]);
    expect(staged(store, "f1")).toBeNull();
    expect(store.note("f1", "c1")?.kind).toBe("sent");
    expect(h.listeners.size).toBe(0);
  });

  it("folds a send notified before the clear's re-render", () => {
    const { store, render, sent, box, h } = staged1();
    box.clear();
    h.notify();
    render(h);
    expect(sent).toEqual([slot("f1", "Yes")]);
    expect(staged(store, "f1")).toBeNull();
  });

  it("does not fold a failed send: BB restores the draft and the pick stands", () => {
    const { store, render, sent, box, h } = staged1();
    const before = box.draft;
    box.clear();
    render(h);
    box.draft = before;
    render(h);
    expect(sent).toEqual([]);
    expect(staged(store, "f1")).toBe("Yes");
    expect(h.listeners.size).toBe(1);
    // And it still folds when the retry goes through.
    box.clear();
    render(h);
    h.notify();
    expect(sent).toEqual([slot("f1", "Yes")]);
  });

  it("does not fold when the person removed the block before sending", () => {
    const { store, render, sent, box, h } = staged1();
    box.type("Hi, never mind");
    render(h);
    box.clear();
    render(h);
    h.notify();
    expect(sent).toEqual([]);
    expect(staged(store, "f1")).toBeNull();
  });

  it("does not fold a pick that is still in the draft", () => {
    const { sent, h } = staged1();
    h.notify();
    expect(sent).toEqual([]);
  });

  it("folds once when both composers on the draft are notified (B1)", () => {
    const { store, render, sent } = setup();
    const box = new DraftBox("Hi");
    const page = new FakeComposer(box, threadScope("t1"));
    const chat = new FakeComposer(box, threadScope("t1"));
    render(page, chat);
    store.pick("t1", slot("f1", "Yes"));
    store.pick("t1", slot("f2", "Blue"));
    render(page, chat);
    expect([page.listeners.size, chat.listeners.size]).toEqual([1, 1]);
    box.clear();
    render(page, chat);
    page.notify();
    chat.notify();
    expect(sent).toEqual([slot("f1", "Yes"), slot("f2", "Blue")]);
    expect([page.listeners.size, chat.listeners.size]).toEqual([0, 0]);
  });

  it("folds from the thread page after the ThreadChat closed (B1)", () => {
    const { store, render, sent } = setup();
    const box = new DraftBox("Hi");
    const page = new FakeComposer(box, threadScope("t1"));
    const chat = new FakeComposer(box, threadScope("t1"));
    render(page, chat);
    store.pick("t1", slot("f1", "Yes"));
    render(page);
    expect(chat.listeners.size).toBe(0);
    box.clear();
    render(page);
    page.notify();
    expect(sent).toEqual([slot("f1", "Yes")]);
  });

  it("never calls submit", () => {
    const { h, box, render } = staged1();
    box.clear();
    render(h);
    h.notify();
    expect(h.submit).not.toHaveBeenCalled();
  });
});

describe("a pick while a send is held (R1)", () => {
  function held() {
    const env = setup();
    const box = new DraftBox("Hi");
    const h = new FakeComposer(box, threadScope("t1"));
    env.render(h);
    env.store.pick("t1", slot("f1", "Yes"));
    env.render(h);
    box.clear();
    env.render(h);
    return { ...env, box, h };
  }

  it("marks only the held slots sent, and the new pick stays staged", () => {
    const { store, render, sent, box, h } = held();
    expect(store.pick("t1", slot("f2", "Blue"))).toBe("added");
    render(h);
    expect(box.draft.text).toBe("Blue");
    h.notify();
    expect(sent).toEqual([slot("f1", "Yes")]);
    expect(staged(store, "f2")).toBe("Blue");
    expect(staged(store, "f1")).toBeNull();
    expect(h.listeners.size).toBe(1); // the live sheet still needs its own send
  });

  it("a new pick in the sent fence stays staged, and the sent one folds", () => {
    const { store, render, sent, h } = held();
    store.pick("t1", slot("f1", "No"));
    render(h);
    expect(staged(store, "f1")).toBe("No");
    h.notify();
    expect(sent).toEqual([slot("f1", "Yes")]);
    expect(staged(store, "f1")).toBe("No");
  });

  it("a failed send's restore wins over the pick made during the hold", () => {
    const { store, render, sent, box, h } = held();
    store.pick("t1", slot("f2", "Blue"));
    render(h);
    box.type("Hi\n\nYes");
    render(h);
    expect(staged(store, "f1")).toBe("Yes");
    expect(staged(store, "f2")).toBeNull();
    expect(store.note("f2", "c1")?.kind).toBe("failed");
    expect(sent).toEqual([]);
  });

  it("both handles notified during a hold fold the held set once", () => {
    const { store, render, sent } = setup();
    const box = new DraftBox("Hi");
    const page = new FakeComposer(box, threadScope("t1"));
    const chat = new FakeComposer(box, threadScope("t1"));
    render(page, chat);
    store.pick("t1", slot("f1", "Yes"));
    render(page, chat);
    box.clear();
    render(page, chat);
    store.pick("t1", slot("f2", "Blue"));
    render(page, chat);
    page.notify();
    chat.notify();
    expect(sent).toEqual([slot("f1", "Yes")]);
    expect(staged(store, "f2")).toBe("Blue");
  });

  // Known limit L1: a second send while the first is still held. The store
  // tracks one held set, so the second send's pick is never marked sent: it
  // shows staged until the first send's fold, then nothing. It is never marked sent
  // early, by either notice, however many handles report them (I4 holds).
  it.each([
    ["one composer", 1],
    ["two composers on the draft", 2],
  ])("L1: a pick sent during the hold, before the first send is accepted, is lost, never sent early (%s)", (_, count) => {
    const { store, render, sent } = setup();
    const box = new DraftBox("Hi");
    const handles = Array.from({ length: count }, () => new FakeComposer(box, threadScope("t1")));
    render(...handles);
    store.pick("t1", slot("f1", "Yes"));
    render(...handles);
    box.clear(); // send 1, waiting for the server
    render(...handles);
    store.pick("t1", slot("f2", "Blue"));
    render(...handles);
    box.clear(); // send 2, before send 1 is accepted
    render(...handles);
    expect(staged(store, "f2")).toBe("Blue");
    for (const h of handles) h.notify(); // send 1 accepted
    expect(sent).toEqual([slot("f1", "Yes")]);
    expect(staged(store, "f2")).toBeNull(); // withdrawn at the fold, not sent
    for (const h of handles) h.notify(); // send 2 accepted
    expect(sent).toEqual([slot("f1", "Yes")]);
    expect(store.note("f2", "c1")?.kind).toBe("added");
    expect(handles.map((h) => h.listeners.size)).toEqual(handles.map(() => 0));
  });

  it("keeps the hold when only whitespace is left beside the new pick (BB's isEmpty)", () => {
    const { store, render, sent, box, h } = held();
    store.pick("t1", slot("f2", "Blue"));
    box.type(`\n${box.draft.text}\n  `);
    render(h);
    h.notify();
    expect(sent).toEqual([slot("f1", "Yes")]);
    expect(staged(store, "f2")).toBe("Blue");
  });

  it("typing during the hold withdraws the held set", () => {
    const { store, render, sent, box, h } = held();
    box.type("never mind");
    render(h);
    h.notify();
    expect(sent).toEqual([]);
    expect(staged(store, "f1")).toBeNull();
    expect(h.listeners.size).toBe(0);
  });

  it("a hold whose handle left is discarded at the handle's next cleared check (H1)", () => {
    const { store, render, sent, h } = held();
    render(); // navigated away during the round trip
    expect(h.listeners.size).toBe(0);
    expect(staged(store, "f1")).toBe("Yes");
    render(h); // back, the draft still cleared
    expect(staged(store, "f1")).toBeNull();
    h.notify();
    expect(sent).toEqual([]);
  });
});

describe("a pick the readback does not show yet (B4, M2, M3)", () => {
  function pending() {
    const env = setup();
    const box = new DraftBox("Hi");
    const h = new FakeComposer(box, threadScope("t1"));
    env.render(h);
    box.staleReadback = true;
    expect(env.store.pick("t1", slot("f1", "Yes"))).toBe("added");
    box.staleReadback = false;
    return { ...env, box, h };
  }

  it("is confirmed at the next draft change that holds the block", () => {
    const { store, render, box, h } = pending();
    expect(staged(store, "f1")).toBe("Yes");
    box.reveal();
    render(h);
    expect(staged(store, "f1")).toBe("Yes");
    box.clear();
    render(h);
    h.notify();
    expect(store.note("f1", "c1")?.kind).toBe("sent");
  });

  it("reverts with a note when the next draft change does not hold it", () => {
    const { store, render, box, h } = pending();
    box.type("Hi!");
    render(h);
    expect(staged(store, "f1")).toBeNull();
    expect(store.note("f1", "c1")?.kind).toBe("failed");
  });

  it("a submission while pending neither folds nor notes, and drops the pending slot", () => {
    const env = setup();
    const box = new DraftBox("Hi");
    const h = new FakeComposer(box, threadScope("t1"));
    env.render(h);
    env.store.pick("t1", slot("f1", "Yes"));
    env.render(h);
    box.staleReadback = true;
    env.store.pick("t1", slot("f2", "Blue"));
    box.staleReadback = false;
    const noteBefore = env.store.note("f2", "c1");
    h.notify();
    expect(env.sent).toEqual([]);
    expect(env.store.note("f2", "c1")).toEqual(noteBefore);
    expect(staged(env.store, "f2")).toBeNull();
    expect(staged(env.store, "f1")).toBe("Yes");
  });

  it("an updater that changes nothing is done, not pending (M2)", () => {
    const { store, render } = setup();
    const box = new DraftBox("Hi");
    const h = new FakeComposer(box, threadScope("t1"));
    render(h);
    store.pick("t1", slot("f1", "Yes"));
    render(h);
    // The person deletes the block in a keystroke BB applies just before the updater.
    box.beforeUpdater = () => box.type("Hi");
    box.staleReadback = true;
    expect(store.pick("t1", slot("f1", "Yes"))).toBe("removed");
    expect(box.hidden).toBeNull();
    expect(staged(store, "f1")).toBeNull();
    expect(h.listeners.size).toBe(0);
  });
});

describe("notes", () => {
  it("belong to the fence and code they were made for", () => {
    const { store, render } = setup();
    render(new FakeComposer(new DraftBox(), threadScope("t1")));
    store.pick("t1", slot("f1", "Yes", "c1"));
    expect(store.note("f1", "c1")?.kind).toBe("added");
    expect(store.note("f1", "c2")).toBeNull();
  });

  it("take a note from the dispatcher, and notify", () => {
    const { store } = setup();
    const listener = vi.fn();
    store.subscribe(listener);
    store.say("f1", "c1", "no-composer");
    const first = store.note("f1", "c1")!;
    store.say("f1", "c1", "no-composer");
    expect(store.note("f1", "c1")!.kind).toBe("no-composer");
    expect(store.note("f1", "c1")!.seq).toBeGreaterThan(first.seq);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it(`keep at most ${ANSWER_NOTES_MAX} for the session, dropping the least recently set`, () => {
    const { store } = setup();
    for (let i = 0; i < ANSWER_NOTES_MAX; i++) store.say(`f${i}`, "c1", "refused");
    store.say("f0", "c1", "failed"); // set again: now the newest
    store.say("new", "c1", "refused");
    expect(store.note("f0", "c1")?.kind).toBe("failed");
    expect(store.note("f1", "c1")).toBeNull();
    // Exactly the cap is kept: the oldest left, f2, is still there.
    expect(store.note("f2", "c1")?.kind).toBe("refused");
    expect(store.note("new", "c1")?.kind).toBe("refused");
    expect(store.note(`f${ANSWER_NOTES_MAX - 1}`, "c1")?.kind).toBe("refused");
  });

  it("tell which of two buttons with the same answer is staged", () => {
    const { store, render } = setup();
    render(new FakeComposer(new DraftBox("Hi"), threadScope("t1")));
    store.pick("t1", slot("f1", "Yes", "c1", "a"));
    expect(store.staged("t1", "f1", "c1")?.source).toBe("a");
    expect(store.pick("t1", slot("f1", "Yes", "c1", "b"))).toBe("switched");
    expect(store.staged("t1", "f1", "c1")?.source).toBe("b");
  });
});

describe("listeners and lifetimes (O6, I5)", () => {
  it("subscribes only while a sheet is non-empty, one per handle", () => {
    const { store, render } = setup();
    const box = new DraftBox();
    const h = new FakeComposer(box, threadScope("t1"));
    render(h);
    expect(h.listeners.size).toBe(0);
    store.pick("t1", slot("f1", "Yes"));
    render(h);
    render(h);
    expect(h.listeners.size).toBe(1);
    store.pick("t1", slot("f1", "Yes"));
    expect(h.listeners.size).toBe(0);
  });

  it("drops a handle's listener when it leaves, and every listener at detach", () => {
    const { store, render, detach } = setup();
    const a = new FakeComposer(new DraftBox(), threadScope("t1"));
    const b = new FakeComposer(new DraftBox(), threadScope("t2"));
    render(a, b);
    store.pick("t1", slot("f1", "Yes"));
    store.pick("t2", slot("g1", "No"));
    render(a, b);
    expect([a.listeners.size, b.listeners.size]).toEqual([1, 1]);
    render(a);
    expect(b.listeners.size).toBe(0);
    detach();
    expect(a.listeners.size).toBe(0);
  });

  it("moves a listener with a handle that moves to another thread", () => {
    const { store, render } = setup();
    const h = new FakeComposer(new DraftBox(), threadScope("t1"));
    render(h);
    store.pick("t1", slot("f1", "Yes"));
    render(h);
    h.scope = threadScope("t2");
    h.key = "k2";
    render(h);
    expect(h.listeners.size).toBe(0);
  });
});

describe("reload and remount (O9, B2)", () => {
  it("restores a staged pick whose block is still in the draft", () => {
    const storage = memoryStorage();
    const first = setup({ storage });
    const box = new DraftBox("Hi");
    first.render(new FakeComposer(box, threadScope("t1")));
    first.store.pick("t1", slot("f1", "Yes"));
    first.detach();
    const again = setup({ storage: createSheetStorage({ storage: () => (storage as unknown as { backing: Storage }).backing, now: () => 2 }) });
    expect(staged(again.store, "f1")).toBe("Yes");
    const h = new FakeComposer(box, threadScope("t1"));
    again.render(h);
    expect(staged(again.store, "f1")).toBe("Yes");
    expect(h.listeners.size).toBe(1);
  });

  it("withdraws a restored sheet when the draft comes back cleared", () => {
    const storage = memoryStorage();
    const first = setup({ storage });
    const box = new DraftBox("Hi");
    first.render(new FakeComposer(box, threadScope("t1")));
    first.store.pick("t1", slot("f1", "Yes"));
    first.detach();
    box.clear();
    const again = setup({ storage: createSheetStorage({ storage: () => (storage as unknown as { backing: Storage }).backing, now: () => 2 }) });
    again.render(new FakeComposer(box, threadScope("t1")));
    expect(staged(again.store, "f1")).toBeNull();
    expect(again.sent).toEqual([]);
  });

  it("after a reload, never marks a restored sheet submitted on a notice before its first check", () => {
    const storage = memoryStorage();
    const first = setup({ storage });
    const box = new DraftBox("Hi");
    first.render(new FakeComposer(box, threadScope("t1")));
    first.store.pick("t1", slot("f1", "Yes"));
    first.detach();
    box.clear();
    const again = setup({ storage: createSheetStorage({ storage: () => (storage as unknown as { backing: Storage }).backing, now: () => 2 }) });
    expect(staged(again.store, "f1")).toBe("Yes"); // loaded, never checked against a draft
    const h = new FakeComposer(box, threadScope("t1"));
    again.feed.publish([h]);
    expect(h.listeners.size).toBe(1);
    // A send seen before any check: this window never saw the block in the draft, so it cannot tell the pick went with it.
    h.notify();
    expect(again.sent).toEqual([]);
    expect(again.store.note("f1", "c1")).toBeNull();
    // The first check then finds the draft cleared and withdraws the sheet.
    again.render(h);
    expect(staged(again.store, "f1")).toBeNull();
    expect(again.sent).toEqual([]);
  });

  it("shows a pick staged only for its fence's code (O7)", () => {
    const { store, render } = setup();
    render(new FakeComposer(new DraftBox(), threadScope("t1")));
    store.pick("t1", slot("f1", "Yes", "c1"));
    expect(staged(store, "f1", "c2")).toBeNull();
    expect(staged(store, "f1")).toBe("Yes");
  });

  it("writes the live sheet through to storage, and an empty one removes it", () => {
    const storage = memoryStorage();
    const { store, render } = setup({ storage });
    render(new FakeComposer(new DraftBox(), threadScope("t1")));
    store.pick("t1", slot("f1", "Yes"));
    expect(storage.load("t1")?.block).toBe("Yes");
    store.pick("t1", slot("f1", "Yes"));
    expect(storage.load("t1")).toBeNull();
  });
});

describe("notifying views", () => {
  it("notifies on a pick and a fold, not on a keystroke that changes nothing", () => {
    const { store, render } = setup();
    const box = new DraftBox("Hi");
    const h = new FakeComposer(box, threadScope("t1"));
    render(h);
    const listener = vi.fn();
    store.subscribe(listener);
    store.pick("t1", slot("f1", "Yes"));
    expect(listener).toHaveBeenCalledTimes(1);
    box.type(`${box.draft.text}\nmore`);
    render(h);
    expect(listener).toHaveBeenCalledTimes(1);
    box.clear();
    render(h);
    expect(listener).toHaveBeenCalledTimes(2); // held
    h.notify();
    expect(listener).toHaveBeenCalledTimes(3);
  });
});
