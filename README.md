# GenUI Next

A BB plugin for UI customizations. Each customization is a feature with its own
view in the plugin's settings area and `bb genui-next <feature>` commands. One feature ships
today:

- **Background**: a muted, looping video or a still image behind the New
  thread screen and behind each thread's timeline. The reading column stays
  readable, the media shows in the margins, and the sidebar, top bar, and right
  panel stay solid.

More features are planned: a chat restyle, fonts, theme presets that set up the
plugin from a theme, and generative UI blocks in replies. See
[PLUGIN_OVERVIEW.md](PLUGIN_OVERVIEW.md).

## Quick start

```
bb plugin install https://github.com/hayes0724/bb-plugin-genui-next --yes
bb genui-next background add https://motionbgs.com/media/2062/cyberpunk-night-city.960x540.mp4
```

Within a few seconds the clip plays behind every thread and the New thread
screen. Manage the library and every setting under Settings → Installed plugins
→ GenUI Next → Background, or with `bb genui-next background …` (see
`skills/genui-next/SKILL.md` for every command and setting). The clip is linked
by URL as an example; the plugin downloads it to your BB server and never
redistributes it.

## Feature modules

Every customization is a feature under `features/<name>/`. A feature exports

- `registerXServer(bb)` from `features/<name>/server.ts`: its storage, RPC
  methods, HTTP routes, and CLI commands. It returns `{ commands }`.
- `registerXApp(app)` from `features/<name>/app.tsx`: its overlay and any
  other slots, and its settings detail view (a `DetailView`), if it has one.

The bundler needs static imports, so each feature is listed explicitly in two
small registries: `features/server.ts` holds `serverFeatures` and
`features/app.ts` holds `appFeatures`. The root `server.ts` and `app.tsx` loop
over them in order. To add a feature, create its module and add one import and
one entry to each registry it takes part in.

The registries are separate on purpose. The browser bundle must never reach a
module that imports Node builtins, and esbuild resolves every import before it
can drop an unused one, so a single file holding both lists would pull each
feature's server code into `dist/app.js` and fail the build.

The plugin registers one settings section, the settings area
(`features/shell/`): Theme first, then one detail view per feature, listed in
`settingsViews` in `features/app.ts`. A view's id is the `editor` its
settings groups name, so a Theme row opens the view that edits it; adding a
feature's settings is one entry there. A feature may also return optional
preset hooks (defined with the theme feature) so the theme feature can apply,
reset and read it.

### Settings descriptors and the contract

A feature declares each appearance setting it owns as a leaf descriptor in its
browser-safe model module, with `defineSettings` and the `booleanLeaf`,
`choiceLeaf` and `numberLeaf` builders from `features/contract/descriptor.ts`.
A leaf has a typed value, a default, its owner (the feature), a scope (always
`app`: every appearance choice is app-wide), the surface it changes, the
detail view that edits it, and the label, hint and choice labels that
section shows. The background's leaves are `backgroundSettings` in
`features/background/model.ts`; its storage schema, defaults, the CLI's
parsing of `background set` and the editor's labels and slider bounds all come
from them.

`features/settings.ts` lists every feature's group in `settingsGroups`, a third
registry next to the server and app ones. It must stay safe to import from both
bundles, so its entries come from model modules only.
`features/contract/contract.ts` derives from it the engine's strict preset
validator, the author's JSON Schema and an inventory, and writes them with two
fixtures to `contract/` (see [contract/README.md](contract/README.md)).

`features/settings.test.tsx` checks every registered leaf on the whole plugin:
its default, refusal of invalid values from a preset, the settings RPC and the
CLI, a CLI write and an editor write that each survive a reload and read back
through another entry point, a preset round trip, that its editor control shows
the descriptor's label, hint, choices or bounds, and that a write changes the
surface it consumes while that surface is on screen. Each group needs a
round-trip fixture in `features/settings.fixtures.ts` (the background's is
`features/background/settings.fixture.ts`) with one non-default sample per leaf
and a surface table. The fixture renders the real consuming elements (for the
background, the overlay and backdrop over two BB panels with BB's reading and
footer columns and a theme's variables), and the table names, per leaf, each
consuming element by selector, what to read (a CSS property, presence, or a DOM
property such as a video's `paused`) and the value it shows at the default and
at the sample. Every reading goes through `readSurface` in
`features/contract/surface.ts`, which reads the consumer's computed style with
`var()` resolved, never a stored value, a variable's text, a marker attribute
or the generated CSS. The test mounts the surface once, checks the default,
writes the sample and checks it live, then disables each changed CSS reading's
rule and expects the surface to stop showing the sample. A leaf with no table
row, or whose readings are the same at the default and the sample, fails. Its
editor wraps each leaf's control in an element marked `data-gnx-leaf="<path>"`
that shows the label and, when the descriptor has a hint, shows it in an
element marked `data-gnx-leaf-hint`; the control is a checkbox for a boolean, a
radiogroup of choice labels for a choice, and a slider with the descriptor's
min, max and step for a number. The same test fails when the files under
`contract/` are stale.

To add settings to a feature: declare its group, add it to `settingsGroups`,
add its fixture to `settingsFixtures`, then run `npm run contract` and commit
the regenerated files.

### Presets from themes

A preset's top-level asset declarations sit beside `settings` and are listed
in `presetAssets` in `features/settings.ts`. Each is a `PresetAsset`: a strict
value schema with null included, its author JSON Schema, the files or URLs a
value names, an example and refused values. The background declares `clip` in
`features/background/preset.ts`: a name and exactly one of a `./`-relative
`file` inside the theme package or an http(s) `url`. Omitted, an asset
inherits; null clears it. A preset's `themeId` is the theme's local id in its
package manifest (BB's rule: a letter or digit, then letters, digits, `.`, `_`
or `-`, at most 64 characters), never the full `plugin:<pluginId>:<id>` form.

Settings a preset may carry that have no editor leaf yet are registered as
preset sections (`presetSections`, `PresetSection`): fixed paths and families
of one path per ID, each with its author JSON Schema, a sample and refused
values. Generative UI registers `genui` (`features/genui/paths.ts`). A family
is one record node in the preset's settings, keyed by the whole ID:
`settings.genui.components["acme.reports/table@1"]`. The validator, the author
schema, the conversion between values and presets, and the reader all place a
path through one lookup (`registryLookup`: `specFor` and `treeSegments`), the
same one the appearance store resolves with.

A theme answers `preset.get({themeId})` with an envelope,
`{envelopeVersion: 1, themeId, status}`, whose status is `ok` (with the preset),
`none`, or `unavailable` (with a stable `reason` and optionally a `path`). The
contract's `presetEnvelopeValidator` and `contract/preset-envelope.schema.json`
are its strict form.

| File | Job |
| --- | --- |
| `themes/shared/preset-server.ts` | The theme's side, a theme package's whole server: `presetServer({manifest, presets, contract})` registers a discoverable `preset.get` for every local id the manifest declares and checks presets against the vendored contract schemas, not engine code. Invalid data answers `unavailable` with the path at fault and never throws, so the theme still loads and its other palettes still answer. Presets are served as written. |
| `themes/fixtures/` | Test-only: two path-installable theme packages (`theme-fixture-dawn`, `theme-fixture-dusk`) with distinct palettes, opposite presets, plain and malformed variants, and original CC0 assets generated by `assets.ts` (see its README). |
| `features/contract/envelope.ts` | GenUI Next's side: `presetAnswerSchema` is the `callRpc` output schema, any JSON object with every field kept, so a malformed answer reaches the reader instead of making the call throw. `readPresetAnswer` turns an answer into `ok`, `none` or `unavailable` and never throws. `readPresetCall` also reads a failed call by its RPC error code (`CALL_FAILURES`): `no_preset_method` for a loaded theme without `preset.get` (treat as plain), `invalid_envelope` for an answer that broke the output contract, `call_refused`, or `supplier_unreachable` (not loaded, failed or timed out), the only one worth retrying. |
| `features/contract/digest.ts` | `presetDigest`: SHA-256 over the canonical JSON of the validated preset, the supplier's plugin id and version, and one identity per asset the preset names (`assetIdentity` of its bytes, or `failureIdentity` when its import failed before there were bytes). Server only. |
| `features/contract/examples/` | Test-only: hand-written valid and invalid presets, checked against the vendored schemas. |

`readPresetAnswer` is strict about what it knows and lenient about what it
does not. A theme id that differs from the one requested (in the envelope or
the preset), a bad value at a known path, or an unsupported envelope or preset
version makes the answer `unavailable`, with a stable reason and the path in
the answer. A path no leaf or declaration knows (another feature's owner, a
newer leaf, a key inside a clip) is listed in `unsupported`, and the supported
paths still apply. The result holds the leaves set by path, the assets set by
key, the normalized preset the digest hashes, and the received preset with its
unknown fields kept. A version 1 preset is read as its version 2 form, except
that a null clip means "no clip" there, so it is read as omitted. In version 2,
null clears the active media.

The digest changes when a leaf, an asset's location, the supplier's version or
the bytes behind an asset change, and not for reordered keys or a version 1
preset that reads the same as a version 2 one. Its canonical form is pinned by
a test, because a changed form would make every theme look changed once.

### Storage and migrations

Every feature's SQLite statements live in one ordered list,
`features/migrations.ts`, which the root `server.ts` runs once before any feature
registers. `bb.storage.migrate` records applied statements by index in one table
per plugin, so features cannot keep lists of their own: two lists would both
start at index 0. Append only; never edit, reorder, merge, or drop a statement.
Today the background owns indexes 0–5, the appearance store owns indexes
6–8 and genui owns index 9, and the background also owns indexes 10–13
(content hashes and staged theme imports) and indexes 14–17 (media bytes in
content-addressed chunks); fonts own indexes 18–21 (font files, faces and
staged imports); genui also owns indexes 22–23 (the agent policy and its
default row); the next free index is 24. The index
map at the top of `features/migrations.ts` and each feature's section header in
the list record the same, and a test keeps all three in step with the list. A
feature never calls `bb.storage.migrate` itself.

BB stores a hash of each statement's exact text and refuses to load the plugin
when a recorded statement changes, so even a whitespace edit to an old
statement breaks every installed database. `features/migrations.test.ts` keeps
indexes 0–5 byte for byte against a frozen copy and checks every entry with the
append-only rules in `features/migrations-harness.ts`. bb runs an entry with
`exec`, so the rules cover every statement in it, trigger bodies included:

- Each statement is a `CREATE TABLE`, `CREATE INDEX`, `CREATE TRIGGER`,
  `ALTER TABLE`, `DROP`, `INSERT`, `UPDATE` or `DELETE`; a trigger body holds
  only `INSERT`, `UPDATE`, `DELETE` or `SELECT`. Every object it creates or
  writes, and every table after `FROM`, `JOIN`, `INTO` or `REFERENCES`, starts
  with a feature name.
- A trigger runs later, on ordinary writes, so what it can lose is not
  visible when its migration runs. Every appended entry that creates one needs
  its index in `TRIGGER_MIGRATIONS` in `features/migrations.ts`, with a
  reviewed reason and the title of a test that fires it on the populated
  fixture and asserts what is kept. The cleanup trigger at index 5 shipped
  before this rule.
- Each appended entry runs on a scratch database that holds the populated
  fixture below. Whatever it changes in the schema must be feature-prefixed,
  and it must not drop a table or column, delete rows, move a row to another
  key or overwrite a stored value (filling NULLs, as a backfill does, is fine)
  unless its index is in `DESTRUCTIVE_MIGRATIONS` in `features/migrations.ts`
  with a reviewed reason and the title of a test that upgrades the fixture
  through it and asserts what is kept. Rows are matched by an identity read
  from SQLite's metadata (the primary key, or the hidden rowid when a key
  column may hold NULL), and every column is compared, integers losslessly
  and with their types. An appended table may not name a column `rowid`,
  `_rowid_`, `oid` or `__rowid`, or declare `INTEGER PRIMARY KEY DESC`, and a
  table with no unambiguous identity fails the guard.

`features/migrations-harness.ts` also seeds a fake host whose database ran
0–5 and holds two media entries with their bytes, an active id, non-default
settings and an open upload with two full chunks received and bytes still
outstanding. A new migration adds one upgrade test:

```ts
const host = await upgradeHost(await seedBaselineHost()); // reload onto MIGRATIONS, then expectSeedIntact
// then assert what the new migration added
```

`upgradeHost` loads the root plugin and runs `expectSeedIntact`: every seeded
row and its bytes (upload and chunks included), the RPC snapshot, and a ranged
media read, then the same again after a tour of ordinary writes over RPC
(an upload and its removal, selecting the active entry, a real rename of each
entry and back, a settings save) that checks every seeded field after every
call, expecting only the temporary name and the active entry to change. That
tour is the safety net for triggers: one that loses data on ordinary writes
fails there even when it has a reviewed entry. Only the preservation test of a
reviewed destructive migration passes `{ verify: false }` and asserts what it
keeps itself.

### Namespacing

All features share one plugin id, so every name that lives in a shared
namespace starts with the feature name:

- RPC methods: `background.get`, `background.updateSettings`, `appearance.get`,
  and so on.
- HTTP routes: `/background/media`, under `/api/v1/plugins/genui-next/http/`.
- Realtime channels: `background:changed`, `appearance:changed`.
- SQLite tables and triggers: `background_media`, `background_state`,
  `background_upload`, `background_upload_chunk`, `background_upload_cleanup`,
  `appearance_revision`, `appearance_head`.
- DOM attributes, classes and CSS variables: the `gnx` prefix, then the
  feature: `data-gnx-bg-host`, `.gnx-bg-layer`, `--gnx-bg-opacity`.
- Schedules: `expire-uploads` is the one exception today; prefix the next one.

A new feature must follow the same rule, or its methods will collide with the
next one added.

## CLI shape

A plugin has one CLI registration. `server.ts` registers `bb genui-next` once and
merges every feature's command map, where a key such as `"background status"`
becomes

```
bb genui-next <feature> <command> [options]
bb genui-next background status --json
```

Every command accepts `--json`. A feature contributes keys under its own name;
two features declaring the same key is a load error. Two root commands span
the features, both registered by the appearance feature
(`features/appearance/server.ts`): `bb genui-next status` runs each
`<feature> status` command and reads the appearance head before and after, so
the parts come from one revision (read again, up to three times, when a commit
lands in between; `coherent` says whether the last attempt held). `bb
genui-next reset` is the full appearance reset (see the appearance store).

## The appearance store

Every feature's appearance (the settings leaves, the selected background, the
generative UI selection and style, the component catalog reference) lives in
one store, `features/appearance/`, so one read sees all of it at one point and
every write goes through one boundary.

