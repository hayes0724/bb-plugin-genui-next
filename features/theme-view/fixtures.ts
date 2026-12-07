// Theme view fixtures: one `theme.status` answer per state the view must
// show. The same shapes the server produces (features/theme-sync/status.ts);
// rows.test.ts checks each against the schema. Browser-safe.
import type { ThemeStatus } from "../theme-sync/model";

const APPLIED_AT = Date.UTC(2026, 10, 30, 14, 32);

function status(overrides: Partial<ThemeStatus>): ThemeStatus {
  return {
    identity: null,
    themeId: null,
    kind: null,
    supplier: null,
    phase: "plain",
    assets: {},
    unsupported: [],
    dropped: [],
    retry: null,
    leaves: {},
    memory: { phase: "idle", observedThemeId: null, hold: null, lastRun: null },
    revision: 1,
    activationRev: 1,
    seq: 1,
    epoch: "e1",
    ...overrides,
  };
}

const ACME = { pluginId: "acme-themes", version: "1.2.0", status: "running" };

/** A built-in palette: no preset, the person's own settings and defaults. */
export const PLAIN: ThemeStatus = status({
  identity: "plain:default",
  themeId: "default",
  kind: "builtin",
  phase: "plain",
  revision: 4,
  seq: 9,
  leaves: {
    "background.enabled": { value: true, source: "default" },
    "background.glass": { value: 0.3, source: "base", base: 0.3 },
    "background.opacity": { value: 0.8, source: "base", base: 0.8, keptFrom: "acme-themes:plugin:acme-themes:rain" },
    "chat.codeChips": { value: true, source: "default" },
    "genui.style.density": { value: "comfortable", source: "default" },
  },
});

/** A preset applied, with one edit over it and one personal choice. */
export const EDITED: ThemeStatus = status({
  identity: "acme-themes:plugin:acme-themes:rain",
  themeId: "plugin:acme-themes:rain",
  kind: "plugin",
  supplier: ACME,
  phase: "applied",
  appliedAt: APPLIED_AT,
  digest: "sha256:" + "a".repeat(64),
  revision: 12,
  activationRev: 10,
  seq: 30,
  leaves: {
    "background.enabled": { value: true, source: "preset", preset: true },
    "background.glass": { value: 0.2, source: "edit", preset: 0.5, edit: 0.2 },
    "background.opacity": { value: 1, source: "default" },
    "background.fit": { value: "contain", source: "edit", edit: "contain" },
    "chat.codeChips": { value: false, source: "preset", preset: false },
    "genui.style.density": { value: "compact", source: "preset", preset: "compact" },
    "genui.libraries": { value: ["core"], source: "base", base: ["core"], preset: ["core", "reports"] },
    "genui.components.core/card@1": { value: true, source: "edit", edit: true, preset: false },
  },
});

/** A new theme selected and its run in flight: the head still shows the previous activation. */
export const APPLYING: ThemeStatus = status({
  ...EDITED,
  identity: "acme-themes:plugin:acme-themes:dusk",
  themeId: "plugin:acme-themes:dusk",
  phase: "switching",
  memory: { phase: "running", observedThemeId: "plugin:acme-themes:dusk", hold: null, lastRun: { cause: "event:system:config-changed", followUp: false, identity: "acme-themes:plugin:acme-themes:dusk", at: APPLIED_AT } },
});

/** Applied, but the theme's background media could not be imported: that leaf shows its fallback. */
export const FALLBACK: ThemeStatus = status({
  identity: "acme-themes:plugin:acme-themes:rain",
  themeId: "plugin:acme-themes:rain",
  kind: "plugin",
  supplier: ACME,
  phase: "applied",
  appliedAt: APPLIED_AT,
  digest: "sha256:" + "b".repeat(64),
  revision: 13,
  activationRev: 13,
  seq: 31,
  assets: { clip: { outcome: "failed", requested: { name: "Rain", url: "https://example.com/rain.webm" } } },
  unsupported: ["chat.sparkles"],
  leaves: {
    "background.enabled": { value: true, source: "preset", preset: true },
    "background.glass": { value: 0.5, source: "preset", preset: 0.5 },
    "background.media": {
      value: null,
      source: "fallback",
      issue: "The theme's media could not be imported.",
      requested: { url: "https://example.com/rain.webm" },
    },
    "chat.codeChips": { value: true, source: "default" },
  },
});

export const THEME_FIXTURES = { PLAIN, EDITED, APPLYING, FALLBACK } as const;
