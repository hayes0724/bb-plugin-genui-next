// The app-side feature registry; see features/server.ts for why it is separate.
// Root `app.tsx` loops over the array in order.
//
// settingsViews lists the detail views of the plugin's one settings section
// (features/shell), Theme first. A view's id is the `editor` its settings
// groups name, so a Theme row opens the view that edits it. Adding a
// feature's settings is one entry here.
import type { PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import { backgroundView, registerBackgroundApp } from "./background/app";
import { chatView, registerChatApp } from "./chat/app";
import { fontsView, registerFontsApp } from "./fonts/app";
import { genuiView, registerGenuiApp } from "./genui/app";
import { registerSettingsShell } from "./shell/app";
import type { DetailView } from "./shell/context";
import { themeView } from "./theme-view/app";

export type AppFeature = (app: PluginAppBuilder) => void;

export const settingsViews: readonly DetailView[] = [themeView, backgroundView, chatView, fontsView, genuiView];

export const appFeatures: readonly AppFeature[] = [registerBackgroundApp, registerChatApp, registerFontsApp, registerGenuiApp, registerSettingsShell(settingsViews)];

/**
 * One detail view shaped like a settings section registration, for tests
 * that render a feature's editor on its own.
 */
export function detailSection(id: string): { id: string; title: string; description?: string; component: DetailView["component"] } | undefined {
  const view = settingsViews.find((candidate) => candidate.id === id);
  return view === undefined ? undefined : { id: view.id, title: view.label, ...(view.description === undefined ? {} : { description: view.description }), component: view.component };
}
