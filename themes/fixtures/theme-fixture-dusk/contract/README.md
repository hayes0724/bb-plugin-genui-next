# Settings contract

The JSON files here are generated from the settings registry
(`features/settings.ts`) by `npm run contract`. Do not edit them by hand: `npm
test` regenerates them in memory and fails when a committed file differs, so a
changed descriptor cannot ship with stale files. This README is the only
hand-written file.

| File | What it is |
| --- | --- |
| `preset.schema.json` | JSON Schema (draft 2020-12) for a version 2 preset: `version`, `themeId` (the theme's local id in its package manifest), the sparse `settings` object with every leaf's type, bounds or choices, title and default, and the top-level asset declarations. Strict: unknown keys fail. |
| `preset-envelope.schema.json` | JSON Schema for a theme's answer to `preset.get`: `{envelopeVersion: 1, themeId, status}` with `status` `ok` (and the preset, whose `themeId` must match), `none`, or `unavailable` (with a stable lower snake case `reason`, and optionally the dotted `path` at fault and a `message`). |
| `settings.json` | The inventory: every leaf with its path, owner, kind, label, scope, consuming surface, owning editor, default, bounds or choices, and the CLI command that sets it; and every asset declaration with its owner. |
| `fixtures/round-trip.json` | A valid preset that sets every leaf to a non-default value and every asset declaration to an example. |
| `fixtures/invalid.json` | One preset per value each leaf or asset declaration must refuse, with its path. |
| `packs-envelope.schema.json` | JSON Schema for a plugin's answer to `packs.get`, the call through which another plugin offers declarative component packs: `{envelopeVersion: 1, status}` with `status` `ok` (and `packs`, 1 to 16 packs, each against the full pack format), `none`, or `unavailable` (with a stable lower snake case `reason` and optionally a `message`). |
| `fixtures/packs-ok.json` | A valid `ok` answer with one small pack. |
| `fixtures/packs-invalid.json` | Answers the reader refuses, each with the path at fault. |

`settings.genui` holds generative UI: `libraries` (the complete list of
component libraries to turn on), `components` and `bindings` (records keyed
by the whole contract ID, such as `acme.reports/table@1`), the five `style`
settings and `componentStyle` (per contract ID, an object of style settings).
Libraries, components and bindings are suggestions: a person's own choice
outranks them, and an ID that is not installed waits for a pack that brings
it.

A theme package vendors these files and checks its preset against
`preset.schema.json` in its own CI. A validator built from the vendored schema
must accept `fixtures/round-trip.json` and refuse every preset in
`fixtures/invalid.json`.

A theme id is BB's manifest form: a letter or digit, then letters, digits,
`.`, `_` or `-`, at most 64 characters. Never the full
`plugin:<pluginId>:<id>` form.

Asset declarations sit at the top level beside `settings`. Omitted, an asset
inherits; `null` clears it. This version declares `clip`, the background's
media: a `name` and exactly one of `file` (`./`-relative inside the theme
package, no `.` or `..` segments) or `url` (http or https). Font declarations
(`fonts`) are not in this version yet, so the strict schema refuses them.

## packs.get

A plugin that offers component packs registers the server RPC `packs.get`.
GenUI Next calls it only when a person imports from that plugin, with
`{format: 1}`, the pack format it reads: in Settings (Add library…, from an
installed plugin), or with `bb genui-next genui library import --provider
<pluginId>`. Settings lists only plugins whose `packs.get` is registered
discoverable (`bb.rpc.register(contract, handlers, {experimental_discoverable:
true})`); the CLI calls any plugin ID. A plugin that does not serve that
format answers `unavailable` with reason `unsupported_format`.

What the JSON Schema cannot say is checked when the packs are imported, and
refuses the whole import:

- a pack is at most 1 MiB and a component descriptor at most 64 KiB, measured
  as UTF-8 JSON after validation;
- aliases and contract IDs are unique across everything installed, and an
  alias never moves to another contract;
- dependencies are installed and acyclic, native renderer keys ship with the
  engine, and examples validate against their component;
- an update raises the pack's `revision` and keeps every contract compatible.

A provider may not ship the local `custom` pack. A re-import is matched by
content digest only: nothing records which plugin brought a pack.
