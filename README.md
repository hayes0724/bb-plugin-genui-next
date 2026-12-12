# GenUI Next

A BB plugin that changes how BB looks. It adds five features, each with its
own view in the plugin's settings area and its own `bb genui-next <feature>`
commands:

- **Background**: a muted, looping video or a still image behind the New
  thread screen and behind each thread's timeline. The reading column stays
  readable, the media shows in the margins, and the sidebar, top bar and right
  panel stay solid.
- **Chat**: a restyle of BB's chat, one part at a time: the prompt bar, user
  bubbles, code chips, tool steps, loaders and more.
- **Fonts**: your own interface, code and terminal fonts, from the device or
  from a font file you add.
- **Themes**: a theme plugin can bring a preset that sets up all of the
  above. GenUI Next follows the palette you pick in BB's Appearance settings
  and shows where each setting comes from.
- **Generative UI**: components such as cards, tables and sliders that
  agents can draw in their replies, in the projects you choose.

Requires BB 0.51 or later. See [PLUGIN_OVERVIEW.md](PLUGIN_OVERVIEW.md) for a
short tour and [CHANGELOG.md](CHANGELOG.md) for what each release changed.

![The New thread screen with the Tokyo Night theme and its background](docs/screenshots/theme-tokyo-night/new-thread.jpg)

The screenshot shows GenUI Next with the Tokyo Night theme. The background
photo is credited in
[docs/screenshots/theme-tokyo-night/README.md](docs/screenshots/theme-tokyo-night/README.md).

## Quick start

```
bb plugin install git:github.com/hayes0724/bb-plugin-genui-next@^0.1.0 --yes
bb genui-next background add https://raw.githubusercontent.com/hayes0724/bb-plugin-theme-matrix/v1.0.2/assets/rain.mp4
```

The first line installs the newest 0.1.x release; `bb marketplace add` with
the [catalog](#catalog) offers the same. Within a few seconds the clip, a CC0
code rain from the Matrix theme, plays behind every thread and the New thread
screen. Any https URL of a video or an image works the same way. Manage the library and every setting under Settings
→ Installed plugins → GenUI Next → Background, or with
`bb genui-next background …` (see `skills/genui-next/SKILL.md` for every
command and setting). The plugin downloads the file to your BB server and
never redistributes it.

## The background feature

One video or image plays behind the New thread screen and behind each
thread's timeline, from a library of up to 32 entries. Add one by URL or
upload a file on the settings page: MP4, WebM, PNG, JPEG or WebP, up to 64 MB.
The video plays only while BB is visible and focused (unless you turn off
pausing on blur), and holds still when your system asks for reduced motion.
Opacity, fit, a frosted "glass" reading column and where the background shows
are settings. How it works: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#the-background-feature).

## Theme sync

GenUI Next follows the palette chosen in BB's Appearance settings. When that
palette comes from a theme plugin with a preset, the preset's background,
chat, fonts and generative UI settings apply on top of your own. A change you
make meanwhile is kept as your edit to that theme. Switching to a plain
palette keeps what the theme set as your own settings. The plugin never
changes the palette selection itself.

The settings area opens on the Theme view: one row per setting, with the
theme's value, the value in use and where it comes from, and resets to the
theme's values. `bb genui-next theme …` does the same from the command line.
How it works: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#theme-sync).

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

Each part is on or off on its own, and a few have a choice of looks:
`bb genui-next chat set <part> <value>`, or Settings → GenUI Next → Chat.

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
- **Look.** Each part's rule is ported from Beautiful UI (MIT,
  github.com/slev12397/beautiful-ui, commit `44a274e`; notice in
  `features/chat/LICENSE-beautiful-ui`) onto BB's theme variables only: no
  literal colours. Motion, when a part has any, runs only under
  `prefers-reduced-motion: no-preference`. `features/chat/styles.test.ts`
  checks the gating, the variables and the motion rule.

The rest of how it works, and the BB hooks each part relies on:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#the-chat-feature-how-it-works).

## The fonts feature

