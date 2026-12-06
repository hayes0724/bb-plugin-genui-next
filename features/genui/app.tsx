// Generative UI, app side: an invisible overlay keeps the window's active
// set current, and openui-lang fences render through it.
import { useRpc, type PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import { APPEARANCE_CHANGED_CHANNEL } from "../appearance/model";
import { FOCUS_REFETCH_MS } from "../background/app";
import { createSyncedSource, useSyncedRead } from "../shared/synced-read";
import type { ActiveSetAnswer } from "./active-answer";
import { activeStore } from "./active-store";
import { OpenUiFence } from "./fence/fence";
import type { rpcContract } from "./server";

/** A read in flight longer than this no longer holds the next one back. */
const STALE_READ_MS = 5_000;

const source = createSyncedSource<ActiveSetAnswer>();

export function GenuiSync(): null {
  const rpc = useRpc<typeof rpcContract>();
  useSyncedRead({
    source,
    channel: APPEARANCE_CHANGED_CHANNEL,
    read: () => rpc.call("genui.activeSet"),
    apply: (answer) => activeStore.admit(answer),
    fail: () => activeStore.fail(),
    focusRefetchMs: FOCUS_REFETCH_MS,
    // Slider drags commit on every step; a burst costs two reads.
    coalesce: { staleMs: STALE_READ_MS },
  });
  return null;
}

export function registerGenuiApp(app: PluginAppBuilder): void {
  app.slots.experimental_appOverlay({ id: "genui-sync", component: GenuiSync });
  app.slots.experimental_codeFenceRenderer({ id: "openui-fence", languages: ["openui-lang"], component: OpenUiFence });
}
