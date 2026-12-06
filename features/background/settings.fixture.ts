// Test-only: the background's settings round-trip fixture.
import { defineSettingsFixture } from "../contract/round-trip";
import { backgroundSettings, type Snapshot } from "./model";

export const backgroundFixture = defineSettingsFixture({
  group: backgroundSettings,
  samples: {
    enabled: false,
    scope: "new-thread",
    halfOnNewThread: true,
    opacity: 0.4,
    glass: 0.5,
    fit: "contain",
    pauseOnBlur: false,
  },
  read: async (host) => ((await host.harness.behavior.callRpc("background.get", undefined)) as Snapshot).settings,
  readCli: async (host) => {
    const result = await host.harness.behavior.runCli(["background", "status", "--json"]);
    return (JSON.parse(result.stdout) as { settings: Snapshot["settings"] }).settings;
  },
  apply: async (host, patch) => {
    await host.harness.behavior.callRpc("background.updateSettings", patch);
  },
});