Three fonts, each set on its own: the interface (`fonts.sans`, BB's
`--font-sans`), code (`fonts.mono`, `--font-mono`) and the terminal
(`fonts.terminal`, `--font-terminal`), with one switch (`fonts.enabled`). A
role names a family, or is null for BB's own stack. A family is resolved on
the server against the font library: a family with faces there is loaded from
this plugin; any other is looked up on the device. Font files a person adds
(from a file or by URL), or a theme declares, are kept in the plugin's SQLite
database and served to BB's own pages.

```
bb genui-next fonts set mono "JetBrains Mono"
bb genui-next fonts add <url of a font file> --family "My Font"
```

How it works: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#the-fonts-feature).

## Generative UI

Agents can write `openui-lang` fences that render as components inside their
replies: Card, Stack, Text and Table from the built-in Core pack, Slider and
Metric from the Interactive pack, packs you import, and components you
compose yourself. Agents get the tools only in the projects you list, while
the switch is on:

```
bb genui-next genui enable --project <project id>
bb genui-next genui status
```

A fresh install lists no project. The packs, the catalog and the reply format
are in [features/genui/README.md](features/genui/README.md), and
[packs/README.md](packs/README.md) has packs you can import.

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
genui-next reset` is the full appearance reset (see
[the appearance store](docs/ARCHITECTURE.md#the-appearance-store)).

## Catalog

`docs/marketplace.json` is the public catalog: a BB marketplace (schema
version 2) that lists this plugin and the themes made for it: the theme
template (`themes/theme-default`, from this repository's `theme-default/`
tags), Tokyo Night and Matrix. Its icons live under `docs/icons/` and its
screenshots under `docs/screenshots/<id>/`. Every entry installs from a
release range on its public GitHub repository. Add the catalog to BB with:

```
bb marketplace add git:https://github.com/hayes0724/bb-plugin-genui-next.git --subdirectory docs
```

On BB 0.51, a catalog added that way lists no screenshots: BB 0.51 shows a
catalog's screenshots only when the catalog was added from an https manifest
URL. BB 0.52 shows them either way. To see the screenshots on BB 0.51, add the
manifest's URL instead:

```
bb marketplace add https://raw.githubusercontent.com/hayes0724/bb-plugin-genui-next/main/docs/marketplace.json
```

`npm run catalog` checks the catalog; what it checks is in
[docs/DEVELOPING.md](docs/DEVELOPING.md#the-catalog-validator).

## Develop

```
npm run setup                     # npm ci, then the one allowed install script (better-sqlite3)
npm test                          # the whole test suite (vitest)
npm run build                     # tsc --noEmit && bb plugin build .
npm run build:scan                # build, then check dist/ for chunks, import(), telemetry markers and what the scan reads (CI runs it too)
npm run paired-build              # build HEAD with and without GenUI; fail over the 400,000-byte JS budget
npm run contract                  # regenerate contract/ after changing a settings descriptor
npm run fixture-assets            # regenerate the fixture themes' asset bytes
npm run catalog                   # validate the public catalog (docs/marketplace.json)
npm run catalog:staging           # write a staging catalog outside the repo (see docs/DEVELOPING.md)
bb plugin install path:. --yes    # register this directory in place
bb plugin reload genui-next       # after editing sources
bb plugin dev                     # rebuild and reload on every save
```

`dist/` is git-ignored; bb rebuilds it on install.

Installing dependencies, the supply-chain rules, the test projects, the build
scan and CI are in [docs/DEVELOPING.md](docs/DEVELOPING.md). The CI definition
is `.gitea/workflows/ci.yml`; it is not active on GitHub yet.
The architecture (settings descriptors, presets, the appearance store and
each feature's internals) is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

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

Every probe documents its `PARAMS` and checks in its header; the table below
lists the ones for the background, the Theme view and chat. Many have a
stub-page test beside them (`<probe>.test.ts`) that runs in `npm test`. The
runner that starts a BB instance, seeds the fixtures and drives the probes is
not part of this repository, so a probe runs here only through your own
runner or `bb browser-automation run --script`.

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
| `chat.js` | see its header | The chat feature: the count of every BB hook it relies on, its markers and root attributes, surface opacity and worst-case contrast, and with `TIMING = 1` thread-switch time. |

A runner supplies the fixtures: playable media as the active background, a
thread with text long enough to scroll, and the plugin toggled between
roundtrip steps. It should record and restore the plugin's enabled state,
settings and library around the run. Check the two things a headless browser
cannot do by hand in the desktop app: hide the window, and switch to another app,
and watch the video stop.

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

The append-only rules every migration follows, the settings descriptors and
the contract, presets from themes, namespacing, the appearance store and each
feature's internals are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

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
features/appearance/          the appearance store: revisions, resolution, the full reset, `bb genui-next status`
features/contract/            leaf descriptors, the generated contract, the round-trip harness, preset envelopes and digest
contract/                     generated: preset and envelope JSON Schemas, settings inventory, fixtures
themes/shared/                the shared theme server that theme packages copy
themes/fixtures/              test-only: two path-installable fixture theme packages
themes/testing/               test-only: a first-install host for the theme packages' tests
themes/theme-default/         the theme template, CC0-1.0
docs/marketplace.json         the public catalog; docs/icons/ its icons, docs/screenshots/ its screenshots
docs/ARCHITECTURE.md          how the plugin is built
docs/DEVELOPING.md            dependencies, tests, the build scan, CI and the catalog validator
scripts/catalog/              the catalog validator, BB's catalog rules, the staging catalog writer
scripts/release/              the release checks: sources, history, reproducible builds
scripts/paired-build*.ts      the bundle budget: builds with and without generative UI
scripts/build-scan.test.ts, scripts/supply-chain.test.ts  the build scan and the dependency rules
features/migrations.ts        the one shared, append-only SQLite migration list
features/migrations-harness.ts  test-only: frozen 0–5, append-only rules, populated upgrade fixture
vitest.config.ts, vitest.limits.ts, vitest.setup.ts  test projects and their time limits
.gitea/workflows/ci.yml       pull request checks: npm run setup, npm test, tsc --noEmit, the build scan
tools/bb-app/                 the bb CLI the build scan uses: bb-app pinned, its own public lockfile
.nvmrc                        the Node version CI uses
features/background/          the background feature (docs/ARCHITECTURE.md)
features/chat/                the chat feature (table above)
features/fonts/               the fonts feature (docs/ARCHITECTURE.md)
features/shared/              helpers more than one feature uses: the packaged-file reader and the preview token (server), the synced-read hook (app)
features/theme-sync/          theme sync: the service, the `theme` RPCs and CLI (docs/ARCHITECTURE.md)
features/shell/               the settings area: its tabs and views
features/theme-view/          the Theme view
features/genui/               generative UI: packs, the catalog, fences, agent tools, answers (its own README)
packs/                        packs to import: Reports, and a Custom definition that uses it
components/ui/, lib/          the vendored button, input, and checkbox the editor uses, and the editors' shared radio group
skills/genui-next/SKILL.md    what an agent needs to drive the CLI
PLUGIN_OVERVIEW.md            what the plugin does, for users
CHANGELOG.md                  what each release changed
assets/icon.svg               plugin icon (monochrome glyph)
test/browser/                 live-browser probes and their stub-page tests (see Live checks)
test/fixtures/                test-only: pack providers for the import tests
```

## Licence

MIT: see [`LICENSE`](LICENSE). The theme template in `themes/theme-default/`
is CC0-1.0, so a theme made from it carries no notice of ours. Ported work
keeps its own notice beside it: `features/chat/LICENSE-beautiful-ui` (MIT)
and `features/genui/LICENSE-bb-plugin-genui` (Apache-2.0, for
`features/genui/reports/tests.ts`). The catalog's listing screenshots in
`docs/screenshots/<id>/` show other works: each folder's README credits them
and names their licences (Tokyo Night's background is a CC BY 2.0 photo).
