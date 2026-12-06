// Fonts feature, app side. FontsSync renders nothing: it reads the fonts
// snapshot over RPC and hands it to the framework-free overlay controller
// (overlay.ts). Reads go out on mount, on a signal for a commit not yet shown,
// on reconnect and on focus, and can answer in any order; an answer is shown
// only if it is newer in commit order than the one shown (the shared
// useSyncedRead, its order at module scope).
import { useEffect, useRef } from "react";
import { useRpc, type PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import { createSyncedSource, useSyncedRead } from "../shared/synced-read";
import type { DetailView } from "../shell/context";
import { FontsEditor } from "./editor";
import { FONTS_CHANGED_CHANNEL, type FontsSnapshot } from "./model";
import { createFontOverlay, type FontOverlay } from "./overlay";
import type { rpcContract } from "./server";

/** A window focus refetches at most this often; realtime signals always do. */
const FOCUS_REFETCH_MS = 2000;

/** One order and latest snapshot per window, shared by every mount. */
const source = createSyncedSource<FontsSnapshot>();

export function FontsSync(): null {
  const rpc = useRpc<typeof rpcContract>();
  const overlay = useRef<FontOverlay | null>(null);

  // Declared before the read, so the overlay exists when the first answer is applied.
  useEffect(() => {
    const created = createFontOverlay();
    overlay.current = created;
    return () => {
      overlay.current = null;
      created.dispose();
    };
  }, []);

  useSyncedRead({
    source,
    channel: FONTS_CHANGED_CHANNEL,
    read: () => rpc.call("fonts.get", null),
    apply: (snapshot) => overlay.current?.apply({ enabled: snapshot.settings.enabled, roles: snapshot.roles }),
    focusRefetchMs: FOCUS_REFETCH_MS,
  });

  return null;
}

export function registerFontsApp(app: PluginAppBuilder): void {
  app.slots.experimental_appOverlay({ id: "fonts-sync", component: FontsSync });
}

/** The Fonts settings, as a detail view of the plugin's settings area (features/shell). */
export const fontsView: DetailView = {
  id: "fonts",
  label: "Fonts",
  description: "Your own interface, code and terminal fonts, each on its own, over BB's.",
  component: FontsEditor,
};