| File | Job |
| --- | --- |
| `features/appearance/store.ts` | Revisions, the head pointer, resolution, checked writes, preset publication. Server only. |
| `features/appearance/lookup.ts` | `specFor` and `treeSegments`: the one lookup from a path, fixed or in a family, to its schema, kind and place in a preset. Browser-safe. |
| `features/appearance/reset.ts` | The full appearance reset: its preview, its checked or blind apply, and `bb genui-next reset`. Server only. |
| `features/appearance/root-status.ts` | `bb genui-next status`: every feature's status at one appearance revision. Server only. |
| `features/appearance/paths.ts` | Every path a revision may hold: each registered leaf, the reference slots, and the preset sections' paths and families. |
| `features/appearance/model.ts` | The change signal, the basis and conflict shapes, the `appearance.get` view. Browser-safe. |
| `features/appearance/server.ts` | Starts the head on every server start; registers `appearance.get`. |
| `features/appearance/signal.ts` | Every feature's change channel in one list; `signalAll`, which a theme commit uses to reach every panel; and `signalFeature`, which a feature's own commit uses on its own channels, telling theme sync so its catch-up does not re-signal the others. |
| `features/theme-sync/commit.ts` | A reconciliation run's commit step: one store operation under its claim, then one signal on every channel. Server only. |

- **Revisions.** `appearance_revision` rows are immutable. Each holds three
  sparse layers mapping a path to a value: `base` (what the person set),
  `preset` (what a theme published) and `edits` (changes made under a theme).
  `appearance_head` is the only pointer to the current one. Old revisions are
  deleted after 50.
- **Paths and kinds.** A path is fixed or belongs to a family (one path per ID
  under a prefix, such as `genui.components.<id>`; the key is the whole rest of
  the path). A path is themed or personal. A personal path (generative UI's
  libraries, components and bindings) is always written to the base, even
  while a theme is active, is never seeded, and an entry for it in the edits
  layer is ignored and reported.
- **Resolution on read.** Per themed path: an edit (only while a theme is
  active), then the preset, then the base, then the leaf's default. Per
  personal path: the base, then the preset (the theme's suggestion), then the
  default. A family path that no layer holds has no value; its owner supplies
  the default. A value that no longer
  passes its schema falls through to the next layer and is reported. A reference
  to something deleted (a removed library entry) resolves to its plain fallback,
  `null`, and is reported; it is not rewritten, so removing an entry changes no
  layer.
- **What a theme names.** A path may give the preset layer its own schema
  (`presetSchema`), which `specFor` returns beside the person's `schema`, so
  the store's publish and resolution, the contract's validator and the preset
  reader all take it from the one lookup. The background's media is one: the person's layers name a
  library id, a theme's preset names content (a `sha256:` address) or a failure
  marker, never an id. A reference slot resolves its value (`slot.resolve`), so
  content resolves to the oldest library entry holding it, and a miss or a
  marker resolves to the plain fallback with what was requested.
- **Work under a claim.** `publishPreset` takes a `beforeCommit` hook that runs
  inside its transaction after the generation check, so what it writes (a theme
  clip becoming a library entry) commits with the revision or not at all, and
  records per-asset outcomes in the activation. `underClaim` runs work that no
  client sees (staging) in one transaction only while its claim is current.
- **The commits a theme makes.** Each goes through one helper that checks the
  claim's generation first (a superseded run writes nothing), clears a pending
  switch whenever it commits, and sets the activation revision whenever it
  retires edits:
  - *Publish.* A refresh of the same theme keeps every edit; a switch (another
    theme, a switch pending after A→B→A, or Reset to theme with `reapply`)
    retires the edits except those made after the claim. A refresh whose
    digest, asset outcomes and head match commits nothing at all: no revision,
    `seq`, apply time or signal. To learn the asset outcomes it runs the
    promoter once in a savepoint that is rolled back. An entry the head records
    as `promoted` compares as `reused`; the supplier's fingerprint is not
    compared.
  - *Failed activation.* Classified by the head's activation, not the claim.
    When it already names the theme (a refresh, or a return while a switch is
    pending) nothing commits and the snapshot and edits stay. Otherwise it
    commits as a switch with no preset: BB's colours plus the person's base,
    nothing folded. Edits made meanwhile go to its edits layer and survive the
    theme's later publish.
  - *Plain fold.* Every themed value that came from an edit or the preset, and
    every personal value that came from the preset (a suggestion), is written to
    the base as it resolved; a slot that fell back is written as `null`. Each
    folded path is marked changed by the fold, so an editor's stale write of it
    conflicts; a personal-only write skips the theme check, so this is what
    refuses it. Then the edits, preset and activation are cleared. The
    revision's cause records the theme, the plain palette and the personal
    paths it folded. With no activation it only clears a pending switch.
  - *Signal.* A commit that changed something is followed by `signalAll`, the
    commit's `{seq, epoch}` on every feature channel, since a theme changes
    leaves across features. A feature's own write (background, chat, fonts,
    generative UI) signals only its own channel and appearance
    (`signalFeature`). When it directly follows theme sync's last signal,
    theme sync counts every channel as current, so its catch-up (when a run
    ends, and on each poll tick) does not send the other panels a seq that
    changed nothing of theirs.
