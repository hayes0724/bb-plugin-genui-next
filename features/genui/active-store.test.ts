// The app-wide store of the active set: three keys decide what a fence must
// redo, and an unchanged snapshot notifies no one.
import { describe, expect, it, vi } from "vitest";
import type { ActiveSetAnswer } from "./active-answer";
import { createActiveStore } from "./active-store";

const signature = { text: "CoreTextV1(value: string)", params: [{ position: 0, name: "value", type: { type: "string", maxLength: 10 }, optional: false }] };
function answer(seq: number, overrides: Partial<ActiveSetAnswer> = {}): ActiveSetAnswer {
  return {
    epoch: "e",
    seq,
    catalogRev: 1,
    enabled: true,
    callable: [{ id: "core/text@1", alias: "CoreTextV1", signature, rendererKey: "core.text" }],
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
    store.admit(answer(2, { callable: [{ id: "core/text@1", alias: "CoreTextV1", signature, rendererKey: "core.text-alt" }] }));
    expect(build).toHaveBeenCalledTimes(2);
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
