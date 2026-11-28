// Background feature, app side. BackgroundSync renders nothing: it reads the
// snapshot over RPC and hands it to the framework-free backdrop controller.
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
import type { rpcContract } from "./server";

/** A window focus refetches at most this often; realtime signals always do. */
export const FOCUS_REFETCH_MS = 2000;

export function BackgroundSync(): null {
  const rpc = useRpc<typeof rpcContract>();
  const refetchRef = useRef<() => void>(() => {});
  const connection = useRealtimeConnectionState();
  const hasSnapshot = useRef(false);
  const pending = useRef(false);
  const retryOnFailure = useRef(false);
  const hasConnected = useRef(false);

  useEffect(() => {
    const backdrop = createBackdrop();
    let live = true;
    let lastRequestAt = 0;
    hasSnapshot.current = false;
    const refetch = () => {
      pending.current = true;
      lastRequestAt = Date.now();
      rpc.call("background.get").then(
        (snapshot) => {
          if (!live) return;
          pending.current = false;
          retryOnFailure.current = false;
          if (live) {
            backdrop.apply(snapshot);
            hasSnapshot.current = true;
          }
        },
        () => {
          if (!live) return;
          pending.current = false;
          if (live && retryOnFailure.current) {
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
    window.addEventListener("focus", onFocus);
    refetch();
    return () => {
      live = false;
      refetchRef.current = () => {};
      window.removeEventListener("focus", onFocus);
      backdrop.dispose();
    };
  }, [rpc]);

  useRealtime(BACKGROUND_CHANGED_CHANNEL, () => refetchRef.current());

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