- **Writes.** One `BEGIN IMMEDIATE` transaction each. A write may carry the
  revision it was based on (`expected`); it is then refused whole if any path it
  writes changed after that revision, if a theme change retired the edits since,
  or if the server restarted since. A change of personal paths only skips the
  theme check, since a theme change never retires them. Without a basis a write
  is blind and the later commit wins: the CLI, the legacy RPC callers, a Use
  click and a reset are blind.
- **The full reset.** `bb genui-next reset` and `appearance.reset`
  (`features/appearance/reset.ts`, through the store's `resetAll`) remove the
  base and edits entries of every path whose spec says `reset: "clear"` (the
  default), and of any stored path no spec knows. Paths that say `"keep"` stay:
  generative UI's libraries, components and bindings (`SELECTION_RESET`), which
  decide what agents may call. The activation and its preset stay too, so the
  preset resolves at once with no fetch; inventories (libraries of media,
  fonts, packs) and project participation are not appearance paths and are not
  touched. A reset that changes something commits with cause `reset-all` and
  sets `activation_rev`, so an open Reset to theme review conflicts. The CLI
  previews by default and prints a preview token (`features/shared/preview-token.ts`,
  kind `reset`): `--expect TOKEN` applies it checked in the write's
  transaction (refused `conflict_epoch`, `conflict_path` when a cleared path
  changed after the basis, or `conflict_effect` when the theme moved or the
  digest of the cleared paths and the values after differs); `--yes` applies
  blind. `features/appearance/root.test.ts` walks every path and family and
  names the class each declares.
- **The catalog reference.** Each revision names the component catalog
  revision it was committed under (`catalog_rev`, set where revisions are
  written). A catalog change commits a revision with the same layers under the
  new catalog revision; it touches no path, so no checked write conflicts with
  it. A revision from before the column reads as catalog revision 1, and the
  first start rebases the head. Catalog revisions no kept revision names are
  deleted.
- **Commit order.** The head's `seq` moves on every commit a client can see,
  inventory changes included, and its `epoch` changes on every server start.
  Every answer carries both, read in the same transaction as its data, and every
  change is published after its commit on `background:changed` and
  `appearance:changed` with `{ seq, epoch }`. No-ops, conflicts and refusals
  publish nothing.
- **The durable base.** The first start after the upgrade seeds revision 1's
  base from what an existing install stored: each stored setting that still
  passes its schema, and the active entry. A fresh install gets an empty base,
  so every setting shows its default. Later starts never seed again;
  `features/migrations.test.ts` upgrades the populated database twice and
  reloads, checking the base, the selection, ranged reads and the revision
  through `appearance.get` and `background.get`, with no duplicated rows.
- **The legacy copy.** `background_state` is rewritten from the resolution on
  every commit, for older builds. New code reads it only at start: to seed the
  first revision, and to import once what an older build wrote there while
  downgraded. An older build writes its full settings, so a setting whose default
  changed between the two builds comes back as an explicit value.

## The background feature

| File | Job |
| --- | --- |
| `features/background/model.ts` | The settings descriptors, Zod schemas, limits, the error type. Shared by server and app. |
| `features/background/preset.ts` | The preset's `clip` asset declaration. Shared by server and app. |
| `features/background/settings.fixture.ts` | Test-only: the settings round-trip fixture. |
| `features/background/server.ts` | Storage (tables in `features/migrations.ts`), the RPC contract, the `/media` route, the CLI, the upload sweep. |
| `features/background/download.ts` | Server-side URL fetch: size cap while streaming, redirect limit, private-network guard. |
| `features/background/media.ts` | Magic-byte sniffing and the `Range` response. |
| `features/background/backdrop.ts` | The framework-free DOM controller and its CSS. No React, no SDK. |
| `features/background/app.tsx` | `BackgroundSync` (the overlay), the registration and the Background detail view. |
| `features/background/editor.tsx` | The Background detail view: library, add by URL, upload, controls. |
| `features/background/order.ts` | Which RPC answer the overlay and the editor show (commit order), and which signals need a re-read. |
| `features/background/legacy-copy.ts` | `background_state` as the appearance store's copy for older builds. |
| `features/background/content.ts` | What a theme's preset holds for the media: a content address, a failure marker, or null. Shared by server and app. |
| `features/background/stage.ts` | Staging a theme's clip under a claim: containment, guards, dedupe, quota. Server only. |
| `features/background/promote.ts` | Turning staged bytes into library entries inside a publish. Server only. |
| `features/background/content-store.ts` | Media bytes in content-addressed 2 MiB pieces, and every change to who holds them. Server only. |
| `features/background/hasher.ts` | Hashes entries stored without a hash and moves older entries' bytes into pieces, after start. Server only. |

How it works, in the parts that are easy to get wrong:

- **Native media, nothing per frame.** The layer holds one `<video>` or `<img>`.
  There is no canvas, no CSS `filter` on the media, and no per-frame JavaScript;
  the GPU decodes the video. A `MutationObserver` only inspects the nodes a
  mutation added and does nothing at all while no background is wanted.
- **Play policy.** A video plays only when the background is enabled, the page is
  visible, the window is focused (unless `pauseOnBlur` is off), and the OS does
  not ask for reduced motion. It is re-evaluated on every snapshot,
  `visibilitychange`, window `focus` and `blur`, and when the reduced-motion
  preference changes. A hidden window never decodes, whatever `pauseOnBlur` says.
- **One thread video.** Only the first `#thread-detail-timeline-panel` in
  document order gets a layer, so a split or side-chat view decodes one video.
  BB reuses the same panel element across thread switches, so the video keeps
  playing without a restart.
- **Panel markers.** A panel that carries a layer gets `data-gnx-bg-host`; the
  CSS keys on it, so a panel without a layer (a second one, scope `new-thread`, a
  disabled background) is stock BB. The settings reach the CSS as variables on
  that marker, because the reading column is not a descendant of the layer and
  could never inherit them.
- **Reading surface.** BB paints its reading column transparent, so the plugin
  fills it with `--background` (exactly, at `glass` 0, in light and dark) and a
  hairline ring. It also clears the footer's opaque wrapper and the gradient BB
  fades into it, and starts the thread layer below the top bar, which lives inside
  the panel and is only 92% opaque. `backdrop-filter` exists only while `glass`
  is above 0.
- **Answer order.** The overlay and the editor read the snapshot on mount, on a
  `background:changed` for a commit they do not show yet, and on reconnect (the
  overlay also on focus), and the answers can arrive in any order. Every answer
  carries the `seq` and `epoch` it was read at. Within one epoch an answer is
  shown only if its `seq` is higher than the one shown, so a slow mount read
  cannot bring back an old clip, and a slow URL download that commits last is
  shown. Across a server restart (a new epoch) an answer is shown only for a
  request sent after the shown one was accepted. The editor's own changes answer
  with a snapshot and follow the same rule; no read follows them.
- **Editor saves.** A settings save carries the revision its control showed when
  the person started changing it. While a save is out, a newer value waits and
  goes out on the reply's revision, so a drag never conflicts with itself. If the
  setting changed elsewhere since (another window, the CLI, a theme switch, a
  restart), the save is refused whole and the control shows the current value
  with "Changed elsewhere, showing the current value". A save whose reply was
  lost but that committed is recognised by its own value and re-sent once.
- **Storage.** Media bytes live in the plugin database, never in the 256 KB
  key-value store, as 2 MiB pieces keyed by content address
  (`background_chunk`, `features/background/content-store.ts`). SQLite reads a
  whole BLOB whenever any part of it is read, so a range request reads only
  the pieces it covers: at most three for an open-ended range. Entries with
  the same bytes share one set of pieces, and a set goes when nothing holds it
  any more: a library entry, or a theme import staged under a claim.
  - Entries stored before this layout keep their bytes in their own column
    until the background hasher converts them, one entry at a time after
    start; they are served from that column meanwhile. A conversion that fails
    (a full disk) is logged and the entry keeps its column.
  - **Downgrade:** an older build cannot read a converted entry, so it shows no
    background for it. Nothing is lost; the entry plays again once this build
    is back. bb's own rollback after a failed update restores a database the
    older build can read.
- **Serving.** `GET` and `HEAD /api/v1/plugins/genui-next/http/background/media?id=<24 hex>`
  answers `200`, `206`, `416`, or `404`, with
  `Cache-Control: private, max-age=31536000, immutable`. An open-ended range
  (`bytes=a-`, what Chromium sends first) is cut to 4 MiB per response; the media
  element asks again for the rest.
- **Upload.** The local-auth HTTP layer requires JSON bodies, so a file travels as
  base64 chunks over RPC: `background.beginUpload`, then `background.appendChunk` for
  chunk `0..n`, then `background.finishUpload`. Chunk `i` covers bytes `[i × 2 MiB, …)`, so every chunk but the
  last must be exactly 2 MiB; that is how order is checked without extra state.
  An in-flight upload expires after 15 minutes and a schedule sweeps it. Appending
  writes one BLOB row per chunk; finish hashes them one at a time, checks their
  lengths, and moves them into the content store as they are. Deleting or
  expiring an upload also deletes its chunks. Upgrading drops unfinished uploads
  from the old layout; completed library entries are preserved.
- **Limits.** 64 MB per file, 32 entries, `video/mp4`, `video/webm`, `image/png`,
  `image/jpeg`, `image/webp`, decided from magic bytes.

### Theme imports

A theme's clip becomes a library entry in two steps, so an import a newer theme
change supersedes can never become the active background.

- **Content addresses.** Every library entry stores `content_hash`, the
  `assetIdentity` of its bytes, written with the bytes on upload and URL add.
  Entries from before the upgrade, or added by an older build after a
  downgrade, are hashed by a background service after the feature registers:
  one read per entry, then hashing in slices with a yield between them, so start
  never waits for it. Ids never change; the index is not unique, because a
  library may already hold the same bytes twice. A filled hash that changes what
  the active theme resolves to commits like any inventory change: `seq` moves,
  the legacy copy is rewritten, clients are told.
- **Staging** (`stageClip`) reads the clip and commits its bytes to the content
  store, held by a `background_stage` row under the run's claim, and nothing
  else: no library entry, no selection, no revision. A superseded run stores
  nothing.
  - A packaged `file` is read only if its canonical path (every symlink
    followed) is inside the supplier's canonical root, and the descriptor
    actually opened, read back through `/proc/self/fd`, is the same file. It is
    opened with `O_NOFOLLOW` and must be a regular file within 64 MB. Where
    `/proc` is absent (macOS), the path is resolved again after opening and
    must still be the checked path, and the opened descriptor's device and
    inode must match the file that path names. A directory swapped at the open
    is caught whether it is still in place or was undone afterwards, because
    the descriptor still names the outside file.
  - The bytes read must be exactly the file that was checked. A file that grows
    while it is read is refused as `too_large`; one that shrinks, or is
    rewritten in place (another size or modification time), as `unavailable`,
    so a Retry reads it again once it is stable. A rewrite in place that keeps
    both the size and the modification time, within the file system's timestamp
    granularity, is not detected.
  - A `url` goes through the same download guards as add by URL.
  - Both are sniffed from their bytes.
  - Content already in the library is only remembered; it needs neither bytes
    nor a slot. Before that check the run waits for the hasher to finish every
    entry of the same size, so an unhashed duplicate is still found.
  - Staged bytes have a quota per asset kind (`STAGE_QUOTA`: 128 MB for clips);
    older claims' bytes are dropped first. A source is remembered per supplier
    version (and, for a file, its size, modification time and inode), so A→B→A
    reads nothing twice; Retry and Reset to theme read again.
- **Promotion** (`promoteStaged`) runs only as a publish's `beforeCommit`. Content
  already in the library is reused at any count, the person's own uploads
  included. Staged bytes become an entry (with the theme as its `origin`) while
  there is room; the entry takes over the staged pieces, so nothing is copied. A full library or missing bytes leave the plain backdrop with
  the content requested, and Retry can try again. Nothing is evicted, and a
  promoted entry is ordinary inventory from then on.
- **Failures.** An import that fails before there are bytes (`escape`,
  `not_found`, `not_a_file`, `too_large`, `unsupported_type`, `invalid_url`,
  `blocked`, `unavailable`, `stage_full`) puts a failure marker in the preset:
  the plain backdrop with the source requested, never the person's own media.
  Its digest identity is the code plus a hash of the source, so a refresh that
  fails the same way keeps the digest, and a success changes it. The theme's
  other settings still apply.
- **Older builds** read only ids for the media, so under a theme they show the
  person's own selection; the content resolves again once this build is back.
  A promoted entry's `source` is `url` or `upload`, which older builds accept.

### Fragility

BB's markup is not a public API. The plugin depends on these hooks, all verified
against BB 0.48.0:

| Hook | Used for |
| --- | --- |
| `#root-compose-main-panel` | The New thread panel that gets a layer. |
| `#thread-detail-timeline-panel` | The thread panel that gets a layer (the first one only). |
| `.thread-scrollbar > div > .mx-auto` | The reading column. |
| `[data-scroll-footer] > .bg-background > .mx-auto` | The footer column; the wrapper is made transparent. |
| `[data-scroll-footer] [class*="bg-gradient"]` | BB's fade into the footer. |
| `[data-markdown-preview] table`, `.tableWrapper`, `[class*="overflow-x-auto"]` | Tables stay opaque. |
| `--bb-app-chrome-row-height` | Where the thread layer starts, below the top bar. |

A BB upgrade that changes them makes the background silently stop appearing, or
look slightly off at an edge. Nothing else breaks. Re-check the selectors in
`features/background/backdrop.ts` against the new markup.

## Theme sync

GenUI Next follows the palette chosen in BB's Appearance settings. When that
palette comes from a theme plugin that answers `preset.get`, the preset is
published into the appearance store's preset layer; edits made meanwhile are
kept as edits to that theme. A plain palette (BB's own, a custom file, or a
theme without presets) folds what the theme left behind into the base. The
plugin never changes the palette selection itself.

| File | Job |
| --- | --- |
| `features/theme-sync/observe.ts` | One observation: BB's theme, the theme catalog and, for a plugin palette, the plugin list. Classifies the selection, names its target and the supplier's fingerprint (`version\|updatedAt`). A failed or timed-out read skips the tick. |
| `features/theme-sync/decide.ts` | What an observation leads to: hold, idle, waiting for the supplier, not ready, run again after the current run, or run. Pure. |
| `features/theme-sync/run.ts` | One run under its claim: fetch through the shared `presetContract` (10 s), re-check the plugin list when the theme has no `preset.get`, stage assets, re-read the theme before committing, commit, signal. |
| `features/theme-sync/assets.ts` | The run's asset step: stages each clip a preset names and turns the outcome into its preset entry. |
| `features/theme-sync/commit.ts` | The commit step (see the appearance store above). |
| `features/theme-sync/service.ts` | The background service: wakes, the in-memory state, backoff, the hold timer and requests. |
| `features/theme-sync/status.ts`, `model.ts` | `theme.status` (and its `overrides` and `problems` filters) and the replies of the other `theme.*` RPCs. |
| `features/theme-sync/preview.ts` | `theme.preview`: what choosing a palette would resolve to, read from its preset through the run's own steps, without choosing it or writing anything. |
| `features/theme-sync/retry-scope.ts` | Which of the theme's asset ids a `theme retry <path>` names. A scoped retry reads only those again; the run keeps every other failed asset's last outcome (`held`), so their files are not read. |
| `features/theme-sync/schema-text.ts` | `theme schema`: the registry's settings inventory and the preset JSON Schema, from `presetContract`. |
| `features/theme-sync/server.ts` | Registers the `theme-sync` service, the RPCs and `bb genui-next theme …`. |

- **Wakes.** Startup, `system:config-changed` (a palette selection),
  `system:changed` (a supplier changed), a realtime reconnect, a 10 s poll,
  a retry timer, a request and a superseded run. Each wake takes a ticket, so
  an observation that finishes after a newer one is dropped. A wake during a
  run records what it saw and runs once more after it; requests merge.
- **Idle.** Nothing runs while the head already answers the observation: it
  claims the same target, no switch is pending, and the supplier's fingerprint
  is the one its last activation or check recorded. A failure that is not
  retried, or a retry already scheduled for the same target and fingerprint,
  also stays idle until something changes. Startup and requests always run.
  Re-enabling a supplier stays idle unless its fingerprint changed.
- **The hold.** BB names its default palette for a moment while a theme's
  plugin reloads or updates. While the supplier is away, a plain observation
  of the default does not fold; the theme is held until the supplier runs
  again (confirmed one poll later) or 60 s pass. Selecting another plugin
  palette ends the hold.
- **Not ready.** A plugin palette whose supplier is not listed, enabled and
  running is never fetched and never fails: the service waits for the supplier
  (`waiting_supplier` when the head already claims that palette).
- **Bounds.** Every wait in a run has a limit: `preset.get` and the host
  reads 10 s each, the asset step 120 s (a download may take 60 s). A
  timed-out re-check of the selection counts as moved, so nothing commits for
  the old theme.
- **Failures.** `supplier_unreachable` and `timeout` (the theme or its assets)
  are retried after 2, 4, 8, 16, 32 and then every 60 s. The count starts
  again for any other theme, a new build of the theme's plugin, a restart,
  `theme retry` or `theme reapply`. Other failures stay until something
  changes or `theme retry`. `internal` is an error in GenUI
  Next itself, not the theme's; it is retried only when nothing was
  committed. A failed activation keeps the previous preset only when the
  theme is the same one.
- **Signals.** Every commit the service makes goes through one guard that
  classifies errors and, when it ends, signals every panel if the head has
  moved past the last signal that went out. Each poll tick checks the same, so
  a signal that failed (the start signal included) goes out within 10 s.
- **State.** The service's memory (phase, hold, retry) is rebuilt by one run
  at startup; the start signal tells every panel to read again first. The
  store is the record: `theme status` shows the head and the memory apart.
- **What woke a run.** The memory's `lastRun` records the run the service
  last started: its `cause`, the palette (`identity`), when (`at`), and
  `followUp` when it ran after another run for the same palette, for the
  cause that asked for it (a request's cause wins over an event's). Causes:
  `event:system:config-changed` (BB's selection event),
  `event:system:changed` (its plugin change event), `poll`, `retry` (the
  backoff timer), `request:retry`, `request:reapply`, `startup`, `reconnect`
  and `superseded` (a second look after a run found the selection had
  moved). A wake that starts no run leaves it as it was; a restart starts
  with none until its startup run. `theme inherit` is an edit, not a run.

The commands are in the skill's Theme section
(`skills/genui-next/SKILL.md`).

### The Theme view and the settings area

Settings → Installed plugins → GenUI Next opens the settings area on Theme.
Background and Chat are the other views; a tab list switches them, and a
select labelled "Settings section" replaces it when the tabs do not fit the
width the area has.

| File | Job |
| --- | --- |
| `features/shell/shell.tsx` | The settings area: the tab list (one Tab stop; arrows, Home and End move and activate), the narrow picker, the view panel, opening a view at a setting and Back to Theme. |
| `features/shell/app.tsx`, `context.ts` | The one `settingsSection` registration, the `DetailView` type and what the area shares with its views. |
| `features/theme-view/rows.ts` | The view's model from `theme.status`: one row per path, grouped by feature in registry order, with the theme's value, the value in use, its source, filters with counts and the paths each reset scope sends. Browser-safe. |
| `features/theme-view/view.tsx` | The Theme view: header, filters, search, rows, resets, conflicts. |
| `features/theme-view/preview.tsx` | The local New thread, Chat and Component samples and their mode switch. |
| `features/theme-view/fixtures.ts` | Test-only: plain, applying, edited and fallback status answers. |

- **Rows.** Each row shows the theme's value (a dash where the preset omits
  it), the value in use and where that comes from: your edit, the theme, your
  setting, the default or a fallback. A fallback row's details show what was
  requested, what is in use and why. The colour row links to BB Appearance,
  which owns the palette; the view never writes it. Below 40rem of the
  view's own width (a narrow window, 200% zoom, BB's rail open: a container
  query, apart from the tab/picker switch) each setting stacks: its name,
  its values with their labels, then its actions on a line of their own.
