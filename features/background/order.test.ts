import { describe, expect, it } from "vitest";
import { createSnapshotOrder } from "./order";

describe("createSnapshotOrder", () => {
  it("admits answers as they arrive, unless one sent later was already admitted", () => {
    const order = createSnapshotOrder();
    const first = order.send();
    const second = order.send();
    const third = order.send();
    expect(second.admit()).toBe(true);
    expect(first.admit()).toBe(false);
    expect(third.admit()).toBe(true);
  });

  it("reports a failure as current only while nothing sent later has been admitted", () => {
    const order = createSnapshotOrder();
    const first = order.send();
    const second = order.send();
    expect(first.current()).toBe(true);
    expect(second.admit()).toBe(true);
    expect(first.current()).toBe(false);
    expect(order.send().current()).toBe(true);
  });

  it("does not let a change's late reply replace a read sent after the change", () => {
    const order = createSnapshotOrder();
    const change = order.send();
    const read = order.send();
    expect(read.admit()).toBe(true);
    expect(change.admit()).toBe(false);
  });

  it("does not let a change's reply drop a read that was sent after it and is still out", () => {
    const order = createSnapshotOrder();
    const change = order.send();
    const read = order.send();
    expect(change.admit()).toBe(true);
    expect(read.admit()).toBe(true);
  });
});
