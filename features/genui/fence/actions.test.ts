// The fence's action dispatcher: the checks at the moment of a click, in
// order, before the answers store stages anything.
import { describe, expect, it, vi } from "vitest";
import { libraryKeyOf, type ActiveSetAnswer } from "../active-answer";
import { componentPath, LIBRARIES_PATH } from "../paths";
import type { AnswersStore } from "../answers/store";
import { raiseAction, type RaiseDeps } from "./actions";
import { fenceMemory } from "./fence-memory";
import { customAnswer, RECIPES } from "./fixtures";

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

// A Button a Custom recipe draws: its contract is the chain from the recipe
// down (custom/ask-card@1>interactive/button@1), and its place carries the
// library key it was drawn under. The click is checked against the active set
// as it is now: the node must still be what that set draws.
describe("raising an action from a node a recipe draws", () => {
  const ASK = "custom/ask-card@1";
  const drawnUnder = (answer: ActiveSetAnswer) => ({ componentId: "root~p.children.n.0", contract: `${ASK}>${BUTTON}`, libraryKey: libraryKeyOf(answer) });
  const before = customAnswer([RECIPES.ask]);

  it("stages the answer under the node's place in the template, when the set is the one it was drawn under", () => {
    const { deps, store } = setup({ answer: () => customAnswer([RECIPES.ask], {}, [], 2) });
    expect(raiseAction(deps, drawnUnder(before), "answer", { text: "Yes" })).toBe("added");
    expect(store.pick).toHaveBeenCalledWith("t1", { fenceKey: "m1#openui-lang#0", code: "9:abc", source: "root~p.children.n.0", text: "Yes" });
  });

  it.each([
    ["the recipe is turned off", { [componentPath(ASK)]: false }],
    ["Interactive is turned off", { [LIBRARIES_PATH]: ["core", "custom"] }],
    ["the Button is turned off", { [componentPath(BUTTON)]: false }],
  ])("refuses a click drawn under an earlier set, when %s since", (_, values) => {
    const { deps, store } = setup({ answer: () => customAnswer([RECIPES.ask], values, [], 2) });
    expect(raiseAction(deps, drawnUnder(before), "answer", { text: "Yes" })).toBe("refused");
    expect(store.pick).not.toHaveBeenCalled();
    expect(store.say).toHaveBeenCalledWith("m1#openui-lang#0", "9:abc", "refused");
  });

  it("refuses a node a recipe drew under another library, even when the Button itself is still callable", () => {
    // A compatible revision: the template's title is now a literal, so the library key moves.
    const revised = { ...RECIPES.ask, template: { ...RECIPES.ask.template, props: { ...RECIPES.ask.template.props, title: { value: "Revised" } } } };
    const now = customAnswer([revised], {}, [], 2);
    expect(libraryKeyOf(now)).not.toBe(libraryKeyOf(before));
    expect(now.callable.some((c) => c.id === BUTTON)).toBe(true);
    const { deps, store } = setup({ answer: () => now });
    expect(raiseAction(deps, drawnUnder(before), "answer", { text: "Yes" })).toBe("refused");
    expect(store.pick).not.toHaveBeenCalled();
  });

  it("checks the last contract of a longer chain: a Button drawn two recipes deep", () => {
    const nested = customAnswer([RECIPES.ask, RECIPES.askOuter]);
    const deep = { componentId: "root~p.children.n.0/p.children.n.0", contract: `custom/ask-outer@1>${ASK}>${BUTTON}`, libraryKey: libraryKeyOf(nested) };
    const { deps, store } = setup({ answer: () => nested });
    expect(raiseAction(deps, deep, "answer", { text: "Yes" })).toBe("added");
    expect(store.pick).toHaveBeenCalledWith("t1", { fenceKey: "m1#openui-lang#0", code: "9:abc", source: deep.componentId, text: "Yes" });
  });

  it("refuses a node a recipe drew that names no library key", () => {
    const { deps, store } = setup({ answer: () => before });
    const { libraryKey: _, ...unkeyed } = drawnUnder(before);
    expect(raiseAction(deps, unkeyed, "answer", { text: "Yes" })).toBe("refused");
    expect(store.pick).not.toHaveBeenCalled();
  });
});