- **Problems.** Settings the theme sent that this version does not support,
  or that it dropped as invalid, are listed under All and Needs attention,
  and search finds them by path or message. "No settings match" shows only
  when neither a row nor a problem does.
- **Resets.** Use theme value (one row), a group's Use theme values (its
  edits only; personal choices stay) and, without a preset, a group's reset
  to defaults are `theme.inherit` writes checked against the revision on
  screen. A setting changed elsewhere since is refused, and the view offers
  Keep current or Apply mine. Reset to theme names the palette and is
  `theme.reapply` with `expected`: the epoch, revision, palette and
  activation its confirmation showed. Confirm re-reads the status first
  (Confirm is disabled meanwhile, and Cancel or Escape then sends nothing)
  and asks again if the palette or the edits it would clear have changed.
  The server refuses a reset whose basis moved after that, as a `conflict`
  like `theme.inherit`'s: `epoch`; `activation` when the head claims another
  palette, the edits were retired since (a switch, a return, another reset)
  or the theme was published, failed or folded since; `leaf` for a themed
  setting written since. The view then asks again. An edit written after the
  reviewed revision while the reset runs is kept. The CLI's `theme reapply`
  sends no basis. A failed reset puts the confirmed value back and says why.
- **Focus.** A reset that takes its row out of the current filter moves focus
  to the next row shown, else the previous, else the filter. Edit opens the
  owning view at the setting's control; Back to Theme restores the filter,
  the open groups and the row.
