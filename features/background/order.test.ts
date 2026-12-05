import { describe, expect, it } from "vitest";
import { createSnapshotOrder } from "./order";

describe("createSnapshotOrder", () => {
  it("admits reads in the order they answer, unless a later-sent read was already admitted", () => {
    const order = createSnapshotOrder();
    const first = order.read();
    const second = order.read();
    const third = order.read();
    expect(second.admit()).toBe(true);
    expect(first.admit()).toBe(false);
    expect(third.admit()).toBe(true);
  });

  it("reports a failed read as current only while nothing newer has been admitted", () => {
    const order = createSnapshotOrder();
    const first = order.read();
    const second = order.read();
    expect(first.current()).toBe(true);
    expect(second.admit()).toBe(true);
    expect(first.current()).toBe(false);
    expect(order.read().current()).toBe(true);
  });

  it("drops every read sent before a write's answer, including reads sent while it was in flight", () => {
    const order = createSnapshotOrder();
    const before = order.read();
    const write = order.write();
    const during = order.read();
    expect(write.admit()).toBe(true);
    expect(before.admit()).toBe(false);
    expect(during.admit()).toBe(false);
    expect(order.read().admit()).toBe(true);
  });

  it("admits a write's answer over a read that was sent while the write was in flight", () => {
    const order = createSnapshotOrder();
    const write = order.write();
    const during = order.read();
    expect(during.admit()).toBe(true);
    expect(write.admit()).toBe(true);
  });

  it("keeps writes in the order they were sent", () => {
    const order = createSnapshotOrder();
    const older = order.write();
    const newer = order.write();
    expect(newer.admit()).toBe(true);
    expect(older.admit()).toBe(false);
  });
});
