// Keeps a client copy of a server read in step with commits. App side.
//
// A read goes out on mount, on a change signal for a commit not yet shown, on
// a reconnect, and on window focus at most every `focusRefetchMs`. Answers
// may arrive in any order; one is applied only if the source's order admits
// it (features/background/order.ts). A failed first read is retried at the
// first connection.
//
// The source (the order and the latest admitted answer) lives at module
// scope, owned by the caller, so every mount in a window shares one order:
// an answer from one mount can never be admitted after a newer one from
// another. A mount's answers are dropped once it unmounts. A new mount is
// handed the latest admitted answer at once, and the source resets when its
// last mount unmounts.
//
// With `coalesce`, at most one read is in flight and at most one waits
// behind it. A burst of signals (a slider drag) costs two reads, not one per
// signal. A read in flight longer than `staleMs` no longer holds the next
// one back, so a hung read cannot freeze updates.
import { useEffect, useRef } from "react";
import { useRealtime, useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";
import { createSnapshotOrder, type SnapshotOrder, type Stamp } from "../background/order";

export interface SyncedSource<T extends Stamp> {
  order: SnapshotOrder;
  /** The latest admitted answer, or null before the first. */
  latest: T | null;
  /** Mounted readers; the source resets when this drops to zero. */
  mounts: number;
}

export function createSyncedSource<T extends Stamp>(): SyncedSource<T> {
  return { order: createSnapshotOrder(), latest: null, mounts: 0 };
}

export interface SyncedReadOptions<T extends Stamp> {
  source: SyncedSource<T>;
  /** The change signal's channel. */
  channel: string;
  read: () => Promise<T>;
  /** An admitted answer, or the latest one when this mount starts. */
  apply: (answer: T) => void;
  /** A read failed and nothing sent after it has been shown. */
  fail?: (error: unknown) => void;
  /** Refetch on window focus at most this often; omitted, focus does not refetch. */
  focusRefetchMs?: number;
  coalesce?: { staleMs: number };
}

export function useSyncedRead<T extends Stamp>(options: SyncedReadOptions<T>): void {
  const { source, channel } = options;
  const latestOptions = useRef(options);
  latestOptions.current = options;
  const refetchRef = useRef<() => void>(() => {});
  const isNewRef = useRef<(signal: unknown) => boolean>(() => true);
  const connection = useRealtimeConnectionState();
  const hasSnapshot = useRef(false);
  const pending = useRef(false);
  const retryOnFailure = useRef(false);
  const hasConnected = useRef(false);

  useEffect(() => {
    source.mounts += 1;
    let live = true;
    let lastRequestAt = 0;
    let inFlight = 0;
    let oldestInFlightAt = 0;
    let queued = false;
    hasSnapshot.current = false;
    pending.current = false;
    if (source.latest !== null) {
      latestOptions.current.apply(source.latest);
      hasSnapshot.current = true;
    }

    const send = () => {
      const ticket = source.order.send();
      inFlight += 1;
      if (inFlight === 1) oldestInFlightAt = Date.now();
      pending.current = true;
      lastRequestAt = Date.now();
      const settle = () => {
        inFlight -= 1;
        pending.current = inFlight > 0;
        if (inFlight === 0 && queued) {
          queued = false;
          send();
        }
      };
      latestOptions.current.read().then(
        (answer) => {
          if (!live) return;
          const admitted = ticket.admit(answer);
          if (admitted) {
            source.latest = answer;
            retryOnFailure.current = false;
            hasSnapshot.current = true;
            latestOptions.current.apply(answer);
          }
          settle();
        },
        (error: unknown) => {
          if (!live) return;
          if (ticket.current()) latestOptions.current.fail?.(error);
          settle();
          if (retryOnFailure.current && !pending.current && !hasSnapshot.current) {
            retryOnFailure.current = false;
            refetch();
          }
        },
      );
    };
    const refetch = () => {
      const coalesce = latestOptions.current.coalesce;
      if (coalesce !== undefined && inFlight > 0 && Date.now() - oldestInFlightAt < coalesce.staleMs) {
        queued = true;
        return;
      }
      send();
    };
    const onFocus = () => {
      const every = latestOptions.current.focusRefetchMs;
      if (every !== undefined && Date.now() - lastRequestAt >= every) refetch();
    };
    refetchRef.current = refetch;
    isNewRef.current = (signal) => source.order.isNew(signal);
    window.addEventListener("focus", onFocus);
    refetch();
    return () => {
      live = false;
      refetchRef.current = () => {};
      isNewRef.current = () => false;
      window.removeEventListener("focus", onFocus);
      source.mounts -= 1;
      if (source.mounts === 0) {
        source.order = createSnapshotOrder();
        source.latest = null;
      }
    };
  }, [source]);

  useRealtime(channel, (signal) => {
    if (isNewRef.current(signal)) refetchRef.current();
  });

  // Plugin signals are not replayed, so a reconnect reads again. The first
  // connection uses the mount read, retrying it once if it fails.
  useEffect(() => {
    if (connection !== "connected") return;
    if (hasConnected.current) refetchRef.current();
    else if (!hasSnapshot.current) {
      if (pending.current) retryOnFailure.current = true;
      else refetchRef.current();
    }
    hasConnected.current = true;
  }, [connection]);
}