- **Preview.** The samples use BB's colour variables and the settings in use.
  The mode switch puts BB's `light` or `dark` class on the sample alone, so
  the theme's palette for that mode shows there and nothing is saved. That
  needs the theme to declare both blocks, as the theme template requires; a
  palette with its colours only on `:root` previews BB's default light
  colours under Light on a dark page.

## The chat feature

| File | Job |
| --- | --- |
| `features/chat/model.ts` | The chat settings descriptors (the feature switch and one switch per part) and the RPC schemas. Shared by server and app. |
| `features/chat/server.ts` | The RPC contract (`chat.get`, `chat.updateSettings`, `chat.reset`) and the `bb genui-next chat` CLI, over the appearance store. |
| `features/chat/markers.ts` | The framework-free DOM controller: the root attribute, the stylesheet, one observer and the markers. No React, no SDK. |
| `features/chat/styles.ts` | The chat stylesheet. |
| `features/chat/app.tsx` | `ChatSync` (the overlay), the registration and the Chat detail view. |
| `features/chat/editor.tsx` | The Chat detail view: one checkbox per leaf, from the descriptors. |
| `features/chat/settings.fixture.ts` | Test-only: the settings round-trip fixture and its surface table. |
| `features/chat/LICENSE-beautiful-ui` | The MIT notice of Beautiful UI, whose look the chat parts port. |

How it works:

- **One schema.** A chat part exists only once it changes a BB element that
  exists, so the registry never holds a setting that does nothing. Adding a
  part is a leaf in `model.ts` (a `booleanLeaf`, or a `choiceLeaf` for a
  choice of looks), a `CHAT_MARKERS` row in `markers.ts`
  when it needs BB elements marked, its rule in `styles.ts`, and its rows in
  the surface table. Storage, RPC, the CLI, the editor and the contract follow
  from the descriptor. The settings live in the appearance store, so each
  change is one revision, published on `chat:changed` and `appearance:changed`
  after it commits.
- **Gating.** While at least one part shows, `<html>` carries `data-gnx-chat`
  with the tokens of the parts that show (`data-gnx-chat="promptBar codeChips"`), and
  every rule starts with `:root[data-gnx-chat~="<part>"]`. A choice part's
  value also goes on `<html>` as `data-gnx-chat-<part>`
  (`data-gnx-chat-tool-chips="outline"`) so its rules can tell the looks
  apart. A part shows nothing at its off value (`CHAT_PART_OFF` in
  `model.ts`): off for a switch, `plain` for `toolChips`, which is BB's own
  text, and `bb` for `loader`, which is BB's own icon. When nothing shows,
  because the feature is off or every part is, the attribute, the stylesheet,
  every marker and the observer are removed; turning a part back on adds them
  again.
