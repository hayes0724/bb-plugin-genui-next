// The fence's action dispatcher: the checks at the moment of a click, in
// order, before the answers store stages anything.
import { describe, expect, it, vi } from "vitest";
import type { ActiveSetAnswer } from "../active-answer";
import type { AnswersStore } from "../answers/store";
import { raiseAction, type RaiseDeps } from "./actions";
import { fenceMemory } from "./fence-memory";

const BUTTON = "interactive/button@1";
/** The clicked Button: its statement in the program, under its contract. */
const node = (contract = BUTTON) => ({ componentId: "yes", contract });
const answerAction = { name: "answer", payload: [{ name: "text", type: { type: "string", maxLength: 500 }, optional: false }] };

function answerWith(actions = [answerAction], id = BUTTON): ActiveSetAnswer {
  return {
    epoch: "e",
    seq: 1,
    catalogRev: 1,
    enabled: true,
    recipes: [],
    callable: [{ id, alias: "InteractiveButtonV1", signature: { text: "", params: [] }, rendererKey: "interactive.button", stateBindings: [], actions }],
    unavailable: [],
    style: { shared: {}, perComponent: {} },
    issues: [],
  };
}

function setup(overrides: Partial<RaiseDeps> = {}) {
  const store = {
    pick: vi.fn(() => "added" as const),
    say: vi.fn(),
  } as unknown as AnswersStore & { pick: ReturnType<typeof vi.fn>; say: ReturnType<typeof vi.fn> };
  const offer = vi.fn();
  const deps: RaiseDeps = {
    place: { key: "m1#openui-lang#0", code: "9:abc", memory: fenceMemory },
    threadId: "t1",
    answer: () => answerWith(),
    store,
    offer,
    ...overrides,
  };
  return { deps, store, offer };
}

describe("raising a fence action", () => {
  it("stages a valid answer in the fence's own thread, for its key and code", () => {
    const { deps, store } = setup();
    expect(raiseAction(deps, node(), "answer", { text: "Yes" })).toBe("added");
    expect(store.pick).toHaveBeenCalledWith("t1", { fenceKey: "m1#openui-lang#0", code: "9:abc", source: "yes", text: "Yes" });
  });

  it("does nothing while the fence streams", () => {
    const { deps, store } = setup({ place: null });
    expect(raiseAction(deps, node(), "answer", { text: "Yes" })).toBe("streaming");
    expect(store.pick).not.toHaveBeenCalled();
    expect(store.say).not.toHaveBeenCalled();
  });

  it.each([
    ["the contract is no longer callable", () => answerWith([answerAction], "other/thing@1")],
    ["the contract no longer declares the action", () => answerWith([])],
    ["there is no active set", () => null],
  ])("refuses with a note when %s", (_, answer) => {
    const { deps, store } = setup({ answer });
    expect(raiseAction(deps, node(), "answer", { text: "Yes" })).toBe("refused");
    expect(store.pick).not.toHaveBeenCalled();
    expect(store.say).toHaveBeenCalledWith("m1#openui-lang#0", "9:abc", "refused");
  });

  it.each([
    ["a missing field", {}],
    ["a field of the wrong type", { text: 3 }],
    ["a text past its bound", { text: "x".repeat(501) }],
    ["no payload", undefined],
  ])("refuses a payload with %s", (_, payload) => {
    const { deps, store } = setup();
    expect(raiseAction(deps, node(), "answer", payload)).toBe("refused");
    expect(store.pick).not.toHaveBeenCalled();
  });

  it("refuses an action it has no handler for, even when declared", () => {
    const run = { name: "run", payload: [] };
    const { deps, store } = setup({ answer: () => answerWith([answerAction, run]) });
    expect(raiseAction(deps, node(), "run", {})).toBe("refused");
    expect(store.pick).not.toHaveBeenCalled();
  });

  it("reads the active set at the click, not at render", () => {
    let current: ActiveSetAnswer | null = answerWith();
    const { deps } = setup({ answer: () => current });
    current = answerWith([]);
    expect(raiseAction(deps, node(), "answer", { text: "Yes" })).toBe("refused");
  });

  it("offers copy and open thread when the thread has no composer", () => {
    const { deps, store, offer } = setup();
    store.pick.mockReturnValue("no-composer");
    expect(raiseAction(deps, node(), "answer", { text: "Yes" })).toBe("no-composer");
    expect(offer).toHaveBeenCalledWith("Yes");
    expect(store.say).toHaveBeenCalledWith("m1#openui-lang#0", "9:abc", "no-composer");
  });

  it("turns a throw into a note, never into the host", () => {
    const { deps, store } = setup();
    store.pick.mockImplementation(() => {
      throw new Error("boom");
    });
    expect(raiseAction(deps, node(), "answer", { text: "Yes" })).toBe("failed");
    expect(store.say).toHaveBeenCalledWith("m1#openui-lang#0", "9:abc", "failed");
  });
});
