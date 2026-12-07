// Generative UI, app side: an invisible overlay keeps the window's active
// set current and feeds the thread composers on screen to the answers store,
// and openui-lang fences render through both.
import { useComposers, useRpc, type PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import { useEffect } from "react";
import { APPEARANCE_CHANGED_CHANNEL } from "../appearance/model";
import { FOCUS_REFETCH_MS } from "../background/app";
import { createSyncedSource, useSyncedRead } from "../shared/synced-read";
import type { ActiveSetAnswer } from "./active-answer";
import { activeStore } from "./active-store";
import { composerFeed } from "./answers/composers";
import { answersStore } from "./answers/live";
import { OpenUiFence } from "./fence/fence";
import type { DetailView } from "../shell/context";
import { AvailabilityEditor } from "./availability";
import type { rpcContract } from "./server";

/** A read in flight longer than this no longer holds the next one back. */
const STALE_READ_MS = 5_000;

const source = createSyncedSource<ActiveSetAnswer>();

/**
 * One `useComposers()` for the window. The overlay re-renders on every
 * listed draft change. After each render it publishes the list (the feed
 * notifies only when the handles change) and checks each thread draft
 * against its sheet. Submission listeners live while it is mounted.
 */
function useAnswersFeed(): void {
  const list = useComposers();
  useEffect(() => answersStore.attach(), []);
  useEffect(() => {
    composerFeed.publish(list);
    for (const handle of list) {
      if (handle.scope.kind === "thread") answersStore.check(handle.scope.threadId, handle.draft);
    }
  });
}

export function GenuiSync(): null {
  useAnswersFeed();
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

/** The Generative UI settings, as a detail view of the plugin's settings area (features/shell). */
export const genuiView: DetailView = {
  id: "genui",
  label: "Generative UI",
  description: "Where agents may write components into their replies.",
  component: AvailabilityEditor,
};
