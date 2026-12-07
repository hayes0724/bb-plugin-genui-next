// Test-only: one round-trip fixture per entry in features/settings.ts. The
// settings tests fail while a registered group has none, and the vendored
// round-trip preset under contract/ is built from these samples.
import type { SettingsFixture } from "./contract/round-trip";
import { backgroundFixture } from "./background/settings.fixture";
import { chatFixture } from "./chat/settings.fixture";
import { fontsFixture } from "./fonts/settings.fixture";

export const settingsFixtures: readonly SettingsFixture[] = [backgroundFixture, chatFixture, fontsFixture];
