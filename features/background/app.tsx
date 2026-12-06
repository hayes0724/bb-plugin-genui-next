// Background feature, app side. BackgroundSync renders nothing: it reads the
// snapshot over RPC and hands it to the framework-free backdrop controller.
// Reads go out on mount, on a signal for a commit not yet shown, on reconnect
// and on focus, and can answer in any order; an answer is shown only if it
// is newer in commit order than the one shown (see ./order.ts).
import { useEffect, useRef } from "react";
import {
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  type PluginAppBuilder,
} from "@get-bb/plugin-sdk/app";
import { createBackdrop } from "./backdrop";
import { BackgroundEditor } from "./editor";
import { BACKGROUND_CHANGED_CHANNEL } from "./model";
import { createSnapshotOrder } from "./order";
import type { rpcContract } from "./server";

/** A window focus refetches at most this often; realtime signals always do. */
export const FOCUS_REFETCH_MS = 2000;

export function BackgroundSync(): null {
  const rpc = useRpc<typeof rpcContract>();
  const refetchRef = useRef<() => void>(() => {});
  const isNewRef = useRef<(signal: unknown) => boolean>(() => true);
  const connection = useRealtimeConnectionState();
  const hasSnapshot = useRef(false);
  const pending = useRef(false);
  const retryOnFailure = useRef(false);
  const hasConnected = useRef(false);

  useEffect(() => {
    const backdrop = createBackdrop();
    const order = createSnapshotOrder();
    let live = true;
    let lastRequestAt = 0;
    let inFlight = 0;
    hasSnapshot.current = false;
    pending.current = false;
    const refetch = () => {
      const { admit } = order.send();
      inFlight += 1;
      pending.current = true;
      lastRequestAt = Date.now();
      const settle = () => {
        inFlight -= 1;
        pending.current = inFlight > 0;
      };
      rpc.call("background.get").then(
        (snapshot) => {
          if (!live) return;
          settle();
          if (!admit(snapshot)) return;
          retryOnFailure.current = false;
          backdrop.apply(snapshot);
          hasSnapshot.current = true;
        },
        () => {
          if (!live) return;
          settle();
          if (retryOnFailure.current && !pending.current && !hasSnapshot.current) {
            retryOnFailure.current = false;
            refetch();
          }
        },
      );
    };
    const onFocus = () => {
      if (Date.now() - lastRequestAt >= FOCUS_REFETCH_MS) refetch();
    };
    refetchRef.current = refetch;
    isNewRef.current = (signal) => order.isNew(signal);
    window.addEventListener("focus", onFocus);
    refetch();
    return () => {
      live = false;
      refetchRef.current = () => {};
      isNewRef.current = () => false;
      window.removeEventListener("focus", onFocus);
      backdrop.dispose();
    };
  }, [rpc]);

  useRealtime(BACKGROUND_CHANGED_CHANNEL, (signal) => {
    if (isNewRef.current(signal)) refetchRef.current();
  });

  // Plugin signals are not replayed, so a reconnect reads the state again. The
  // first connection uses the mount fetch, retrying it once if it fails.
  useEffect(() => {
    if (connection !== "connected") return;
    if (hasConnected.current) refetchRef.current();
    else if (!hasSnapshot.current) {
      if (pending.current) retryOnFailure.current = true;
      else refetchRef.current();
    }
    hasConnected.current = true;
  }, [connection]);

  return null;
}

export function registerBackgroundApp(app: PluginAppBuilder): void {
  app.slots.experimental_appOverlay({
    id: "background-sync",
    component: BackgroundSync,
  });
  app.slots.settingsSection({
    id: "background",
    title: "Background",
    description: "A looping video or still image behind New thread and every thread.",
    component: BackgroundEditor,
  });
}
