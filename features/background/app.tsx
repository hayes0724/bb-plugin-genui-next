// Background feature, app side. BackgroundSync renders nothing: it reads the
// snapshot over RPC and hands it to the framework-free backdrop controller.
// Reads go out on mount, on a signal for a commit not yet shown, on reconnect
// and on focus, and can answer in any order; an answer is shown only if it
// is newer in commit order than the one shown (./order.ts). The reading is
// the shared useSyncedRead, with its order at module scope.
import { useEffect, useRef } from "react";
import { useRpc, type PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import { createSyncedSource, useSyncedRead } from "../shared/synced-read";
import type { DetailView } from "../shell/context";
import { createBackdrop } from "./backdrop";
import { BackgroundEditor } from "./editor";
import { BACKGROUND_CHANGED_CHANNEL, type Snapshot } from "./model";
import type { rpcContract } from "./server";

/** A window focus refetches at most this often; realtime signals always do. */
export const FOCUS_REFETCH_MS = 2000;

/** One order and latest snapshot per window, shared by every mount. */
const source = createSyncedSource<Snapshot>();

export function BackgroundSync(): null {
  const rpc = useRpc<typeof rpcContract>();
  const backdrop = useRef<ReturnType<typeof createBackdrop> | null>(null);

  // Declared before the read, so the backdrop exists when the first answer is applied.
  useEffect(() => {
    const created = createBackdrop();
    backdrop.current = created;
    return () => {
      backdrop.current = null;
      created.dispose();
    };
  }, []);

  useSyncedRead({
    source,
    channel: BACKGROUND_CHANGED_CHANNEL,
    read: () => rpc.call("background.get"),
    apply: (snapshot) => backdrop.current?.apply(snapshot),
    focusRefetchMs: FOCUS_REFETCH_MS,
  });

  return null;
}

export function registerBackgroundApp(app: PluginAppBuilder): void {
  app.slots.experimental_appOverlay({
    id: "background-sync",
    component: BackgroundSync,
  });
}

/** The Background settings, as a detail view of the plugin's settings area (features/shell). */
export const backgroundView: DetailView = {
  id: "background",
  label: "Background",
  description: "A looping video or still image behind New thread and every thread.",
  component: BackgroundEditor,
};
