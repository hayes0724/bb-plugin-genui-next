// The app-wide store of the active set: three keys decide what a fence must
// redo, and an unchanged snapshot notifies no one.
import { describe, expect, it, vi } from "vitest";
import type { ActiveSetAnswer } from "./active-answer";
import { createActiveStore } from "./active-store";
import { buildFenceLibrary } from "./fence/library";

const signature = { text: "CoreTextV1(value: string)", params: [{ position: 0, name: "value", type: { type: "string", maxLength: 10 }, optional: false }] };
function answer(seq: number, overrides: Partial<ActiveSetAnswer> = {}): ActiveSetAnswer {
  return {
    epoch: "e",
    seq,
    catalogRev: 1,
    enabled: true,
    callable: [{ id: "core/text@1", alias: "CoreTextV1", signature, rendererKey: "core.text", stateBindings: [], actions: [] }],
    recipes: [],
    unavailable: [],
    style: { shared: { density: "comfortable" }, perComponent: {} },
    issues: [],
    ...overrides,
  };
}

function setup() {
  const build = vi.fn((a: ActiveSetAnswer, key: string) => ({ built: a.seq, key }));
  const store = createActiveStore(build);
  const notified = vi.fn();
  store.subscribe(notified);
  return { store, build, notified };
}

describe("the active set store", () => {
  it("is loading before the first answer, and ready with a library after it", () => {
    const { store, build, notified } = setup();
    expect(store.getState()).toMatchObject({ phase: "loading", answer: null, library: null });
    store.admit(answer(1));
    expect(store.getState()).toMatchObject({ phase: "ready", library: { built: 1 } });
    expect(build).toHaveBeenCalledTimes(1);
    expect(notified).toHaveBeenCalledTimes(1);
  });

  it("re-renders on a style-only change without rebuilding the library", () => {
    const { store, build, notified } = setup();
    store.admit(answer(1));
    const library = store.getState().library;
    store.admit(answer(2, { style: { shared: { density: "compact" }, perComponent: {} } }));
    expect(notified).toHaveBeenCalledTimes(2);
    expect(build).toHaveBeenCalledTimes(1);
    expect(store.getState().library).toBe(library);
    expect(store.getState().answer!.style.shared.density).toBe("compact");
  });

  it("rebuilds the library on a binding swap, which changes only a renderer key", () => {
    const { store, build } = setup();
    store.admit(answer(1));
    store.admit(answer(2, { callable: [{ id: "core/text@1", alias: "CoreTextV1", signature, rendererKey: "core.text-alt", stateBindings: [], actions: [] }] }));
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("rebuilds the library when only a contract's declared actions change", () => {
    const { store, build } = setup();
    store.admit(answer(1));
    const actions = [{ name: "answer", payload: [{ name: "text", type: { type: "string" }, optional: false }] }];
    store.admit(answer(2, { callable: [{ id: "core/text@1", alias: "CoreTextV1", signature, rendererKey: "core.text", stateBindings: [], actions }] }));
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("rebuilds the library when only a recipe's template changes, so a call draws the new one", () => {
    const { store, build } = setup();
    const recipe = (value: string): ActiveSetAnswer["recipes"][number] => ({
      id: "custom/note@1",
      alias: "NoteV1",
      signature: { text: "NoteV1()", params: [] },
      stateBindings: [],
      template: { use: "core/text@1", props: { value: { value } } },
      expansion: { nodes: 1, depth: 1, slots: {} },
    });
    store.admit(answer(1, { recipes: [recipe("old")] }));
    store.admit(answer(2, { recipes: [recipe("new")] }));
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("rebuilds the library when only an unavailable entry's reason changes, so its stand-in says the new reason", () => {
    const store = createActiveStore(buildFenceLibrary);
    const card = { id: "core/card@1", alias: "CoreCardV1", signature: { ...signature, text: "CoreCardV1(value: string)" } };
    store.admit(answer(1, { unavailable: [{ ...card, reason: "component-off", message: "off" }] }));
    expect(store.getState().library!.unavailable.get("CoreCardV1")).toBe("CoreCardV1 is turned off.");
    store.admit(answer(2, { unavailable: [{ ...card, reason: "removed", message: "removed" }] }));
    expect(store.getState().library!.unavailable.get("CoreCardV1")).toBe("CoreCardV1 is no longer installed.");
  });

  it("notifies no one for a snapshot whose keys are all unchanged", () => {
    const { store, notified } = setup();
    store.admit(answer(1));
    const state = store.getState();
    store.admit(answer(9));
    expect(notified).toHaveBeenCalledTimes(1);
    expect(store.getState()).toBe(state);
  });

  it("notifies for a change of enabled or issues", () => {
    const { store, build, notified } = setup();
    store.admit(answer(1));
    store.admit(answer(2, { issues: [{ code: "too_large", message: "big" }] }));
    store.admit(answer(3, { enabled: false, issues: [{ code: "too_large", message: "big" }] }));
    expect(notified).toHaveBeenCalledTimes(3);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it("reports a failure only while nothing was admitted", () => {
    const { store, notified } = setup();
    store.fail();
    expect(store.getState().phase).toBe("failed");
    store.admit(answer(1));
    expect(store.getState().phase).toBe("ready");
    store.fail();
    expect(store.getState().phase).toBe("ready");
    expect(notified).toHaveBeenCalledTimes(2);
  });
});
