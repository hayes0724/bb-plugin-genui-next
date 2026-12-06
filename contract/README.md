# Settings contract

The JSON files here are generated from the settings registry
(`features/settings.ts`) by `npm run contract`. Do not edit them by hand: `npm
test` regenerates them in memory and fails when a committed file differs, so a
changed descriptor cannot ship with stale files. This README is the only
hand-written file.

| File | What it is |
| --- | --- |
| `preset.schema.json` | JSON Schema (draft 2020-12) for a version 2 preset: `version`, `themeId` and the sparse `settings` object, with every leaf's type, bounds or choices, title and default. Strict: unknown keys fail. |
| `settings.json` | The inventory: every leaf with its path, owner, kind, label, scope, consuming surface, owning editor, default, bounds or choices, and the CLI command that sets it. |
| `fixtures/round-trip.json` | A valid preset that sets every leaf to a non-default value. |
| `fixtures/invalid.json` | One preset per value each leaf must refuse, with the leaf's path. |

A theme package vendors these files and checks its preset against
`preset.schema.json` in its own CI. A validator built from the vendored schema
must accept `fixtures/round-trip.json` and refuse every preset in
`fixtures/invalid.json`.

The top-level asset declarations (`clip` for the background and `fonts`) are
not in this version of the contract yet, so the strict schema refuses them.
