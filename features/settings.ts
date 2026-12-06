// The settings registry: every feature's leaf descriptors, in display order.
// The preset validator, the author schema and the vendored files under
// contract/ are generated from this list (features/contract/contract.ts).
//
// Shared by the server and the app bundle, so each entry comes from a
// feature's browser-safe model module, never from its server module. Adding a
// feature's settings is one import and one entry here, plus its round-trip
// fixture in features/settings.fixtures.ts; then run `npm run contract`.
//
// presetAssets lists the top-level asset declarations a preset may carry
// beside its settings; each belongs to a registered group's owner.
import type { PresetAsset } from "./contract/contract";
import type { AnySettingsGroup } from "./contract/descriptor";
import { backgroundSettings } from "./background/model";
import { backgroundClip } from "./background/preset";

export const settingsGroups: readonly AnySettingsGroup[] = [backgroundSettings];

export const presetAssets: readonly PresetAsset[] = [backgroundClip];
