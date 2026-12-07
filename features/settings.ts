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
//
// presetSections lists settings a preset may carry that have no editor leaf
// yet, including families of one path per ID. The appearance store registers
// the same paths (features/appearance/paths.ts), so the store and the preset
// contract resolve every path through one lookup.
//
// presetContract bundles the three. Every reader of a preset (the envelope
// reader, the digest) takes it whole, so none can leave the sections out.
import type { PresetAsset, PresetSection } from "./contract/contract";
import type { PresetContract } from "./contract/envelope";
import type { AnySettingsGroup } from "./contract/descriptor";
import { backgroundSettings } from "./background/model";
import { backgroundClip } from "./background/preset";
import { chatSettings } from "./chat/model";
import { fontsSettings } from "./fonts/model";
import { fontsAsset } from "./fonts/preset";
import { genuiSection } from "./genui/paths";

export const settingsGroups: readonly AnySettingsGroup[] = [backgroundSettings, chatSettings, fontsSettings];

export const presetAssets: readonly PresetAsset[] = [backgroundClip, fontsAsset];

export const presetSections: readonly PresetSection[] = [genuiSection];

export const presetContract: PresetContract = { groups: settingsGroups, assets: presetAssets, sections: presetSections };
