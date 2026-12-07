// A theme package's app entry: `export default themeApp()`. One settings
// section on the theme's settings page says whether the theme is in use, how
// its first install went, and what its palette's preset needs from GenUI
// Next. It shows deriveInstall's view (install-status.ts) and holds the words
// for its keys. It never selects a palette itself: Open Appearance is where
// the person chooses, and Try again only re-reads the status.
//
// A selection made elsewhere (the CLI, another window, Appearance) re-reads
// the status on BB's own signal for it, so the open section follows without a
// reload or a focus. Every read takes a ticket, and only the newest ticket's
// answer or error is shown: a slower, older read can't overwrite a newer one.
import { definePluginApp, UrlLink, useBbNavigate, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";
import type { EngineKey, HistoryKey, InstallStatus, installStatusContract, PresetFeature } from "./install-status";

/** Where to get the engine. */
export const ENGINE_URL = "https://github.com/hayes0724/bb-plugin-genui-next";
/** A window focus re-reads at most this often. */
const FOCUS_REFETCH_MS = 2000;

export const HISTORY_TEXT: Record<HistoryKey, (status: InstallStatus) => string> = {
  "not-selected-on-install": () => "It wasn't selected when it was installed.",
  "never-selects": () => "This theme doesn't select itself.",
  installing: () => "Finishing the install…",
  interrupted: () => "The install was interrupted before it could select this theme.",
  "selected-on-install": () => "Selected when installed.",
  replaced: () => "Selected when installed; a different theme is now selected.",
  "kept-your-choice": () => "The theme settings changed while it installed, so the current selection was kept.",
  "too-slow": () => "The install took too long to select it.",
  unloaded: () => "It was turned off or removed while installing.",
  "other-install": () => "Another install of this theme was in progress.",
  "select-failed": (status) => `Selecting it failed: ${String(status.receipt?.message ?? "unknown error")}.`,
  "read-failed": () => "The current theme couldn't be read during install.",
  "bad-manifest": () => "Its install setting names a palette it doesn't have.",
};

const FEATURE_TEXT: Record<PresetFeature, string> = { background: "background", chat: "chat styling", fonts: "fonts", genui: "generative UI styling" };

/** "background", "background and chat styling", …; "preset" when the template can't tell what it sets. */
export function featureText(features: readonly PresetFeature[]): string {
  const words = features.map((feature) => FEATURE_TEXT[feature]);
  if (words.length === 0) return "preset";
  return words.length === 1 ? words[0]! : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/** "Sample's background": the palette the engine line is about, and what its preset supplies. */
const supplies = (status: InstallStatus) => `${paletteName(status, status.view.engine.palette ?? "")}'s ${featureText(status.view.engine.features)}`;

export const ENGINE_TEXT: Record<EngineKey, (status: InstallStatus) => string> = {
  // Without the engine there are no GenUI Next settings to keep: say that the colours need nothing more.
  "colours-only": (status) =>
    status.engine.state === "absent"
      ? `${paletteName(status, status.view.engine.palette ?? "")} applies its BB colours without GenUI Next.`
      : `Choosing ${paletteName(status, status.view.engine.palette ?? "")} applies its BB colours and keeps your current background and other GenUI Next settings.`,
  "needs-engine": (status) => `Install GenUI Next to use ${supplies(status)}.`,
  "engine-off": (status) => `GenUI Next is turned off. Turn it on to use ${supplies(status)}.`,
  "engine-down": (status) => `GenUI Next isn't running (${status.engine.status ?? "unknown"}), so it can't use ${supplies(status)} yet.`,
  "engine-check": (status) => `GenUI Next → Theme shows whether ${supplies(status)} applied.`,
  "engine-ready": (status) => `GenUI Next can use ${supplies(status)} once it's selected.`,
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
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const [status, setStatus] = useState<InstallStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const lastRead = useRef(0);

  // Reads status only; nothing here changes the theme.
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
    const reread = () => void read();
    // Subscribed before the first read, so nothing between the two is missed.
    const unsubscribe = [
      // BB sends every system frame as system:changed, a selection's config
      // frame included (system:config-changed is that frame again, filtered):
      // one read per frame.
      sdk.subscribe({ event: "system:changed", callback: reread }),
      // Frames reach the section only once the socket is open, and none sent
      // while it was down are replayed: re-read on every connect, the first
      // one included. "connecting" says nothing about the status.
      sdk.subscribe({ event: "realtime:connection", callback: (event) => event.state === "connected" && reread() }),
    ];
    void read();
    const onFocus = () => {
      if (Date.now() - lastRead.current >= FOCUS_REFETCH_MS) void read();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      for (const stop of unsubscribe) stop();
      // A read still in flight answers nothing.
      latest.current += 1;
    };
  }, [read, sdk]);

  // A pending attempt is re-read once, when it is surely over.
  const refetchAt = status?.view.refetchAt ?? null;
  useEffect(() => {
    if (refetchAt === null) return;
    const timer = setTimeout(() => void read(), Math.max(0, refetchAt - Date.now()));
    return () => clearTimeout(timer);
  }, [refetchAt, read]);

  const openAppearance = (
    <button type="button" className={BUTTON} onClick={() => navigate.experimental_toSettings({ section: "appearance" })}>
      Open Appearance
    </button>
  );
  const tryAgain = (
    <button type="button" className={BUTTON} onClick={() => void read()}>
      Try again
    </button>
  );

  if (error !== null && status === null) {
    return (
      <div className="flex flex-col gap-2 text-sm">
        <p role="alert" className="text-destructive">
          This theme's status couldn't be read: {error}
        </p>
        <p className="text-muted-foreground">You can still choose its palettes in Appearance.</p>
        <div className="flex gap-2">
          {tryAgain}
          {openAppearance}
        </div>
      </div>
    );
  }
  if (status === null) return <p className="text-sm text-muted-foreground">Reading this theme's status…</p>;

  const { view } = status;
  return (
    <div className="flex flex-col gap-3 text-sm" data-gnx-theme-install={view.state}>
      {error !== null && (
        <div className="flex flex-col gap-2">
          <p role="alert" className="text-xs text-destructive">
            Couldn't refresh this theme's status: {error}. Showing the last known status.
          </p>
          <div>{tryAgain}</div>
        </div>
      )}
      <div className="flex flex-col gap-1">
        <p role="status" className="font-medium text-foreground">
          {error !== null && "Last known: "}
          {stateText(status)}
        </p>
        {view.history !== null && <p className="text-muted-foreground">{HISTORY_TEXT[view.history](status)}</p>}
        {view.action !== null && (
          <div className="flex flex-col items-start gap-1">
            <p className="text-muted-foreground">Choose {paletteName(status, view.action.palette)} in Appearance.</p>
            {openAppearance}
          </div>
        )}
      </div>
      <div className="flex flex-col gap-1">
        <p className="text-muted-foreground">{ENGINE_TEXT[view.engine.key](status)}</p>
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
    </div>
  );
}

export function themeApp() {
  return definePluginApp((app) => {
    app.slots.settingsSection({
      id: "install",
      title: "Theme",
      description: "Whether this theme is in use, how its install went, and what its presets need from GenUI Next.",
      component: InstallSection,
    });
  });
}