- **Markers.** A rule cannot tell inline code from a code block without
  `:has()`, so the controller marks inline code with `data-gnx-chat-code`,
  and only in message bodies: BB's markdown renderer also draws file previews
  and plan-review cards, and those keep BB's look. One
  `MutationObserver` runs while any part shows; its callback only queues,
  and one animation frame marks everything queued, so a burst of rows or
  streaming costs one pass per frame at most. Added elements are scanned for
  every marker. A work row whose own marks may have changed (its id changed,
  a child changed inside it, or BB's shimmer came or went) has only its own
  marks re-read, from its id and header, never its subtree, so output
  streaming into a command costs the same whatever its length. A message row
  is never queued for its own text.
- **Work rows.** While a part that reads them shows (`WORK_PARTS` in
  `features/chat/markers.ts`: `workRows`, `treeLines`, `monoLabels`,
  `toolChips`, `loader`, `shimmer`, `unreadMarker`), the controller also marks each work
  row (a command, read, search, tool call, file change or delegated agent, and
  the summary row BB folds a run of them into) with its kind in
  `data-gnx-chat-work`, a delegated agent's rows with how many agents deep
  they are in `data-gnx-chat-nested`, and a row whose own header shows BB's
  running shimmer with `data-gnx-chat-running`. Inside the row it marks the
  header with the kind in `data-gnx-chat-step`, the element BB dims a
  finished header with in `data-gnx-chat-dim`, the detail in the header's
  title (after the verb) in `data-gnx-chat-label`, as `code` for a literal (a
  command, file, tool name or link) or `text` for a description, and a
  summary's list of steps with `data-gnx-chat-tree`. Code or text is read
  from BB's icon for the step (`data-icon`), never from its words: BB picks
  the icon from what it parsed, so "Listed files in features" has a folder
  and "Read styles.ts" a file. While a step runs, the span holding its icon
  and title carries `data-gnx-chat-icon` (the loader takes the icon's place)
  and its shining verb `data-gnx-chat-shine` (the shimmer's band). Each is
  found by walking a fixed path down from the row, never by a scan of its body. Only then does the observer
  watch attributes: a row's id, and class changes, of which only the shimmer
  coming or going is acted on (a string test, before any DOM walk). With no
  such part showing there are no work marks and no attribute is watched. A
  thread switch remounts
  BB's rows, and the next frame marks the new ones. Loaders and shimmer
  bands of one period move together without reading any animation: in the
  frame a step's icon holder gets `data-gnx-chat-icon`, it gets one custom
  property per period (`--gnx-chat-phase-650`, `-950`, `-1400`; the periods
  are `LOADER_PERIODS` in `features/chat/styles.ts`), a negative delay from the
  document timeline's time, which each animation's delay adds. A re-mark
  while the step streams writes nothing. A setting that restarts one
  period's animations (another loader period, the loader or the shimmer
  turned back on) rewrites that period on every running step, and a verb BB
  re-renders gets the shimmer's afresh. The properties go with the mark.
- **Unread marker.** When the row right after BB's unread divider is a step,
  the divider gets `data-gnx-chat-unread` and the span inside the step's
  header that holds its icon and title `data-gnx-chat-unread-step`;
  `unreadMarker` folds the divider away (it stays in the accessibility tree)
  and prints "New" after the label, inside the header, whose button keeps its
  full width. A message
  after the divider keeps BB's divider. Without `:has()`, the pair is
  re-checked only when a mutation touches a divider or the row next to one:
  a node added or removed right after a divider, a divider added or removed,
  an added subtree holding one (a thread switch), or a queued step whose
  previous sibling is one. A check reads the page's few dividers, never the
  timeline, and runs in the observer's callback rather than the next frame,
  so when BB moves its divider before a reply, the frame that paints the move
  already shows BB's own divider and the step without "New".
- **Look.** Each part's rule is ported from Beautiful UI (MIT,
  github.com/slev12397/beautiful-ui, commit `44a274e`; notice in
  `features/chat/LICENSE-beautiful-ui`) onto BB's theme variables only: no
  literal colours. Motion, when a part has any, runs only under
  `prefers-reduced-motion: no-preference`. `features/chat/styles.test.ts`
  checks the gating, the variables and the motion rule.

- **Banner stack.** BB renders the grid above the prompt box even when it
  holds no banner, so the controller marks it with `data-gnx-chat-banners` only
  while it has a `section[aria-label]` child, and re-checks it when its
  children change. `mergedBanners` then draws the stack as one card.
- **Prompt box, cards and bubbles.** The controller marks BB's prompt box
  (`data-gnx-chat-prompt`), each approval, question or plan-review card in the
  banner stack (`data-gnx-chat-approval`) and each user message bubble
  (`data-gnx-chat-user`), each message's action row (`data-gnx-chat-actions`)
  and the selection menu (`data-gnx-chat-selection`), so every BB selector
  stays in `CHAT_MARKERS`. An
  approval card inside the merged card draws no ring of its own. BB's
  controls inside a card keep their order and keyboard handling; the part only
  adds a 2px focus ring in BB's `--ring` colour.

| Hook (BB 0.51.0) | Used for |
| --- | --- |
| `[data-app-composer] form[data-promptbox]` | The prompt box, on New thread and in a thread: `promptBar`. Its empty hint is the `::before` of `.ProseMirror p.is-editor-empty:first-child` (a textarea's `::placeholder` in plain mode), which BB paints at 70% opacity; the part paints it at full opacity for 4.5:1. |
| `[data-message-column] > .ml-auto > .items-end > .rounded-xl` | A user's message bubble: `userBubbles`. An assistant's message column is never aligned to the end. Seen in a running BB. |
| `[data-message-column] button[aria-label="Message actions"]`, marked on its parent | A message's action row (copy, edit, the overflow menu): `messageActions`. Every row ends with this button; the other actions are its siblings. Seen in a running BB. |
| `[role="group"][aria-label="Selection actions"]` | The menu over selected text, in a portal at the end of the body: `selectionPill`. From BB's client code; it opens only on a pointer selection. BB uses the same menu over file previews, code and diff line selections and the terminal, and the pill applies there too on purpose, so the menu looks the same wherever it opens. |
| `[data-timeline-row-id]`, kind read from the id | A timeline row. BB 0.51's ids are `<thread>:<kind>:<item>` (`command`, `file-read`, `delegation`, …), `<thread>:<turn>:work-summary:<first row id>` for a summary, and `<thread>:delegation:<item>:child:<row id>` for a delegated agent's rows. Seen in a running BB. |
| A row's box, then `.group/timeline-row > button`, or for a step with nothing to open the box's first `div` | A step's header: `data-gnx-chat-step` (`workRows`). A file read's line, and a delegated agent's command with no output, are not buttons, so they get no hover or ring. Seen in a running BB. |
| In the header, `span > span`, for a button; the row's box, for a line step | What BB dims on a finished step: `opacity-40` on a button's content, or on a line step's whole box. `data-gnx-chat-dim`, lifted to full strength by `workRows`, `monoLabels` and a visible `toolChips` chip. Seen in a running BB. |
| In the header, `span > span > svg[data-icon]` | BB's icon for the step, named in `data-icon`: `Terminal` (a raw command or tool), `FileText` (a read), `EditFile`, `Zap` (a skill's file) and `Globe` (a fetched link) mark a literal detail; `Folder` (a listing), `Search` and any other icon a description. From BB's client code; Terminal, FileText, Folder and UserRoundPlus seen in a running BB. |
| In the header, `span > span > span[title]`, its second child | A step's detail after the verb, and before a running step's elapsed time: `data-gnx-chat-label`, `code` or `text` (`toolChips`, `monoLabels`). BB fades it to 70% more when it emphasises it. A summary has no detail: its title has one child, or while running "Running" and its count, which is not marked. Seen in a running BB. |
| The box's second child, then three first children: `[data-timeline-row-list]`; inside a delegated agent, `[data-detail-scroll="summary"]` there, then its area's second child's first child | A summary's list of steps (`bundle`), which inside a delegated agent sits in a scroll box: `data-gnx-chat-tree` (`treeLines`). A delegated agent's list (`nested`) sits inside BB's own tree line (`[data-detail-scroll="delegation"]`, `before:` in `bg-border-seam`) and is left alone. Seen in a running BB. |
| `.group/timeline-row` as a row's first grandchild, then `.animate-shine` in it | A row's own header (its body, holding nested rows, is a sibling), found by walking down rather than by a subtree scan, and BB's running shimmer on its verb ("Running"): `data-gnx-chat-running`. BB draws the shimmer with an animated mask image, not a CSS animation. Seen in a running BB. |
| The header's `span > span`, while `.animate-shine` is in the header | A running step's icon holder (`data-gnx-chat-icon`, `loader`: BB's icon, the holder's `svg[data-icon]`, is hidden and a `::before` draws the pixels) and its shining verb (`data-gnx-chat-shine`, `shimmer`). BB's shine is an APNG mask with `-webkit-text-fill-color`; under reduced motion BB drops the mask, and so does the part's band. Seen in a running BB. |
| `[data-timeline-window-key^="divider:"]`, holding `[role="separator"][data-testid="thread-unread-divider"]` | BB's "New messages" divider, its own window item just before the first unread row, in `text-timeline-accent`: `unreadMarker`. Seen in a running BB. |
| `[data-message-column] [data-markdown-preview] code`, not inside `pre` | Inline code in a user or assistant message: `codeChips`. File previews and plan-review cards render the same markdown outside any message column. |
| `[data-app-composer] > div.grid`, with `section[aria-label]` children | The banner stack: `mergedBanners`. Seen in a running BB with the child-threads and background-commands banners. Approval, question and plan-review cards render as a `section[aria-label]` in the same grid, each with a bottom margin that the merged card removes. Approval and question cards seen in a running BB, from pending requests; plan-review cards from BB's client code. |
| `[data-app-composer] > div.grid > section[data-testid="approval-banner"]`, `"user-question-banner"`, `"plan-review-banner"` | Approval, question and plan-review cards: `approvalCard`. Approval and question cards seen in a running BB, alone and in the merged stack; plan-review cards from BB's client code. The same cards drawn inline inside a child-threads banner, and a plugin's request card, stay BB's. |

BB 0.51.0 marks no message as streaming in the page: the state is a React
prop, and a running turn shows only as the prompt box's submit action reading
"Stop run" and BB's "Working…" line. Claude Code replies also arrive whole, so
there is no growing message to put a caret on yet. A streaming caret waits for
a hook that names the streaming message.

A BB upgrade that renames a hook makes its part silently stop appearing.
Re-check the `CHAT_MARKERS` rows against the new markup; `test/browser/chat.js`
counts every hook in a live BB.

## The fonts feature

Three fonts, each set on its own: the interface (`fonts.sans`, BB's
`--font-sans`), code (`fonts.mono`, `--font-mono`) and the terminal
(`fonts.terminal`, `--font-terminal`), with one switch (`fonts.enabled`). A
role names a family, or is null for BB's own stack. A family is resolved on
the server against the font library: a family with faces there is loaded from
this plugin; any other is looked up on the device. Font files a person adds
(from a file or by URL), or a theme declares, are kept in the plugin's SQLite
database and served to BB's own pages.

| File | Job |
| --- | --- |
| `features/fonts/model.ts` | The settings descriptors (the switch and a `familyLeaf` per role), the library declaration's schema, the role resolution and the RPC schemas. Shared by server and app. |
| `features/fonts/format.ts` | The formats (WOFF2, WOFF, TTF, OTF), their signature checks, the limits, the face rules and the family name rule, as Zod and as JSON Schema. Shared by server and app. |
| `features/fonts/resolve.ts` | Each role to library faces under one alias per face set, a system family, or BB's stack. Server only. |
| `features/fonts/compose.ts` | The overlay's CSS from the roles and BB's stacks. Shared by server and app; no DOM. |
| `features/fonts/overlay.ts` | The framework-free overlay controller: its two elements, the stack reads and the observer. No React, no SDK. |
| `features/fonts/app.tsx` | `FontsSync` (the overlay), the registration and the Fonts detail view. |
| `features/fonts/editor.tsx` | The Fonts detail view: the switch, a picker, status and Reset per role, samples, and the library. |
| `features/fonts/presence.ts` | Whether the device has a family, measured on a canvas. Browser only. |
| `features/fonts/paths.ts` | The `fonts.library` appearance path. Server only. |
| `features/fonts/store.ts` | Font files and faces, and every change to who holds a file. The only writer of the `fonts_` tables. Server only. |
| `features/fonts/library.ts` | Downloading a face, adding one by URL or from bytes, and removing one. Server only. |
| `features/fonts/local-file.ts` | Reading a font file the CLI names, inside the command's working directory, with the package files' reader. Server only. |
| `features/fonts/stage.ts` | Staging a theme's font file under a claim: containment, guards, dedupe, quota. Server only. |
| `features/fonts/promote.ts` | Turning staged fonts into library faces inside a publish. Server only. |
| `features/fonts/route.ts` | The `/fonts/file` response. Server only. |
| `features/fonts/server.ts` | The route, the RPC contract (`fonts.get`, `fonts.updateSettings`, `fonts.addFromUrl`, `fonts.addFromFile`, `fonts.remove`) and the `bb genui-next fonts` CLI. |
| `features/fonts/preset.ts` | The preset's `fonts` asset declaration. Shared by server and app. |
| `features/fonts/settings.fixture.ts` | Test-only: the settings round-trip fixture and its surface table. |
| `features/shared/package-file.ts` | Opening a file inside a root (a theme package, or the fonts CLI's working directory): containment, the opened descriptor, size, and changed-while-read. Used by the clip's and the fonts' stagers and by `fonts add --file`. Server only. |

**Adding a font file.** Every add goes through the library's bytes path
(`addFontBytes`): the format sniff and structure checks, the 8 MiB and
24-file caps, content addressing, and one transaction with a new seq. The
Fonts view reads a chosen or dropped file in the browser and sends it whole
as base64 in one `fonts.addFromFile` call (about 11 MB of JSON at the cap; BB
accepts that body). `bb genui-next fonts add --file <path>` has the plugin
server read the path, since a plugin CLI command runs there: the path is read
on the machine running BB's server, relative to the command's working
directory, with the theme packages' reader rooted at that directory (the
path must resolve inside it, the final component is opened without following
a symlink, the descriptor must be the file checked, a regular file within
the cap, the bytes exactly those checked). The working directory is chosen by
the caller, so this containment is a guard against slips (a `../`, a stray
absolute path), not a security boundary; what keeps anything but a font out
of the library is the file checks and the sniff, and a refused file's bytes
are never stored or echoed.

**Settings and commits.** The roles and the switch live in the appearance
store, so each change is one revision, published on `fonts:changed` and
`appearance:changed` after it commits. A library add or remove writes the face
and bumps the seq in the same appearance transaction, so a window showing the
old seq reads again; a download runs before that transaction, never inside
it. Resetting one role is `bb genui-next theme inherit fonts.<role>`, which
the view's Reset calls as well. The view's writes are checked: a role
against the revision on screen when the person began typing, so a change
made elsewhere meanwhile is refused rather than overwritten. The refusal
names the family in use now and the one proposed, and offers Keep current or
Apply mine. The notice holds those families and the revision they come from
as one unit: a newer snapshot replaces both, a theme switch after it leaves
only Keep current, and Apply mine is checked against exactly that revision,
so anything newer is refused and named again. While Apply mine is out the
settings controls are read-only; afterwards, typing again in it replaces the proposal and
closes the notice.

**Resolution.** Families match without ASCII case, as CSS matches them. A
CSS generic keyword (`monospace`, `ui-sans-serif` and the rest of
`CSS_GENERIC_FAMILIES`) is written unquoted, so it names the browser's font of
that kind; every other name is quoted, `Monospace Pro` included. For
each weight and style, the face kept is the active theme's declared file,
then the person's own, then the oldest. A role's faces are declared under
`gnx-font-<hash>`, an alias derived from the face set's contents, so a theme's
font cannot shadow a family the page already uses, and two roles with the same
set share one declaration. Weight ranges are declared before static weights.

**The overlay.** Two `<style data-gnx-fonts>` elements: the `@font-face`
rules, and one unlayered `:root` rule that puts each role's alias or family in
front of BB's own stack, marked `!important`. BB declares its tokens in
`@layer theme`, and a palette overrides them in `:root`, `.light` or `.dark`,
so an unlayered important declaration wins over both whatever the order of
the sheets. A role left to BB is not written, so BB's value, a hover preview's
included, shows unchanged. BB's stack is read from the page with the token
rule taken out and put back in the same task: when a role first needs it,
when a `<style>` with `--font-` or a stylesheet `<link>` comes or goes, when
`<html>` changes an attribute other than `data-gnx-*`, and when the system
colour scheme changes, at most once per frame. Its own elements and other
features' `data-gnx-*` never trigger a read.

**Storage.** Each unique file is one `fonts_file` row, its bytes in one BLOB:
fonts are at most 8 MiB and always served whole, so there are no pieces (an
8 MiB row reads in about 22 ms, and the route is cached by content). A face
(`fonts_face`) is a family, a weight (`400`, or a variable range such as
`100 900`), a style and a file; several faces may share one file. A file is
deleted when no face and no held staged import names it. The fonts tables never
touch the background's, and the background's hasher never touches them.

**Limits.** Each file is checked by its signature and its whole header, never
by its name or the server's type, and is at most 8 MiB. The library holds 24
unique files and 256 faces. A face already in the library, or a new face over a
file already there, is answered before the limits are counted, so it is never
refused for capacity. A refused add writes nothing.

**Route.** `GET` and `HEAD /fonts/file?content=sha256:<hex>`, with the default
(local) authentication. It serves only a file a face holds; anything else is
404. The response carries the font type, `ETag: "<address>"`, and
`Cache-Control: private, max-age=31536000, immutable`; an `If-None-Match` that
names the tag (weak or strong, alone or in a list) or is `*` answers 304. A
`Range` header is ignored.

**Theme presets.** A preset's `fonts` array declares families: a system
family (`{ family, system: true }`) or `{ family, files }`, each file a
package `file` or a `url` with its weight and style. Theme sync stages each
file under the run's claim, three at a time, and writes the declaration to
`fonts.library` with each file's content address or failure. The run's one
`beforeCommit` promotes the clip and then the fonts, so a throw from either
rolls back the whole publish. Outcomes are recorded per reference id
(`fonts/<i>/<j>`), and a retry reads again only the files that failed. A
theme's fonts count against the library's limits; a file past them is
recorded as `full` and kept staged for a retry.

### Fragility

The overlay depends on BB's token names (`--font-sans`, `--font-mono`,
`--font-terminal`), verified against BB 0.51.0, and on BB reading them where it
draws. The terminal is drawn by xterm, on canvas. BB 0.51.0 reads the
computed `--font-terminal` when it creates a terminal, and again only when
the terminal's theme inputs (its colours) change. Measured live on BB 0.51.0
with a library face as the terminal font: a terminal already open keeps its
old font after `fonts set terminal`, and after a switch to a palette with the
same colours; it draws the new face after a palette change with other
colours, and a terminal created afterwards draws it from the start. So set
the terminal font before opening a terminal, or reopen it. A
BB upgrade that renames a token makes that role silently fall back to BB's
font; nothing else breaks. Re-check the names in `features/fonts/model.ts`
(`ROLE_TOKENS`).

