// @vitest-environment jsdom
//
// useSyncedRead beyond what the background suite pins: one order shared by
// overlapping mounts, the latest answer handed to a new mount, a reset once
// the last mount goes, coalescing with a staleness bound, and failures.
import { act } from "@testing-library/react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSyncedSource, useSyncedRead, type SyncedSource } from "./synced-read";

interface Answer {
  seq: number;
  epoch: string;
}
const at = (seq: number): Answer => ({ seq, epoch: "e" });
const flush = () => act(async () => void (await new Promise<void>((resolve) => setTimeout(resolve, 0))));

interface ReaderProps {
  source: SyncedSource<Answer>;
  log: Array<number | string>;
  coalesce?: { staleMs: number };
}

function Reader({ source, log, coalesce }: ReaderProps): null {
  const rpc = useRpc();
  useSyncedRead<Answer>({
    source,
    channel: "test:changed",
    read: () => rpc.call("test.get" as never) as Promise<Answer>,
    apply: (answer) => void log.push(answer.seq),
    fail: () => void log.push("fail"),
    ...(coalesce === undefined ? {} : { coalesce }),
  });
  return null;
}

/** A read the test answers by hand, in any order. */
function manual() {
  const releases: Array<(answer: Answer | Error) => void> = [];
  const get = vi.fn(
    () =>
      new Promise<Answer>((resolve, reject) =>
        releases.push((answer) => (answer instanceof Error ? reject(answer) : resolve(answer))),
      ),
  );
  return { get, releases };
}

const mount = (props: ReaderProps, get: () => unknown) => renderSlot({ component: Reader }, props, { rpc: { "test.get": get } as never });

afterEach(() => vi.restoreAllMocks());

describe("useSyncedRead", () => {
  it("shares one order between overlapping mounts, so an older answer from one never follows a newer one from the other", async () => {
    const source = createSyncedSource<Answer>();
    const { get, releases } = manual();
    const first: ReaderProps = { source, log: [] };
    const second: ReaderProps = { source, log: [] };
    const a = mount(first, get);
    const b = mount(second, get);
    await flush();
    await act(async () => releases[1]!(at(2)));
    await act(async () => releases[0]!(at(1)));
    await flush();
    expect(first.log).toEqual([]);
    expect(second.log).toEqual([2]);
    a.lifecycle.unmount();
    b.lifecycle.unmount();
  });

  it("hands a new mount the latest answer at once, and resets once the last mount goes", async () => {
    const source = createSyncedSource<Answer>();
    const first: ReaderProps = { source, log: [] };
    const a = mount(first, () => at(5));
    await flush();
    const late: ReaderProps = { source, log: [] };
    const b = mount(late, () => at(5));
    expect(late.log).toEqual([5]);
    a.lifecycle.unmount();
    b.lifecycle.unmount();
    expect(source.latest).toBeNull();

    // A restored database answers a lower seq in the same epoch; a fresh source admits it.
    const after: ReaderProps = { source, log: [] };
    const c = mount(after, () => at(3));
    await flush();
    expect(after.log).toEqual([3]);
    c.lifecycle.unmount();
  });

  it("drops answers that arrive after unmount", async () => {
    const source = createSyncedSource<Answer>();
    const { get, releases } = manual();
    const props: ReaderProps = { source, log: [] };
    const slot = mount(props, get);
    await flush();
    slot.lifecycle.unmount();
    await act(async () => releases[0]!(at(1)));
    expect(props.log).toEqual([]);
  });

  it("coalesces a burst of signals into one read behind the one in flight", async () => {
    const source = createSyncedSource<Answer>();
    const { get, releases } = manual();
    const props: ReaderProps = { source, log: [], coalesce: { staleMs: 10_000 } };
    const slot = mount(props, get);
    await flush();
    for (let i = 0; i < 5; i++) await slot.behavior.emitRealtime("test:changed", null);
    await flush();
    expect(get).toHaveBeenCalledTimes(1);
    await act(async () => releases[0]!(at(1)));
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
    await act(async () => releases[1]!(at(6)));
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
    expect(props.log).toEqual([1, 6]);
    slot.lifecycle.unmount();
  });

  it("does not let a hung read hold the next one back past the staleness bound", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const source = createSyncedSource<Answer>();
    const { get, releases } = manual();
    const props: ReaderProps = { source, log: [], coalesce: { staleMs: 5_000 } };
    const slot = mount(props, get);
    await flush();
    await slot.behavior.emitRealtime("test:changed", null);
    expect(get).toHaveBeenCalledTimes(1);
    now += 5_000;
    await slot.behavior.emitRealtime("test:changed", null);
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
    await act(async () => releases[1]!(at(2)));
    await flush();
    expect(props.log).toEqual([2]);
    slot.lifecycle.unmount();
  });

  it("reports a failure only while nothing sent after it has been shown", async () => {
    const source = createSyncedSource<Answer>();
    const { get, releases } = manual();
    const props: ReaderProps = { source, log: [] };
    const slot = mount(props, get);
    await flush();
    await slot.behavior.emitRealtime("test:changed", null);
    await flush();
    await act(async () => releases[1]!(at(2)));
    await act(async () => releases[0]!(new Error("down")));
    await flush();
    expect(props.log).toEqual([2]);
    await slot.behavior.emitRealtime("test:changed", { seq: 3, epoch: "e" });
    await flush();
    await act(async () => releases[2]!(new Error("down")));
    await flush();
    expect(props.log).toEqual([2, "fail"]);
    slot.lifecycle.unmount();
  });
});
