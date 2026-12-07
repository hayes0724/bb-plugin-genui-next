// The composer feed: the thread composers on screen, by thread, oldest
// first, republished only when the set of handles changes.
import { describe, expect, it, vi } from "vitest";
import { createComposerFeed, type ComposerHandle } from "./composers";

type Scope = ComposerHandle["scope"];
const thread = (threadId: string): Scope => ({ kind: "thread", threadId, projectId: "p", environmentId: null });
const queued = (threadId: string): Scope => ({ kind: "queued-message", threadId, queuedMessageId: "q", projectId: "p", environmentId: null });
const newThread: Scope = { kind: "new-thread", projectId: "p" } as Scope;

let n = 0;
function handle(scope: Scope, key = `k${++n}`): ComposerHandle {
  return {
    scope,
    key,
    draft: { text: "", mentions: [], attachments: [] },
    replace: () => {},
    onSubmitted: () => () => {},
  };
}

describe("composer feed", () => {
  it("lists only thread composers for the thread asked, oldest first", () => {
    const feed = createComposerFeed();
    const a1 = handle(thread("a"));
    const b = handle(thread("b"));
    const a2 = handle(thread("a"));
    feed.publish([handle(newThread), a1, handle(queued("a")), b, a2]);
    expect(feed.threadComposers("a")).toEqual([a1, a2]);
    expect(feed.threadComposers("b")).toEqual([b]);
    expect(feed.threadComposers("c")).toEqual([]);
  });

  it("notifies when the set of handles changes, and not when the same handles come again", () => {
    const feed = createComposerFeed();
    const listener = vi.fn();
    feed.subscribe(listener);
    const a = handle(thread("a"));
    feed.publish([a]);
    expect(listener).toHaveBeenCalledTimes(1);
    const version = feed.getVersion();
    // A keystroke re-renders the overlay with the same handles.
    feed.publish([a]);
    feed.publish([a, handle(queued("a"))]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(feed.getVersion()).toBe(version);
    feed.publish([]);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(feed.threadComposers("a")).toEqual([]);
  });

  it("notifies when the order of the same handles changes", () => {
    const feed = createComposerFeed();
    const a = handle(thread("a"));
    const b = handle(thread("a"));
    feed.publish([a, b]);
    const listener = vi.fn();
    feed.subscribe(listener);
    feed.publish([b, a]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(feed.threadComposers("a")).toEqual([b, a]);
  });

  it("notifies when a handle moves to another thread", () => {
    const feed = createComposerFeed();
    const a = handle(thread("a"));
    feed.publish([a]);
    const listener = vi.fn();
    feed.subscribe(listener);
    const moved = Object.assign(a, { scope: thread("b"), key: "k-b" });
    feed.publish([moved]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(feed.threadComposers("a")).toEqual([]);
    expect(feed.threadComposers("b")).toEqual([a]);
  });

  it("lists every thread with a composer", () => {
    const feed = createComposerFeed();
    feed.publish([handle(thread("a")), handle(thread("b")), handle(thread("a"))]);
    expect([...feed.threads()].sort()).toEqual(["a", "b"]);
  });

  it("stops notifying a listener after it unsubscribes", () => {
    const feed = createComposerFeed();
    const listener = vi.fn();
    const off = feed.subscribe(listener);
    off();
    feed.publish([handle(thread("a"))]);
    expect(listener).not.toHaveBeenCalled();
  });
});