## Catalog

`docs/marketplace.json` is the public catalog: a BB marketplace (schema
version 2) that lists this plugin and the themes made for it: so far the theme
template (`themes/theme-default`, from this repository's `theme-default/`
tags). Its icons live under `docs/icons/` and its screenshots under
`docs/screenshots/<id>/`. Users add it with `bb marketplace add`; every entry
installs from a release range on the public GitHub repository.

`scripts/catalog/validate.ts` checks a catalog and each package it lists,
and `npm test` runs it on the public one (`npm run catalog` runs only that):

- BB's own rules for the document, its entries and their sources
  (`scripts/catalog/rules.ts`), and ids that are unique and equal to the id
  BB derives from each package's name;
- in the public catalog, no URL or bare host off the exact public hosts (the
  owner's GitHub, its Pages site, getbb.app itself; no subdomain, no port), no
  IP address or localhost, no email address and no local path anywhere (a
  word ending in a file extension, such as `theme.css`, is a file name, so a
  host such as `example.sh` passes), sources that track a release range
  with the tag prefix the public crawler reads (the package directory's name
  and `/`), an icon file beside the catalog, and no test fixture;
- for each package: a semver version the range selects, `engines.bb` and
  `engines.bbPluginSdk` ranges, an SPDX `license` (and in the public catalog a
  `LICENSE` file in the package's own directory), `bb.name` and
  `bb.description` equal to the entry's display name and description, each
  palette's CSS and the first-install palette, `bbMarketplace` as BB reads it;
- icons and screenshots whose bytes are the type their names say (SVG without
  scripts, handlers or external loads), within BB's size and width limits;
- packaged assets under `assets/`: media or fonts whose bytes match their
  extension, within the engine's size limits, inside the package, each with a
  licence row in the README's asset table, and every preset's clip among them.

A source in another repository resolves only when that repository is checked
out beside this one; until then its entry is reported as `unresolved`.

The private staging catalog lists the fixture themes from a private
repository at a branch or commit, for staging managed Git installs. It is
generated outside this repository and never committed:

```
GNX_STAGING_OUT=<directory outside the repo> GNX_STAGING_GIT_URL=<https URL of the private repository> \
  GNX_STAGING_REF=<branch or commit> npm run catalog:staging
```

It is validated in staging mode (any https host, refs and host icon names
allowed) and written only when nothing is found; the public catalog's rules
refuse it.

## Develop

```
npm run setup                     # npm ci, then the one allowed install script (better-sqlite3)
npm test                          # vitest: shell, migrations, settings contract, server, download, backdrop, overlay, editor
npm run build                     # tsc --noEmit && bb plugin build .
npm run build:scan                # build, then check dist/ for chunks, import() and telemetry markers (CI runs it too)
npm run paired-build              # build HEAD with and without GenUI; fail over the 400,000-byte JS budget
npm run contract                  # regenerate contract/ after changing a settings descriptor
npm run fixture-assets            # regenerate the fixture themes' asset bytes
npm run catalog                   # validate the public catalog (docs/marketplace.json)
npm run catalog:staging           # write the private staging catalog outside the repo (see Catalog)
bb plugin install path:. --yes    # register this directory in place
bb plugin reload genui-next       # after editing sources
bb plugin dev                     # rebuild and reload on every save
```

`dist/` is git-ignored; bb rebuilds it on install.

`npm test` skips the build scan (`scripts/build-scan.test.ts`) because it reads
a real build. CI's "Build scan" step installs the bb CLI from the public
`bb-app` package, pinned to the BB hosts' version, with install scripts off,
and runs `npm run build:scan`. On a BB host, run it through the host's load
gate before merging.

### Installing dependencies

Install with `npm run setup`, not `npm install` or `npm ci` alone. The
committed `.npmrc` sets `ignore-scripts=true`, so no dependency's install
script runs in this repository. Some publish telemetry or write outside the
project from `postinstall`. `setup` runs `npm ci` and then rebuilds
`better-sqlite3`, the only package whose script the tests need.
`scripts/supply-chain.test.ts` fails when a lockfile entry with an install
script is on neither its `REBUILT` nor its `BLOCKED` list, so a new one needs
a decision. A package manager that ignores `.npmrc` (yarn classic), or an
`--ignore-scripts=false` on the command line, would run those scripts; use
npm. pnpm 10 and later does not run dependency scripts by default.

With `ignore-scripts=true`, npm also skips the `pre*` and `post*` hooks of
`npm test` and `npm run <script>` without saying so. The supply-chain test
refuses script names starting with `pre` or `post`, so none can look as if
it ran.

To add a dependency, run `npm install <name>` as usual (scripts stay off),
then `npm test`.

The OpenUI language packages (`@openuidev/react-lang` and
`@openuidev/lang-core`, which render generative-UI fences) are pinned
exactly. Their dependencies `@openuidev/observability`,
`@openuidev/devtools` and `ci-info` are pinned through `overrides`. Each was
read before it was first installed. The supply-chain test's `AUDITED` list
holds the version and lockfile integrity hash of all five and fails on any
other. lang-core's `postinstall` sends install telemetry and writes to the
home directory, which is why it is on `BLOCKED`. An upgrade means reading the
new versions again, then changing `AUDITED`, `overrides` and the exact
versions together.

`npm test` runs two vitest projects (`vitest.config.ts`). `integration` holds
the test files listed in `vitest.limits.ts`: every one that imports the fake
host, the app renderer or a plugin entry, or reads computed style through
`features/contract/surface.ts` (jsdom's first `getComputedStyle` in a file is
slow), directly or through a local module. They take several seconds on a busy
host, so tests and hooks get 30 s, and
Testing Library's `findBy` and `waitFor` wait up to 10 s instead of 1 s. `unit`
holds every other test file at vitest's 5 s default. A test may not set its own
limit: `vitest.setup.ts` fails any test whose effective limit is not its
project's. `features/test-limits.test.ts` checks the membership against the
negative fixtures in `features/test-limits-fixtures/`, the project limits,
and that runtime check, on tests that raise or lower their own limit in each
project (`features/test-limits-runtime.ts`, used by it and by
`features/test-limits-unit.test.ts`).

### Continuous integration

`.gitea/workflows/ci.yml` runs on every pull request and on pushes to `main`:
`npm run setup`, `npm test`, `npx tsc --noEmit` and the build scan
(`npm run build:scan`) on the Node version pinned in `.nvmrc`. The build scan
runs `bb plugin build` with the bb CLI from `tools/bb-app`: the public bb-app
package at the version the BB hosts run, with its own public lockfile, installed
by `npm ci --ignore-scripts`. To move it to a new BB version, change the version
in `tools/bb-app/package.json` and run
`npm install --package-lock-only --registry=https://registry.npmjs.org/` in that
directory; `scripts/supply-chain.test.ts` checks the pin and the lockfile. The
live checks run on a BB host.

### Live checks

`test/browser/` holds probes that run in a real Chrome page against a running
BB. Each one is the body of an async function that receives `browser` (with
`getPage()`), `BASE` (the BB server URL) and `PARAMS` (an object), so a runner
can pass them as arguments or prefix them as `const` declarations, as
`bb browser-automation run --script` takes them. Each ends with a
`JSON.stringify(...)` of `{ probe, pass, failures: [{ check, expected, actual }], ... }`,
waits with deadlines rather than fixed sleeps, and puts back anything it
changes in `finally`. A runner toggles the plugin and seeds media and
settings, and `policy.js` and `perf.js` write settings too, so run them
against a disposable BB instance, never one people are using.
`roundtrip.test.ts` runs the roundtrip probe's `enabled` step, and
`fence.test.ts` the fence probe, against a stub page in jsdom, as part of
`npm test`.

| Script | `PARAMS` | Checks |
| --- | --- | --- |
| `roundtrip.js` | `step` (`baseline`, `control`, `enabled`, `disabled`), `path`, `mediaId`, `mediaKind` (`video`, `image`; required for `enabled`) | Turning the plugin on and off on one open page. `baseline` requires the route's BB hooks. `enabled` requires positive controls: the owned style, the host attribute, the expected entry mounted as the expected element (for a video, two samples showing it decoding, playing and producing frames), listeners attributed to the plugin bundle through CDP, decoration of a new panel, and a refetch on focus. A later step must still find the bundle identified while enabled. `baseline`, `control` and `disabled` require none of them, and `control`/`disabled` compare BB surfaces by computed style against `baseline`. The panel hash and head entries are kept as diagnostics only. |
| `columns.js` | `path` (a thread), `modes` | The reading column in light and dark mode, switched with `prefers-color-scheme` emulation. The column alpha matches the CSS formula for the saved glass. At glass 0 the column and footer equal `--background` and text contrast equals the theme's own `--foreground` on `--background`. |
| `policy.js` | `path` | The play policy in real Chromium. Reduced motion is real. Focus and blur are real only when Chromium actually unfocuses the page; a lone headless page usually stays focused, so the probe then simulates blur and reports `focusSignal: "simulated"`. The hidden state is always simulated (headless Chrome cannot hide itself). Puts `pauseOnBlur` back. |
| `perf.js` | `phase` (`typing`, `scrolling`), `path`, `timeoutMs` | A V8 CPU profile over real typing or scrolling, attributed to the plugin bundle by content, with a positive control. Fails when a run of plugin code exceeds `maxPluginRunMs` (50). Puts `opacity` back. |
| `fence.js` | `path` (a thread whose reply holds the two fences in its header), `quietMs`, `timeoutMs` | A hand-written `openui-lang` card fence renders inside the message as the core card, with only the allowed elements and attributes; a fence naming an unknown component stays BB's source with its note. From the poll that first sees the card, `quietMs` of the page's requests: any request other than the host daemon's status poll fails it (data and blob URLs included). WebSocket frames and WebRTC UDP are the runner's to guard. |
| `theme-view.js` | `phase` (`wide`, `keyboard`, `edit-return`, `preview`, `narrow`, `rows-<width>`, `reset`, `restore`), `path` (the plugin's settings page), `timeoutMs` | The settings area and its Theme view on one page, a phase at a time: Theme first with one Tab stop, arrows, Home and End; Edit opening the owner at the control and Back to Theme restoring filter and row; the preview's mode on the sample only; exactly one navigation control and unclipped tabs from 1400 px down to the width where the tabs no longer fit, where the picker replaces them and reaches every view; at a given width (700 is 1400 at 200% zoom), every row's actions inside the row and clear of its values, stacked under labelled values below 40rem of view width, with no sideways scroll (the Glass row is given Details and a long reset label in the DOM, which a plain palette lacks); a checked reset moving focus to the next row shown, else the previous, else the filter. `wide` seeds background glass and `restore` puts it back (the seed must last across phases for their screenshots), so a runner runs `restore` last whatever failed, unless `wide` never read the original (then `restore` writes nothing and reports `skipped`). |
| `chat-motion.js` | `phase` (`switches`, `running`, `reduced`, `look`, `unread-open`, `unread-clear`, `restore`) and its inputs (see its header) | The chat motion parts on steps BB really draws, which the runner makes with a stub agent. `switches`: warm sidebar switches each way under a CPU profile attributed to the plugin bundle, with the longest plugin run at most `maxPluginRunMs` (8). It has a positive control that flips `chat.loader`, and no plugin stylesheet rule holding `:has(`. `running` and `reduced`: a running step's loader replaces BB's `[data-icon]` in the holder found by position, animated, or still under reduced motion. `unread-open` and `unread-clear`: BB's unread divider folds before the first unread step and the step keeps BB's row gap in every painted frame, as the divider arrives and as BB moves or removes it. Puts `chat.loader` back and clears its emulations in `restore`. |
| `theme-sync.js` | `phase` (`applied`, `sample`, `mark`) and its inputs (see its header) | What BB reports about a theme plugin while the runner reloads, reinstalls or updates it. It samples and judges nothing. `sample` reads the plugin list, BB's active theme and GenUI Next's theme status once a second, alternating which of the first two comes first. It records BB's system change frames from a realtime socket opened while CDP's Network domain is on, with a positive control: re-putting the appearance BB already holds must bring a `config-changed` frame. `theme-sync.test.ts` runs its frame filter, ticks and early end against a stub page. |
| `chat.js` | see its header | For the upcoming chat feature: the count of every BB hook it relies on, its markers and root attributes, surface opacity and worst-case contrast, and with `TIMING = 1` thread-switch time. |

A runner supplies the fixtures: playable media as the active background, a
thread with text long enough to scroll, and the plugin toggled between
roundtrip steps. It should record and restore the plugin's enabled state,
settings and library around the run. Check the two things a headless browser
cannot do by hand in the desktop app: hide the window, and switch to another app,
and watch the video stop.

## Layout

```
package.json                  name bb-plugin-genui-next, plugin id "genui-next"
LICENSE                       MIT, The genui-next authors; the theme template (themes/theme-default) is CC0-1.0
server.ts                     runs the migrations, composes every feature's server registration
app.tsx                       definePluginApp; composes every feature's app registration
features/server.ts            serverFeatures registry
features/app.ts               appFeatures registry
features/settings.ts          settingsGroups and presetAssets: every feature's settings and preset asset declarations
features/settings.fixtures.ts test-only: one settings round-trip fixture per group
features/contract/            leaf descriptors, the generated contract, the round-trip harness, preset envelopes and digest
contract/                     generated: preset and envelope JSON Schemas, settings inventory, fixtures
themes/shared/                the shared theme server that theme packages copy
themes/fixtures/              test-only: two path-installable fixture theme packages
docs/marketplace.json         the public catalog; docs/icons/ its icons
scripts/catalog/              the catalog validator, BB's catalog rules, the staging catalog writer
features/migrations.ts        the one shared, append-only SQLite migration list
features/migrations-harness.ts  test-only: frozen 0–5, append-only rules, populated upgrade fixture
vitest.config.ts, vitest.limits.ts, vitest.setup.ts  test projects and their time limits
.gitea/workflows/ci.yml       pull request checks: npm run setup, npm test, tsc --noEmit, the build scan
tools/bb-app/                 the bb CLI the build scan uses: bb-app pinned, its own public lockfile
.nvmrc                        the Node version CI uses
features/background/          the background feature (table above)
features/chat/                the chat feature (table above)
features/fonts/               the fonts feature (table above)
features/shared/              helpers more than one feature uses: the packaged-file reader and the preview token (server), the synced-read hook (app)
features/theme-sync/          theme sync: the service, the `theme` RPCs and CLI (section above)
features/genui/               reserved for generative UI
components/ui/, lib/          the vendored button, input, and checkbox the editor uses, and the editors' shared radio group
skills/genui-next/SKILL.md    what an agent needs to drive the CLI
PLUGIN_OVERVIEW.md            what the plugin does, for users
assets/icon.svg               plugin icon (monochrome glyph)
test/browser/                 live-browser check scripts, and stub-page tests of roundtrip and fence
```

## Licence

MIT: see [`LICENSE`](LICENSE). The theme template in `themes/theme-default/`
is CC0-1.0, so a theme made from it carries no notice of ours. Ported work
keeps its own notice beside it: `features/chat/LICENSE-beautiful-ui` (MIT)
and `features/genui/LICENSE-bb-plugin-genui` (Apache-2.0, for
`features/genui/reports/tests.ts`). The catalog's listing screenshots in
`docs/screenshots/<id>/` show other works: each folder's README credits them
and names their licences (Tokyo Night's background is a CC BY 2.0 photo).
