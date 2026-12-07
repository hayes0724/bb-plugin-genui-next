// @vitest-environment jsdom
//
// useFenceState on its own: a node's state through its fence's memory, and
// copies of one entry kept in sync live (memory.watch), with no remount.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFenceMemory, fenceCode, type FenceMemory } from "./fence-memory";
import { FencePlaceContext, NodePlaceContext, useFenceState, type NodePlace } from "./fence-state";

const CODE = fenceCode('root = CoreTextV1("a")');
const OTHER = fenceCode('root = CoreTextV1("b")');

function memoryWithoutStorage(): FenceMemory {
  return createFenceMemory({
    storage: () => null,
    now: () => 0,
    setTimer: () => null,
    clearTimer: () => {},
    idle: () => {},
    onHide: () => () => {},
    onRemoteClear: () => () => {},
    warn: () => {},
  });
}

let memory: FenceMemory;
afterEach(() => {
  cleanup();
  memory?.dispose();
});

/** A node that shows its value and hands out its setter. */
function Probe({ id, setters }: { id: string; setters: Record<string, (v: string) => void> }) {
  const [value, set] = useFenceState("start");
  setters[id] = set;
  return <span data-testid={id}>{value}</span>;
}

function Node({ place, id, code = CODE, setters }: { place: NodePlace; id: string; code?: string; setters: Record<string, (v: string) => void> }) {
  return (
    <FencePlaceContext.Provider value={{ key: "m1#openui-lang#0", code, memory }}>
      <NodePlaceContext.Provider value={place}>
        <Probe id={id} setters={setters} />
      </NodePlaceContext.Provider>
    </FencePlaceContext.Provider>
  );
}

const SAME = { componentId: "field", contract: "c/input@1" };

describe("useFenceState", () => {
  it("shows a set through one hook in another on the same entry, without a remount", () => {
    memory = memoryWithoutStorage();
    const setters: Record<string, (v: string) => void> = {};
    const view = render(
      <>
        <Node place={SAME} id="a" setters={setters} />
        <Node place={SAME} id="b" setters={setters} />
      </>,
    );
    const b = view.getByTestId("b");
    act(() => setters.a!("typed"));
    expect(view.getByTestId("a").textContent).toBe("typed");
    expect(view.getByTestId("b")).toBe(b);
    expect(b.textContent).toBe("typed");
  });

  it("tells no one of a refused value", () => {
    memory = memoryWithoutStorage();
    const setters: Record<string, (v: string) => void> = {};
    const view = render(
      <>
        <Node place={SAME} id="a" setters={setters} />
        <Node place={SAME} id="b" setters={setters} />
      </>,
    );
    act(() => setters.a!((() => "x") as unknown as string));
    expect(view.getByTestId("a").textContent).toBe("start");
    expect(view.getByTestId("b").textContent).toBe("start");
  });

  it.each([
    ["another code", { place: SAME, code: OTHER }],
    ["another contract", { place: { ...SAME, contract: "c/input@2" }, code: CODE }],
    ["another component", { place: { ...SAME, componentId: "other" }, code: CODE }],
  ])("does not tell a hook on %s", (_, other) => {
    memory = memoryWithoutStorage();
    const setters: Record<string, (v: string) => void> = {};
    const view = render(
      <>
        <Node place={SAME} id="a" setters={setters} />
        <Node place={other.place} code={other.code} id="b" setters={setters} />
      </>,
    );
    act(() => setters.a!("typed"));
    expect(view.getByTestId("b").textContent).toBe("start");
  });

  it("leaves no listener after unmount", () => {
    memory = memoryWithoutStorage();
    let live = 0;
    const watch = memory.watch.bind(memory);
    memory.watch = (...args) => {
      live++;
      const stop = watch(...args);
      return () => {
        live--;
        stop();
      };
    };
    const setters: Record<string, (v: string) => void> = {};
    const view = render(<Node place={SAME} id="a" setters={setters} />);
    expect(live).toBe(1);
    view.unmount();
    expect(live).toBe(0);
  });
});
