// A theme package's whole server entry: `export default themeServer({...})`.
// It registers, in the factory and in this order, the preset server
// (preset.get), the read-only install.status, and the guarded first-install
// hook. Everything registers synchronously, so preset.get already answers
// when the hook selects the palette and the engine fetches its preset.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerFirstInstall } from "./install-hook";
import { registerInstallStatus, usablePresets } from "./install-status";
import { registerPresetServer, type PresetServerOptions } from "./preset-server";

export function themeServer(options: PresetServerOptions): (bb: BbPluginApi) => void {
  return (bb) => {
    registerPresetServer(bb, options);
    registerInstallStatus(bb, { manifest: options.manifest, presets: usablePresets(options) });
    registerFirstInstall(bb, { manifest: options.manifest });
  };
}
