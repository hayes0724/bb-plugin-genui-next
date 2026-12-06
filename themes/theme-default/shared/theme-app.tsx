// A theme package's app entry: `export default themeApp()`. One settings
// section on the theme's settings page says whether the theme is in use, how
// its first install went, and what GenUI Next adds. It shows deriveInstall's
// view (install-status.ts) and holds the words for its keys. It never selects
// a palette itself: the Use action opens Appearance, where the person chooses.
import { definePluginApp, UrlLink, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";
import type { EngineKey, HistoryKey, InstallStatus, installStatusContract } from "./install-status";

/** Where to get the engine. */
export const ENGINE_URL = "https://github.com/hayes0724/genui-next";
/** A window focus re-reads at most this often. */
const FOCUS_REFETCH_MS = 2000;

export const HISTORY_TEXT: Record<HistoryKey, (status: InstallStatus) => string> = {
  "not-selected-on-install": () => "It wasn't selected when it was installed.",
  "never-selects": () => "This theme doesn't select itself. Choose it in Appearance.",
  installing: () => "Finishing the install…",
  interrupted: () => "The install was interrupted before it could select this theme.",
  "selected-on-install": () => "Selected when installed.",
  replaced: () => "Selected when installed; you've since chosen another theme.",
  "kept-your-choice": () => "Your settings changed while it installed, so your choice was kept.",
  "too-slow": () => "The install took too long to select it.",
  unloaded: () => "It was turned off or removed while installing.",
  "other-install": () => "Another install of this theme was in progress.",
  "select-failed": (status) => `Selecting it failed: ${String(status.receipt?.message ?? "unknown error")}.`,
  "read-failed": () => "The current theme couldn't be read during install.",
  "bad-manifest": () => "Its install setting names a palette it doesn't have.",
};

export const ENGINE_TEXT: Record<EngineKey, (status: InstallStatus) => string> = {
  "colours-only": () => "Colours only. Install GenUI Next for this theme's background, fonts and chat styling.",
  "colours-only-if-selected": () => "Selecting it gives BB colours only. Install GenUI Next for its background, fonts and chat styling.",
  "engine-off": () => "GenUI Next is turned off, so only colours apply.",
  "engine-off-if-selected": () => "GenUI Next is turned off, so selecting it would give colours only.",
  "engine-down": (status) => `GenUI Next isn't running (${status.engine.status ?? "unknown"}). Colours apply; the rest follows when it starts.`,
  "engine-down-if-selected": (status) => `GenUI Next isn't running (${status.engine.status ?? "unknown"}).`,
  "engine-applies": () => "GenUI Next applies this theme's full look. Its Theme view shows progress and problems.",
  "engine-will-apply": () => "GenUI Next will apply its full look when you select one of its palettes.",
};

const paletteName = (status: InstallStatus, id: string) => status.palettes.find((palette) => palette.id === id)?.name ?? id;

/** The headline for the view's state. */
export function stateText(status: InstallStatus): string {
  if (status.view.state === "in-use") {
    const prefix = status.selection.themeId.split(":").slice(0, 2).join(":") + ":";
    return `In use: ${paletteName(status, status.selection.themeId.slice(prefix.length))}.`;
  }
  return status.view.state === "pending" ? "Not in use yet." : "Not in use.";
}

const BUTTON =
  "inline-flex h-8 cursor-pointer items-center justify-center rounded-md border border-input bg-transparent px-3 text-xs font-medium hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

export function InstallSection() {
  const rpc = useRpc<typeof installStatusContract>();
  const navigate = useBbNavigate();
  const [status, setStatus] = useState<InstallStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const lastRead = useRef(0);

  const read = useCallback(async () => {
    const ticket = (latest.current += 1);
    lastRead.current = Date.now();
    try {
      const answer = await rpc.call("install.status", {});
      if (ticket !== latest.current) return;
      setStatus(answer);
      setError(null);
    } catch (caught) {
      if (ticket !== latest.current) return;
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [rpc]);

  useEffect(() => {
    void read();
    const onFocus = () => {
      if (Date.now() - lastRead.current >= FOCUS_REFETCH_MS) void read();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [read]);

  // A pending attempt is re-read once, when it is surely over.
  const refetchAt = status?.view.refetchAt ?? null;
  useEffect(() => {
    if (refetchAt === null) return;
    const timer = setTimeout(() => void read(), Math.max(0, refetchAt - Date.now()));
    return () => clearTimeout(timer);
  }, [refetchAt, read]);

  if (error !== null && status === null) {
    return (
      <p role="alert" className="text-sm text-destructive">
        This theme's status couldn't be read: {error}
      </p>
    );
  }
  if (status === null) return <p className="text-sm text-muted-foreground">Reading this theme's status…</p>;

  const { view } = status;
  return (
    <div className="flex flex-col gap-3 text-sm" data-gnx-theme-install={view.state}>
      <div className="flex flex-col gap-1">
        <p role="status" className="font-medium text-foreground">
          {stateText(status)}
        </p>
        {view.history !== null && <p className="text-muted-foreground">{HISTORY_TEXT[view.history](status)}</p>}
        {view.action !== null && (
          <div>
            <button type="button" className={BUTTON} onClick={() => navigate.experimental_toSettings({ section: "appearance" })}>
              Use {paletteName(status, view.action.palette)} in Appearance
            </button>
          </div>
        )}
      </div>
      <div className="flex flex-col gap-1">
        <p className="text-muted-foreground">{ENGINE_TEXT[view.engine.key as EngineKey](status)}</p>
        {view.engine.action === "get-engine" && (
          <div>
            <UrlLink href={ENGINE_URL} className="text-xs font-medium text-primary underline-offset-4 hover:underline">
              Get GenUI Next
            </UrlLink>
          </div>
        )}
        {view.engine.action === "open-plugins" && (
          <div>
            <button type="button" className={BUTTON} onClick={() => navigate.experimental_toSettings({ section: "plugins" })}>
              Open plugins
            </button>
          </div>
        )}
      </div>
      {error !== null && (
        <p role="alert" className="text-xs text-destructive">
          The last refresh failed: {error}
        </p>
      )}
    </div>
  );
}

export function themeApp() {
  return definePluginApp((app) => {
    app.slots.settingsSection({
      id: "install",
      title: "Theme",
      description: "Whether this theme is in use, how its install went, and what GenUI Next adds.",
      component: InstallSection,
    });
  });
}
