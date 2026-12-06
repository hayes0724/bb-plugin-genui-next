// Chat feature, app side. ChatSync renders nothing: it reads the chat settings
// over RPC and hands them to the framework-free marker controller. Reads go
// out on mount, on a signal for a commit not yet shown and on reconnect; an
// answer is shown only if it is newer in commit order than the one shown
// (features/background/order.ts).
import { useEffect, useRef } from "react";
import {
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  type PluginAppBuilder,
} from "@get-bb/plugin-sdk/app";
import { createSnapshotOrder } from "../background/order";
import type { DetailView } from "../shell/context";
import { ChatEditor } from "./editor";
import { createChatMarkers } from "./markers";
import { CHAT_CHANGED_CHANNEL } from "./model";
import type { rpcContract } from "./server";

export function ChatSync(): null {
  const rpc = useRpc<typeof rpcContract>();
  const refetchRef = useRef<() => void>(() => {});
  const isNewRef = useRef<(signal: unknown) => boolean>(() => true);
  const connection = useRealtimeConnectionState();
  const hasConnected = useRef(false);

  useEffect(() => {
    const markers = createChatMarkers();
    const order = createSnapshotOrder();
    let live = true;
    const refetch = () => {
      const { admit } = order.send();
      rpc.call("chat.get").then(
        (snapshot) => {
          if (live && admit(snapshot)) markers.apply(snapshot.settings);
        },
        () => {},
      );
    };
    refetchRef.current = refetch;
    isNewRef.current = (signal) => order.isNew(signal);
    refetch();
    return () => {
      live = false;
      refetchRef.current = () => {};
      isNewRef.current = () => false;
      markers.dispose();
    };
  }, [rpc]);

  useRealtime(CHAT_CHANGED_CHANNEL, (signal) => {
    if (isNewRef.current(signal)) refetchRef.current();
  });

  // Plugin signals are not replayed, so a reconnect reads the settings again.
  useEffect(() => {
    if (connection !== "connected") return;
    if (hasConnected.current) refetchRef.current();
    hasConnected.current = true;
  }, [connection]);

  return null;
}

export function registerChatApp(app: PluginAppBuilder): void {
  app.slots.experimental_appOverlay({
    id: "chat-sync",
    component: ChatSync,
  });
}

/** The Chat settings, as a detail view of the plugin's settings area (features/shell). */
export const chatView: DetailView = {
  id: "chat",
  label: "Chat",
  description: "Small touches to messages in threads, drawn with your theme's colours.",
  component: ChatEditor,
};
