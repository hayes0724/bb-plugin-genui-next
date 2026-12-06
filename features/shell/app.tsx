// The settings shell, app side: the plugin's one settings section, hosting
// every feature's detail view (features/app.ts lists them, Theme first).
import type { PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import type { DetailView } from "./context";
import { SettingsShell } from "./shell";

export const SETTINGS_SECTION_ID = "genui-next";

export function registerSettingsShell(views: readonly DetailView[]): (app: PluginAppBuilder) => void {
  function GenuiNextSettings() {
    return <SettingsShell views={views} />;
  }
  return (app) => app.slots.settingsSection({ id: SETTINGS_SECTION_ID, component: GenuiNextSettings });
}
