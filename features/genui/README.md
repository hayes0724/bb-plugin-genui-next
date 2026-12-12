# features/genui

The generative UI feature. It holds the component pack format, the
revisioned catalog, the resolver of the app-wide active set and their
persistence through the appearance store; the renderer that draws
`openui-lang` fences in replies; the agent tools and instructions; Button
answers; the `bb genui-next genui` commands; and the Generative UI settings
view. It is registered in `features/server.ts` and `features/app.ts` like
every other feature. The sections below start with the pack format and the
catalog, which the rest builds on.

## Packs and contracts

A **pack** is plain JSON (`schema.ts`, `packSchema`): an ID such as `core` or
`acme.reports`, owner, display version, an integer definition revision, the
oldest engine version it loads on, whether a fresh install turns it on, its
component descriptors and its bindings.

A **descriptor** declares one component contract:

- `id`: `<pack id>/<name>@<major>`, e.g. `reports/test-summary@1`. The major is
  part of the ID, so a breaking change is a new contract.
- `alias`: the identifier written in replies, e.g. `ReportsTestSummaryV1`. Once
  committed, an alias names that contract for good.
- `purpose`, `tags`.
- `props`: positional, in call order. Types are bounded `string` (with
  `maxLength`), `number`, `boolean`, `enum`, `array` (with `maxItems`) and
  `object` (named fields). A child position is a prop of type `slot`, single or
  a bounded list, optionally restricted to certain contracts. Optional props
  come last.
- `actions` (events the view may raise, each with a payload), `stateBindings`
  (value props a reply may bind to local state), `dependencies`, `style` (the
  subset of the five style leaves the component honours: `density`, `radius`,
  `surface`, `border`, `accent`, whose values the engine fixes in
  `STYLE_LEAVES`) and `examples` (named props; slot props hold `{ use, props }` nodes).
- `implementation`: the canonical implementation, either a native renderer key
  compiled into the engine or a declarative recipe that composes installed
  contracts. A recipe projects its own props (`{ input }`), passes literals
  (`{ value }`) or fills slots with nodes (`{ nodes }`); it has no code and no
  URLs, and must list every contract it uses in `dependencies`.

A **binding** is an alternate native implementation of an existing contract:
`{ contractId, implementationId, rendererKey, version }`. Bindings add
implementations, never contracts, so they do not change contract counts.

Bounds on nesting, sizes and counts are published in `GENUI_LIMITS`; a value at
a bound is accepted and one past it is refused. Recipe node and depth bounds
apply to the full expansion: a recipe used inside another is expanded where it
is used, each repeated reference counts, content passed to a slot counts once
for every place that slot's recipe puts it, and each placement of a recipe's own
slot input counts as one node. That bound covers the recipe itself, not what a
reply passes in: a slot placed twice with `maxItems` 40 renders up to 80 nodes
from 40 written. The fence runtime needs its own bound on the expanded size of
a reply, and so does rendering an example.

## Compatibility and stand-ins

`flow.ts` holds the one rule for when one declared type may stand in for
another, and says which way values travel at each position. A giver fits a
receiver when every value the giver's validator accepts is accepted by the
receiver's, written the same way: the same kind at every level (a string stays
a string, an enum an enum, a single-child slot stays single; nothing is wrapped
into a list), with the receiver's bounds containing the giver's. Objects read
strictly refuse fields they do not declare; objects read by name ignore them.

- **In** (props, slots, recipe projections): the reply gives and
  the component reads strictly. A new revision may widen these.
- **Out** (action payloads): the component gives and the old reply reads by
  name. A new revision may narrow fields or add new ones. It keeps every field
  an older revision declared, optional ones included, and never widens one or
  makes a required one optional. Dropping an optional field would let a later
  revision bring it back as another type, which the oldest replies never
  expected.
- **Both** (state-bound props): the view writes the value back into reply state,
  so it must fit each way; in practice the type stays the same.

The rule is transitive in each direction, so a chain of compatible revisions
never reaches anything a direct update from the first one would refuse; this
also holds across removing and reinstalling a pack, since the ledger keeps the
last committed descriptor.

`compat.ts` applies that rule to a new descriptor against the last committed
one. The alias must stay the same; old props keep their positions and names;
new props are allowed only at the end and must be optional; old actions, state
bindings and style leaves must remain. Implementation, purpose, tags, examples
and dependencies may change. Anything else needs a new major with a new alias.

A recipe projection uses the same rule from the recipe's own prop to the
target's prop. A state-bound recipe prop must project into a state-bindable
target prop and fit both ways. A recipe cannot declare actions yet: nothing in a
template raises them, and mapping its components' events is later work.

## Catalog

`catalog.ts` holds immutable snapshots. `applyCatalogChanges` takes a batch of
installs and removals and the revision it was prepared against, validates the
whole resulting catalog and returns either a new snapshot at the next revision
or the issues with the previous snapshot unchanged. A pack is judged by where
the batch leaves it: removing and reinstalling it in one batch is an update and
must still raise its revision. Packs are compared in their JSON form, so a
pack written in code with optional keys set to `undefined` equals its own saved
copy. Snapshot lookups are read-only at runtime and their entries are frozen.

Revisions only rise while a pack stays installed. A pack that was removed may
return at any revision, older ones included; its contracts are still checked
against the ledger, so old replies stay valid. `createCatalogStore` wraps
that so its current snapshot only moves on success. `restoreCatalog` rebuilds a
snapshot from its plain `state` and revalidates it against the running engine,
starting with the ledger: each record must agree with its own descriptor, and no
contract ID or alias may appear twice.

A change is refused, with stable issue codes from `issues.ts`, for: a format or
limit violation, a duplicate contract ID or alias (in any installed pack,
whether or not it is turned on), an alias that once named another contract, a
known contract with a new alias or an incompatible change, a dependency loop, a
missing dependency or bound contract, a native renderer key the engine does not
ship, a duplicate implementation ID, an invalid example or recipe, a pack that
needs a newer engine, a lowered or unchanged revision with changed content, and
a stale expected revision.

The ledger in each snapshot remembers every contract ever committed with its
alias and last descriptor, also after its pack is removed. A reinstall is
checked against it, and an alias never moves to a different contract.

Each change may also name the pack revision it was prepared against
(`expected`, `null` for a pack that should not be installed yet). It is checked
first: a pack that moved since is `stale-pack`, even when the change would
leave it identical. Every change to one pack in a batch names the same
revision, or none. Without it nothing is checked, which is the built-in path.

`maxPackBytes` (1 MiB) and `maxDescriptorBytes` (64 KiB) bound the JSON of a
validated pack and of each descriptor. They are checked when a change brings a
pack in, never on restore, so a lower limit later cannot make a stored catalog
unreadable; an unchanged re-import is not brought in and is not re-checked.

## Importing packs and local custom definitions

Every catalog write is a preview, then a commit that names what was previewed.
The service's preview reports the effect (contracts `added`, `removed` and
`updated`, and each touched pack's revision `from` and `to`) and the installed
revision of every pack it names (`expected`). A commit carries both and is
applied at the head in one transaction: a pack that moved is a `revision`
conflict with the change's effect at the head, and a different effect is a
`preview` conflict. Nothing is announced unless something was committed.

`import.ts` reads the sources first, outside any transaction:

- **A local file** holds one pack. `bb genui-next genui library import
  <file>…` reads each path with the theme packages' reader
  (`shared/package-file.ts`), rooted at the CLI's working directory, as
  `fonts add --file` does. The path, relative or absolute, must resolve
  inside that directory. The file is opened without following a final
  symlink, and must be a regular file no larger than `MAX_FILE_TEXT_BYTES`.
  Its bytes must be exactly those checked. Its text is then sent on. The RPCs
  only take text; the server never opens a path it was sent.
- **An installed provider** answers `packs.get` with `{format: 1}` (see
  `contract/README.md`). The envelope is read like `preset.get`'s; a failed
  call or an `unavailable` answer is an issue on the import. A provider may
  not ship the local `custom` pack. Settings' Add library… offers the
  plugins `genui.import.providers` lists: those that publish `packs.get`
  discoverably (`bb.sdk.plugins.experimental_discoverRpc`), GenUI Next left
  out, by name. A failed discovery is an answer (`ok: false`), not a throw.
  The CLI's `--provider` calls any plugin ID.

Each source has a digest of its parsed packs. A commit reads its sources again
and is a `source-changed` conflict if any digest differs, so it installs
exactly what was previewed. A provider re-import is matched by digest only:
nothing records which provider brought a pack, so importing the same pack ID
from a file or another provider later is an ordinary revision-checked update.
Custom packs do not merge across instances: an export from one instance is
refused by another whose `custom` pack is at a higher revision
(`invalid-revision`). `exportPack` writes an installed pack as stored, and
importing it back changes nothing.

`custom.ts` turns a **definition** (name, optional major, alias, purpose,
props, a template whose `use` names an installed contract by ID or alias, and
examples) into a recipe contract `custom/<name>@<major>` in the local `custom`
pack (owner `local`), created by the first save:

- The template is projected onto contract IDs at the head, and the
  descriptor's dependencies are the contracts it uses directly. The catalog
  then checks the projection: type flow, slots, bounds, cycles.
- The **definition revision** is the recipe's version minor plus one. A
  change raises it; a re-save of the same content does not; saving a removed
  definition continues from the ledger, never from zero, and saving it
  unchanged restores it as it was. An import that changes a recipe in `custom`
  must raise its minor (`definition-revision`), so the count survives export
  and re-import. A new major starts at 0.
- A breaking edit under the same ID is refused by the compatibility rule; it
  needs a new major and a new alias, and the old contract stays until it is
  removed.
- Each save and removal names the Custom pack revision it was prepared
  against, so two editors working from one revision cannot both commit.

Recipe contracts render in fences: see "Recipes in a fence" below.

### The shipped Reports pack and Tests summary

`packs/reports.json` and `packs/tests-summary.json` (see `packs/README.md`)
are a real declarative pack and Custom definition. Their tests run them
through the production entry points:

- `report-pack.test.ts` runs the whole plugin on a fake host
  (`report-world.fixture.ts`). It imports, saves and turns them on through
  the CLI, writes a reply from `genui_prepare`'s answer on the Tests fixture
  (its `rows = ` line and its counts), and checks the reply. It also checks
  the compatible and breaking edits, removal, a Reports revision, and that
  the active set, the CLI, the manager and `genui_catalog` list the same
  callable IDs, before and after a restart.
- `fence/report-replay.test.tsx` renders that reply against the server's
  answers, under the zero-request spies. It covers:
  - the Button picked inside the recipe;
  - a compatible revision;
  - disable and enable;
  - Interactive off with its dependants;
  - the Reports table alone off;
  - removal and save-back;
  - a Reports revision;
  - a send while the summary is off;
  - a restart with a cold reload.
- The table's columns are `genui_prepare`'s `COLUMNS` (`reports/rows.ts`), pinned by a test.

## Library and component commands

`commands.ts` holds `bb genui-next genui library list|show|enable|disable|swap|remove`,
`genui component list|show|preview|enable|disable|bind|save|remove` and
`genui style set|inherit`, over the same service as the manager (`library
import`, alias `add`, is `cli.ts`).

- **Reads as the manager reads.** `library show` and `component show` print
  the manager's own rows (`projectManager`), its details (`projectDetails`)
  and its style cells; `component preview` is the manager's preview
  (`projectPreview`), with the examples written as fences. `component list`
  filters with the manager's `matches` (search, library, type, origin, status,
  overridden; `--pack` is the old spelling of `--library`), and its rows carry
  the manager's fields. Tests in `manager-rpc.test.ts` compare the two answers
  field by field for every library and component.
- **Style writes** plan with `planStyle`, which the manager's `genui.style.set`
  also calls: the same refusals (`invalid`, `unsupported`; an unknown
  component is `unknown_component` here and `unsupported` in Settings) and
  the same path, `genui.style.<leaf>` or `genui.componentStyle.<id>.<leaf>`.
  `style inherit` removes the person's own value (`styleCell`'s `own`), so it
  is separate from `radius`'s own value `inherit`. Each is a selection write
  with the tokens below; its effect is described in words, not as components
  gained or lost.

- **Selection writes** (enable, disable, swap, bind, component enable and
  disable) plan one change from the head: the complete `genui.libraries`
  list, `genui.components.<id>` for each component whose choice changes, or
  `genui.bindings.<id>` (`canonical` inherits it). The service previews it against the basis
  `{epoch, revision}` and commits it only with that preview. A break is
  refused unless `--disable-dependants` adds `genui.components.<id> = false`
  for each broken ID to the same write.
- **Catalog writes** (remove, save, component remove) are locked to the pack
  revisions they name, as the import is. Removing a library others depend on
  is refused by the catalog; the command names the dependants.
- **Tokens.** `--preview` prints a token: base64url of `{v, kind, basis,
  digest}`, where `digest` is the SHA-256 of the canonical JSON of the change
  and its effect, lists sorted. `--expect` re-plans the change at the head,
  previews it against the token's basis (the store refuses another epoch or a
  written path touched since) and commits only if the digest still matches.
  The service re-checks the preview inside the write's transaction either
  way, so a token grants nothing.
- Refusals are `PluginCliError`s with stable codes, exit 1; usage errors exit
  2 plugin-wide (`usageErrorExitCode` in the root `server.ts`).
- **The manager** (`manager-rpc.ts`) runs the same write cores
  (`selectionResult`, `catalogResult`) behind `genui.selection` and
  `genui.library.remove`: an intent (`enable`, `disable`, `swap`, `bind`,
  `components`) with `preview` or `expect`, answered with the command's JSON
  value or its refusal's code, message and hint. So Settings and the CLI make
  the same change and refuse alike. `genui.manager` reads the rows
  (`manager.ts`): totals over the whole catalog, libraries, components with
  why each is inactive, and style with each value's source;
  `genui.manager.details` reads one component's signature, dependencies,
  dependants, implementations, examples and definition, and for a custom
  recipe the definition to edit (`custom.ts`, `definitionOf`: its template
  in contract IDs, so saving it unchanged changes nothing). `genui.style.set`
  writes one shared or per-component style leaf, or inherits it with `null`.
  `genui.manager.preview` (`manager-preview.ts`) answers the active set a
  fence would render against with one component, an unsaved definition
  (`service.draftCatalog`, in memory) or the Style section's sample (a card
  holding text, a slider and a button), turned on with what it and its
  examples need, plus each example as fence source. It writes nothing.
- **The example gallery** (`gallery-rpc.ts`, `gallery.ts`, schemas in
  `gallery-model.ts`) reads every installed example, of inactive components
  too, and writes nothing. `genui.gallery` answers index pages in the
  manager's order, cut from one projection per stamp. Every page carries
  the manager's stamp, and a later page asked for at an older stamp is
  refused as `stale`, so the reader restarts.
  `genui.gallery.examples` answers one component's examples with their
  sources and the preview's active set. Each example's state comes from
  everything it needs: its root, the components its slots use and all their
  dependencies. **Usable** means drawable with the actual active set as
  replies receive it and written by the agents' writer with
  `genui_examples`' lookup. Past the reply's size cap (`too_large`), nothing
  is usable and each example carries that reason. **Preview only** means
  drawable with the manager preview's set. It names every blocker with its
  pack and whether its own switch is off, so a component that is both in a
  library that is off and turned off itself is named for both. **Cannot
  render** gives a reason and no source.
  Example-only children count for that example alone. An example's key is
  its contract ID, a digest of its title and props, and an occurrence
  number, so a reorder or rebind keeps it. `isCurrentExamples` drops a late
  answer for another component or stamp.
- **Settings → Generative UI** shows the manager as two sections after
  Availability: Components (`components-section.tsx`) and Style
  (`style-section.tsx`), with the words and filters in `manager-model.ts`.
  A preview draws through the fence's own body (`FencePreview`) against the
  preview's active set, with no fence place and no thread, so moving a
  Slider or pressing a Button in it keeps nothing and stages no answer.
  Add library… takes files or an installed plugin: a check is
  `genui.import.preview` for the source on screen. Every asynchronous call
  (a file read, the plugin list, a check, an add) goes through one
  `settle(token, …)`; the token is this opening of the panel and the
  selection's generation, which every change of source, files or plugin and
  every Check moves on. An answer reaches the panel only while its token is
  current, so a late one changes nothing there: no review, busy state, error
  or closing. Add commits only the review checked under the current
  generation. An add's install stays even when its answer is late, and the
  list shows it when it reads again. A thrown add says it could not confirm
  the add, since a lost reply can follow an accepted write.
  When a plugin's answer moved before Add (`source-changed`), the review goes
  and the plugin stays chosen, to check again.
  The custom editor (Add custom component…, or Edit… on a custom row, which
  keeps the name and major) saves only the text its last check answered:
  an edit drops a check still running, and the text is read-only while a
  check or save runs.
- **Style draws.** The answer's `style.perComponent` reaches the native views
  through `FenceLookContext` (`fence/look.ts`), apart from the library, so a
  style edit re-renders without a rebuild. Each view maps the leaves its
  contract supports to classes (density: padding and gaps; radius: corners,
  `inherit` following BB's; surface: a card's fill and elevation; border:
  card, input and button outlines; accent: the slider's highlight) and names
  what it applied in `data-gnx-look`. The defaults draw what the views drew
  before style existed.

## When the engine cannot serve a pack

Checks are structural (format, IDs, aliases, ledger, compatibility, cycles,
dependencies, recipes, examples), which always refuse, or environmental (a
native renderer the engine does not ship, a newer engine required), which
depend on the running engine. A change refuses environmental problems only in
the packs it brings in. An installed pack the engine cannot serve is marked
**unavailable** instead: it stays installed and in the ledger, so its IDs and
aliases stay reserved and choices keep their references; its contracts and
those that depend on them are not callable, and a binding whose renderer is
missing is unavailable on its own while the canonical implementation keeps
working. Under an engine that serves it again, the pack is available with no
edit.

Each engine version names the capability it adds: 1.1.0 honours
`stateBindings`, and 1.2.0 honours declared `actions`. `requiredEngine(pack)`
in `catalog.ts` is the one rule: it raises a pack's `minEngineVersion` to the
newest capability its components use, since an older engine would render
them without it. An install asking for less is refused, and a pack already
installed that asks for less is unavailable at the next start
(`buildSnapshot`), with the reason, and kept in the catalog.

## The active set

`active-set.ts` resolves which installed contracts can be called, through
which implementation and with which style, from one catalog snapshot and one
`Selection`: the libraries (pack IDs) that are on, sparse per-contract choices
and bindings, and style. A contract is callable when it is available, its
library is on, its own choice (or its descriptor's default) is on, and
everything it depends on is callable. Choices are keyed by contract ID, so they
survive a library being off and wait, reported as pending, for a pack that
installs them. A chosen binding that is missing or unavailable falls back to
the canonical implementation and is reported. Style is the five settings
`density`, `radius`, `surface`, `border` and `accent`: each component gets a
value for the ones it supports, its own over the shared one over the default.
`diffActiveSets` gives what a change gains, loses, breaks and rebinds.

## Persistence

The selection lives in the appearance store as paths (`paths.ts`), registered
as the preset section `genui` in `features/settings.ts`:

| Path | Kind | Value |
| --- | --- | --- |
| `genui.libraries` | personal | the complete list of pack IDs; `[]` turns every library off |
| `genui.components.<id>` | personal | on or off |
| `genui.bindings.<id>` | personal | the implementation ID |
| `genui.style.<leaf>` | themed | one of the leaf's values |
| `genui.componentStyle.<id>.<leaf>` | themed | one of the leaf's values |

A family key is the whole contract ID, dots included. Personal paths are always
written to the base and resolve base over a theme's suggestion over the
default, so a theme switch never undoes a choice; `SELECTION_KIND` is the one
place that decides it. Nothing is seeded into the base, so a theme's library
suggestion applies until the person chooses.

Installed packs live in `genui_catalog_revision` (`persist.ts`): immutable
revisions, each recorded with the engine it was resolved under. Every
appearance revision names its catalog revision. On start, an empty table gets
the built-in packs (`engine.ts`), and a head recorded under another engine
gets a new revision, which the appearance head is rebased onto; so one catalog
revision always means one active set.

`service.ts` reads and writes through the store. A read resolves the active set
from the head revision and its catalog revision in one transaction. A selection
write is checked and carries the preview the person confirmed; inside the
write's transaction the set is resolved before and after at the head, a write
that breaks a dependant is refused with the broken IDs, and one whose effect
changed since the preview (a concurrent toggle, a catalog change, a theme
switch) conflicts with the fresh preview. A reset must list every choice the
base holds when it commits. A catalog change re-applies packs fetched
beforehand to the catalog head, records the revision and rebases the head; a
manager import can carry its own preview.

## Built-in packs

`engine.ts` (engine 1.1.0) ships two packs, both on by default, so
`genui.libraries` defaults to `["core", "interactive"]`. Someone whose base
or theme already holds an explicit list gets a built-in it does not name
installed but off.

- `core`: `CoreCardV1` (`core/card@1`), `CoreStackV1` (`core/stack@1`) and
  `CoreTextV1` (`core/text@1`), with the native renderers `core.card`,
  `core.stack` and `core.text`. The card honours density, radius, surface
  and border, and the stack density.
- `interactive` (engine 1.1.0 or later): `InteractiveSliderV1`
  (`interactive/slider@1`: label, value, min, max, optional step; `value`
  binds state) and `InteractiveMetricV1` (`interactive/metric@1`: label,
  value, optional unit), with the native renderers `interactive.slider` and
  `interactive.metric`. See "Reactive state" below. The slider honours
  density, border and accent, and the button radius and border.

- **Every start** (`persist.ts`, `prepare`) installs each built-in that is
  missing or older than shipped, leaves an identical or newer one alone, and
  writes a new catalog revision only if something changed. A built-in that
  does not apply never fails the start: the head stays as it is, and
  `builtinIssues(db)` holds the reasons.
- **Catalog changes** (`applyCatalogChanges` with `builtins`) cannot remove a
  built-in (`builtin-pack`) or install it other than exactly as shipped.
  No other pack may claim an alias a built-in ships (`reserved-alias`);
  other names that merely start with `Core` are fine. Turning a built-in
  off is `genui.libraries`.

## Bundle budget

GenUI may add at most 400,000 raw bytes of JS to the shell: `dist/app.js`
plus every chunk. The paired build measures that. Rerun it whenever a pack
is added or grows, and before you merge anything that may change the
bundle. Run it with Node 22.18 or later (plain `node` runs the first step's
TypeScript):

```
npm run paired-build
```

The script runs in two steps:

1. `scripts/paired-build.run.ts` takes the committed `HEAD` and refuses a
   checkout with tracked changes. It makes two copies with `git archive` and
   installs dependencies once from the lockfile. The shell copy gets
   `SHELL_EDITS`:
   - `omitGenui` removes GenUI's app feature from `features/app.ts`;
   - `omitGenuiSettings` removes GenUI's preset section from
     `features/settings.ts`, which would otherwise keep GenUI's paths,
     schema and built-in pack descriptors in the shell's `app.js`;
   - `shellGitignore` adds `features/genui/` to `.gitignore`, because BB
     builds `app.css` by scanning the whole plugin directory for Tailwind
     classes, skipping ignored files.

   Each edit throws if its file no longer has the expected shape. The other
   copy stays as committed. Then it runs the host's `bb plugin build .` in
   each.
2. `scripts/paired-build.gate.test.ts` checks the results:
   - both builds come from the checkout's current commit;
   - none of GenUI's markers (its settings paths, the core pack, the OpenUI
     runtime, the fence frame) is in the shell's `app.js`, and each is in
     the GenUI build's; likewise a GenUI-only class in `app.css`;
   - both builds report the same BB and SDK. The artifact format is recorded
     but not compared: the builder writes 2 when it emits chunks, and only
     the GenUI build has one, lang-core's empty `ci-info` orphan;
   - the raw JS delta (`app.js` and chunks) is within the budget.

   It records `app.js` (raw, gzip, sha256), `app.css`, every chunk, each
   built-in pack's descriptor size and the packs delivered outside the
   bundle. It writes `result.json` and `summary.md` beside the builds (in
   `GNX_PAIRED_OUT`, or `gnx-paired-build` in the system temp directory).

`scripts/paired-build.test.ts` fixes the budget check, the shell edits and
the measurements in place, and `npm test` runs it. A pack delivered outside
the bundle goes in the gate's `separatePacks`. Its bytes are recorded but do
not count toward the delta.

## The OpenUI language runtime

Fences are parsed and rendered with `@openuidev/react-lang` and
`@openuidev/lang-core`, pinned and audited (top-level README, "Installing
dependencies"). Application code imports only these values from them:
- for rendering, `Renderer`, `useRenderNode`, `createLibrary` and
  `defineComponent` from react-lang, and `createStreamingParser` from
  lang-core. `useRenderNode` lets the fence render its tree without
  react-lang's default content wrapper, which writes inline styles;
- for the agent checker, `createLibrary` and `defineComponent` from
  lang-core, which build its library schema so the server bundle carries
  no React or react-lang; the build scan checks that;
- for `$variables`, `reactive`, `useStateField`, `useIsStreaming` and
  `useDataSources` from react-lang, and `evaluateElementProps` and
  `isReactiveAssign` from lang-core. They evaluate and read state; none
  parses.

`openui-imports.test.ts` fails on any other value import, re-export,
`import()` or `require`. Type-only imports are allowed.

`createParser`, `parse`, `validate` and `parseMessage` carry lang-core's
runtime telemetry. In a browser it never sends, but on a server it sends a
sampled capture once `OPENUI_RUNTIME_TELEMETRY_ENABLED` is set. **Any server
code that parses (the checker, for one) uses `createStreamingParser` too,
and never sets that variable.** `telemetry.test.ts` checks both in Node. Its
positive control, through `createParser`, proves the stubbed `fetch` would
see a capture.

## The fence scanner

`fence-scan.ts` is the only way fence source reaches lang-core. lang-core
preprocesses what it is given (it keeps only code-fence blocks, strips
comments, accepts both quote styles and clamps bracket depth). It also
expands a reference chain that ends in an undefined name once per path, so
20 levels take seconds. So the scanner accepts a small grammar (written out
at the top of the file), counts what it recognized, and writes it out again
as normalized text: one `name = value` per line, strings as JSON with the
characters lang-core looks for escaped. Only that text is parsed and
rendered; anything outside the grammar refuses the fence, with a line and
column.

- **Accepted and dropped:** `\r\n` line ends, indentation, blank lines, and
  `//` or `#` comments outside strings. None of them reach the text.
- **`$variables` and number expressions:** `$name = number` declares a
  variable with a number default. A component's argument may be a
  variable or an expression of numbers and variables with `+ - * /`, unary
  minus and parentheses; nowhere else. A variable read but never declared
  is listed (`undeclaredState`); the pre-pass refuses it once the fence is
  complete.
- **Refused:** anything else outside the grammar, including backticks (so
  any nested code fence), `$` not starting a variable, `@`, `?`, `.`,
  comparisons, `/* */` and a lone `\r`. Also
  refused: a closing bracket without its opener, a line break inside a
  string, a name defined twice, `true`/`false`/`null` as a statement name,
  `Query`/`Mutation`/`Run`/`Set`/`Reset`, and a reference cycle.
- **Limits** (`FENCE_LIMITS`), on every statement with each reference
  occurrence expanded and an undefined name counted as one leaf:
  - 32 KiB of source;
  - 400 components, nested 24 deep;
  - 4000 values, nested 64 deep;
  - 16 `$variables`, and 32 parts per expression with parentheses nested 8
    deep.
- **Streaming:** an incomplete last statement is held back (`pending`), and
  so is a last value that may still grow (`a = 12`). Completeness never
  depends on a trailing newline. Once the fence is complete, an incomplete
  statement refuses it.

`fence-scan.test.ts` holds the table. `fence-scan.property.test.ts` runs
2,000 seeded generated inputs. For each one it checks that lang-core's own
`split(tokenize(text))` gives exactly the scanner's statements, and that
lang-core's parse stays within the scanner's counts.

## What a fence renders against

`genui.activeSet` (`server.ts`, read-only) projects one read of the genui
service for rendering (`active-answer.ts`):
- the stamp and catalog revision;
- `enabled`, which is always true until `genui.enabled` lands;
- the callable native contracts' signatures, renderer keys and the props
  they bind to state (`stateBindings`);
- the callable recipes (`recipes`): each one's signature, state bindings,
  template as stored (every `use` a contract ID callable in the same
  answer) and expansion (`nodes`, `depth`, and per slot input its
  `placements` through any forwarding and the level its content lands at);
- every installed contract that is not callable, with its reason
  (`component-off`, `pack-off`, `dependency-off` or `renderer-missing`;
  a `pack-off` one also names its `library`), plus removed contracts the
  ledger knows (`removed`), by alias and ID only: the ledger keeps their
  descriptors, so removing a pack, or an update that drops contracts, brings
  the list back within the cap;
- the resolved style, apart from the library;
- the built-ins' issues.

It carries signatures only. Past `ACTIVE_SET_MAX_BYTES` (512 KiB of JSON) the
lists are dropped and `too_large` is reported. A contract that is only turned
off keeps its signature, so turning components or libraries off does not
shrink the list. The 100-contract acceptance
catalog's answer is about 26 KB.

`createGenuiService(db, store, catalog, { publish, log })` calls `publish`
once after each committed write, reset or catalog change, with the committed
stamp. The server publishes `appearance:changed`. Previews, no-ops,
refusals and conflicts publish nothing, and a throwing `publish` is logged,
never turning a committed change into an error.

## Rendering an openui-lang fence

`app.tsx` registers two things. An invisible overlay, `genui-sync`, keeps
the window's active set current: it uses `useSyncedRead` on
`appearance:changed`, coalescing bursts, and feeds `active-store.ts`. A code
fence renderer, `openui-fence`, handles the `openui-lang` language. A fence
is a pure function of its code, its status and the store's snapshot. It
never calls RPC, `fetch` or `import()`.

- **The store** keeps three keys. The library key covers the callable,
  recipe and stand-in projections, renderer keys and templates included; the OpenUI library is
  rebuilt only when it changes. The style key re-renders without a rebuild.
  The status key covers `enabled` and `issues`. A snapshot with all three
  unchanged notifies no fence.
- **The library** (`fence/library.tsx`):
  - a callable alias gets its real signature and its native view
    (`fence/views.tsx`), inside a per-node boundary;
  - a callable recipe gets its own signature and draws its template
    (`fence/recipe.tsx`), inside a per-node boundary of its own;
  - an unavailable alias gets a stand-in with the same signature, saying
    why it is not shown, with its siblings rendered around it. The cause is
    the same for the person and for an agent (`NOTES` in
    `fence/vocabulary.ts`): a component off on its own says "`<Alias>` is
    turned off."; one whose whole library is off says "`<Alias>` is
    unavailable because the `<id>` library is turned off.", since turning
    the component on cannot help while its library is off. Only then does
    each surface add a hint (`HINTS`): the stand-in, which renders plain
    text, adds "You can turn it on in GenUI Next → Generative UI →
    Components." (the settings as labelled; a row pins the labels); the
    agent tools (`genui_catalog`, `genui_examples`, `genui_check`) add "To
    turn on the library, use `` `bb genui-next genui library enable <id>` ``."
    A removed alias, listed without a signature, gets a stand-in that takes
    any arguments, as many as a component may declare (16), checking none:
    an old reply that names it shows "`<Alias>` is no longer installed." in
    its place, whatever it passed. A call with more arguments than that is
    refused with the note and "No call takes more than 16 arguments.", not
    lang-core's count of the stand-in's placeholders.
- **The pre-pass** (`fence/prepass.ts`) runs on every chunk:
  1. the scanner;
  2. unknown names refuse the whole fence;
  3. a `$variable` read but never declared refuses the fence once it is
     complete; while it streams, the fence waits;
  4. the normalized text is parsed, the parse is walked against an
     allowlist, and a second count checks the scanner. Queries, mutations
     and top-level expressions refuse. A variable or expression may only be
     the whole value of a prop of its type (the line and alias are reported
     otherwise): a number expression of a number prop, and text joined with
     `+` (`"Level " + $level * 2 + "%"`) of a string prop; a removed alias's
     stand-in, having no signature, takes either. It holds only
     declared variables, numbers, text, `+ - * /` and negation, and text is
     in no operator but `+`. A custom recipe takes no variable or expression yet, and
     binds none;
  5. once the fence is complete, a parse error or a missing root refuses it;
  6. a slot given what it does not take refuses it, by the catalog's own
     rules (`slotProblems` in `fence/vocabulary.ts`), saying where and how
     to repair it:
     - a list in a single slot, once whatever it holds ("BoxBoxV1.aside is
       a list. Pass one CoreCardV1 directly."; "Pass one component
       directly." where any is taken, "Pass one component directly
       (CoreTextV1 or AcmeGaugeV1)." where several are);
     - more components than a list slot's maxItems, counted through nested
       lists ("CoreStackV1.children has 51 components. Use at most 50
       here.");
     - then each child a slot that lists the contracts it accepts does not
       take ("Item 2 in CoreStackV1.children is CoreCardV1. Use CoreTextV1
       here."; a single slot's note has no item number).
     A recipe call is held to its own slots' rules. A stand-in's children
     are not checked, since its note shows in their place. Once the
     parent's statement is complete this refuses while streaming too,
     since more text cannot fix it;
  7. an unavailable root refuses it.

  A rendered decision carries each variable's declared default and its
  writer signature: the sorted `contract#prop` of each callable binding to
  it. A variable nothing writes is a constant.

  While streaming, errors that more text could fix are not shown.
- **What a fence shows** (`fence/fence.tsx`):
  - before the first answer: the source with "Components are loading";
  - after a failed first read: the source with "Components are unavailable
    right now";
  - with generative UI off: the source only;
  - with nothing on, or with an issue such as `too_large`: the source with
    the reason;
  - when refused: the diagnostics above the source;
  - while streaming with nothing complete yet: a small placeholder;
  - otherwise the rendered tree, plus "The reply ended before this block
    closed" for an unclosed fence.

  A fence-level boundary catches anything outside the nodes, so nothing
  reaches the host's.
- **The DOM:** views use only `div`, `section`, `header`, `h3`, `p`, `span`,
  `ul`, `li` and `button`, and the Slider's `label` and inputs, with `class`,
  `role`, `aria-*`, `data-*` and the inputs' own attributes, a button's
  `type` and `disabled`, and one `id` on a card's status line. A prop only
  ever becomes text. The tree is evaluated by the fence
  (`evaluateElementProps`) and rendered through `useRenderNode` rather than
  react-lang's default content, which writes inline styles.
- **Replay** (`fence/fence-memory.ts`, `fence/fence-state.tsx`): each fence
  is keyed by message id, language and ordinal, and remembers in
  `localStorage` (bounded, least recently used first) the normalized
  program's hash, its settled height per width and its components' local
  state.
  - One frame element, `data-gnx-fence-frame`, wraps every state and is the
    only element measured. It carries the host's stream status as
    `data-gnx-fence-status` (`streaming`, `closed` or `unclosed`), which the
    live stream check reads.
  - A rendered, complete fence's height is kept once it has been still for
    250 ms and two frames. A height the record already holds as its newest
    at that width is not written again, so a finished fence that mounts
    again after a reload, or is measured again at the same size, leaves its
    record alone (a stream elsewhere on the page sees no write from it).
  - On a later load at the same width with the same program, the frame holds
    that height, empty and `aria-busy`, with a visually hidden "Components
    are loading.", until the card or the source shows. A known fallback ends
    it at once. After 3 s, the source shows with the visible note. The
    placeholder's `height` is the only inline style a fence writes.
  - A view keeps state with `useFenceState(initial, { persist })`, applied
    only under the same contract (`id@major`) and kept while another major
    or a stand-in shows. A value persists only when the view says the
    contract allows it; otherwise it lasts for the session. Nothing is kept
    while the fence streams. A kept value is read only under the same
    settled program (its code); hooks on one entry follow each other's sets
    (`memory.watch`).
  - A different settled program for the same fence (edited, regenerated)
    mounts fresh views, so nothing of the old one carries over. The
    stream's close is not a change.
  - Tests call `fenceMemory.dispose()` in teardown, so a test's pending
    flush never writes into the next test's storage.
  - **Sent answers** have records of their own: a fence's `@` entries
    (`@answer`) live under `gnx.fence.v1:@<fence key>`, apart from the card
    record (heights and card state). Fence keys never start with `@`. The
    census, budget, flush and expiry cover them as any record; eviction takes
    every card record before any sent record.
  - **Clearing it** (Settings → GenUI Next → Generative UI → Remembered card
    data, `clear-memory.tsx`): one button, then an inline confirmation.
    Clear runs `fenceMemory.clearAll()`. It drops this window's card records
    (pending writes, cache, session state; a pending sent answer stays
    queued), then works on storage as it is now:
    - Every card record is listed and read fresh, removed, and read back.
      A sent record is never read, written or removed, so an answer another
      window sends at any moment of a clear survives it, whether or not that
      window lives to hear of the clear: an answered card stays answered.
    - Any refused step (storage access, including a localStorage getter
      that throws; the list; a read; a removal; the read-back) makes the
      clear incomplete, and a key that cannot be read is left alone.
    - It then sets and at once removes `gnx.fence-clear.v1`. Every other
      open window hears a `storage` event and removes the card records it
      holds the same way, undoing a flush of its that landed between the
      clear and the news. The notice is one-way: the clearing window knows
      it sent it, not that the others finished.
    - Each window's `clears()` then goes up; a mounted fence keys its
      program on it, so its store and views read again and show the starting
      values. Heights are kept again at the next real size change. Any
      `localStorage.clear()` on the origin counts as a clear too: every
      window's cards remount.
    - A window listens for that event only while the plugin is on: the
      Generative UI overlay holds `fenceMemory.listen()`, so turning the
      plugin off leaves no `storage` listener on the page
      (`fence/fence-listeners.test.tsx`). Turned back on, the window
      rereads the card records it had taken from storage, since a clear may
      have gone by unheard; pending writes, cards never stored, session
      state and sent answers stay.
  - The result says whether storage let the clear finish. `cleared`: no card
    record is left and the notice went out; the section gives the count of
    cards (a card record, stored or in memory, or session state).
    `incomplete`: `remaining` card records are still stored, or null when a
    refusal hid what is there. `unannounced`: done, but the notice could not
    be written. The last two show an alert saying what happened, with no
    count, and Clear again retries. `fence-memory.test.ts` pins the clear in
    one table of every refusal, run with each of two windows clearing, which
    checks the sent record byte for byte at every step.

## Reactive state

A fence program can declare `$variables` and bind them (design: the
reactive Slider and Metric):

```
$level = 40
root = CoreCardV1("Volume", [slider, metric])
slider = InteractiveSliderV1("Level", $level, 0, 100, 5)
metric = InteractiveMetricV1("Doubled", $level * 2, "%")
```

- **Binding.** A prop listed in its contract's `stateBindings` is reactive
  (`reactive()` in react-lang): passed a whole variable, the view writes it
  with `useStateField`. Any other number prop that reads variables is
  evaluated on every store change. There is no request, ever: no Query,
  Mutation or `@` call, and the Renderer's `toolProvider` is null.
- **Kept state.** Each variable some component writes is one fence-memory
  entry, `$name`, under its writer signature. Numbers persist; anything
  else would last the session. At mount (or at the stream's close) the kept
  values go in once as `initialState`, and each later change goes out
  through `onStateUpdate`. Nothing is written on mount or while streaming.
  A signature change (a Slider turned off, another major) mounts a fresh
  store; turning the Slider back on restores the value.
- **First render.** react-lang's store fills after the first commit, so
  until then the fence reads a variable as the kept value, then the
  declared default.
- **The Slider** (`fence/views/slider.tsx`) pairs a labelled native range
  with a text field for exact entry ("Level" and "Level, exact value"),
  which is also the readout. Arrows move one step, Home and End go to the
  ends. Typing is a draft until Enter or blur commits a valid value once;
  an invalid one says why beside the field, and Escape restores. Clamp and
  snap only change what is shown, never what is kept. It is disabled while
  the fence streams, and a range that is not one (min not below max, a step
  not above 0) shows that the node could not be shown.
- **Text bounds** (`fence/bounds.ts`). After evaluation, every string an
  element's prop holds, literal or joined with `+`, is cut to the prop's
  `maxLength`, never between the halves of a surrogate pair, before any view
  sees it. A joined value moves with the state, so it is cut, never refused.
- **The Metric** (`fence/views/metric.tsx`) shows its label and the
  formatted value as plain text, on every change.
- **Numbers** (`fence/numbers.ts`) follow the page's locale (`<html lang>`,
  else the browser's): ordinary grouping, Latin digits, a safe integer in
  full, anything else to 15 significant digits. `%` is percentage points in
  the locale's spacing; another unit follows a no-break space; Infinity and
  NaN show "—". Typed entry reads the same format back.
- **Announcements.** One polite, atomic status region per program with
  variables, empty at first. After a commit (a pointer release, a keyup
  after held keys, an exact-entry commit), it says "label, value" for each
  Metric whose result changed, in document order ("label, no value" for a
  result that is not finite). Mount, restore, remount and streaming are
  silent.

## Recipes in a fence

A Custom recipe call renders from the answer alone: no request, no import.

- **Calls** are checked against the recipe's own signature, with the same
  lang-core diagnostics as a native call. A recipe slot that lists the
  contracts it accepts is held to them like a native slot, with the same
  words, in the fence and in the agent check. The catalog already holds a
  slot input forwarded into a restricted slot to accept no more than that
  slot, so the recipe's own list is the rule.
- **Drawing.** The template expands on each render:
  - `{input}` takes the call's prop, left out while missing or streaming;
  - `{value}` is the literal;
  - a node is the view its contract's callable entry names now, so a
    binding swap applies inside recipes too;
  - a nested recipe expands in place.
- **Boundaries.** Every node drawn has its own boundary, and so does the
  call itself. So a template that throws as it expands shows
  "`<Alias>` could not be shown.", never what an earlier library drew.
- **Fallbacks.**
  - A recipe whose dependency is off is `dependency-off`: Source with
    "`<Alias>` needs a component that is turned off." as the root, a
    stand-in nested.
  - A recipe whose expansion reaches a contract with no view here stands in
    naming the first one: "`<Alias>` needs `<Component>`, which this
    version of GenUI Next cannot display.", with no advice to turn anything
    on. The fence and the agent check use the same words.
- **Bounds.** The fence's element and depth limits count a call as its
  full expansion. That is the recipe's own nodes, plus each slot's content
  times the places the expansion puts it, at the level it lands. Content
  given to a slot the template never places adds nothing, but is still
  walked and bounded.
- **Identity and drafts.**
  - A drawn node is `<call>~<template path>`, with `/` where the path
    enters a nested recipe's template.
  - Its contract is the chain from the called recipe down, for example
    `custom/outer@1>custom/inner@1>core/text@1`.
  - A compatible revision keeps the state of every node whose path and
    contract are unchanged, even if the revision changed what that node
    means. State at a moved node is not applied, but kept.
  - A breaking change needs a new major and alias, which is a different
    program, so nothing applies across.
  - Expanded IDs are long, about 100 characters, so one fence's 4 KiB
    record holds about 30 stateful expanded nodes before values stay for
    the session only.
- **Slots placed more than once.** A reply's child passed to a slot that
  the template places twice is one reply node drawn twice. Both copies have
  its identity and read one draft entry, and stay in sync live: a change
  through one shows in the other without a remount (`memory.watch`). Two
  mounts of one settled fence (the same reply open twice) sync the same
  way.
  - While the fence streams each copy is plain local state, so copies can
    diverge. When the stream closes, every copy takes the kept value, or
    its initial one, so they show one value; nothing from streaming is
    kept.
- **No `$variable` yet.** A recipe call is refused while a `$variable` or
  expression is its argument or is used by any component placed inside it
  (lang-core marks the call dynamic either way): "`<Alias>` is a custom
  component, which cannot take $variables or expressions yet: not as an
  argument, and not in the components placed inside it."

## Agent tools

`agent/` answers four agent tools from the same component list a fence
renders against: `genui_catalog` (search, or one exact describe),
`genui_examples`, `genui_check` and `genui_prepare` (a test report as a
block to send; see [Preparing a Tests report](#preparing-a-tests-report)).
`agent/tools.ts` exports their definitions as
`genuiAgentTools({ read, issues, eligible, reports })`; `agent/register.ts`
registers them behind the gate below.

- **One read.** Each call checks `eligible` first, then makes exactly one
  genui service read and answers from it (`agent/context.ts`).
- **The revision token, `rev`.** `<catalogRev>.<hash>`, where the hash covers
  the plugin version, the library key and the status key (`enabled` and the
  issues a fence shows). The hash alone decides whether a check is stale: it
  moves exactly when a fence could read a source differently, and not for a
  style edit or a catalog change (tags, purposes) that leaves the library
  alone. The catalog revision before it is for reading. It names a version of the list and
  grants nothing.
- **One vocabulary.** `fence/vocabulary.ts` decides what each name means
  (callable, a recipe with the expansion the bounds count, a stand-in with
  its note, or unknown) for both the app's
  library and the server's (`agent/vocabulary.ts`, built with lang-core
  alone). A test holds their schemas and stand-in maps equal under each
  catalog state, and a property test (`agent/parity.property.test.ts`) holds
  the two pre-passes equal on generated sources.
- **Search** ranks an exact alias or ID first, then an alias prefix, a tag,
  then the rest, ties by alias. Pages carry a stateless cursor with the
  query, the offset and a key over everything search reads, so a page after
  any change to the list is refused `stale-cursor` rather than mixed.
- **Examples** are written as fence source, one statement per node
  (`root = CoreCardV1("Status", [n1])`, `n1 = CoreTextV1("All good.")`),
  `null` for an omitted optional before a given one.
- **The check** refuses a stale `rev` with the current one, and a list
  fences cannot render. Otherwise it runs the fence's own pre-pass on the
  server vocabulary, placing each refusal by line and column (a child a
  slot does not take among them), then refuses calls to stand-ins: the
  fence draws a note there, but an agent should not write one.
- **Answers** are plain text whose first line is a stable code: `ok <rev>`,
  `diagnostics <rev> <count>`, `unavailable <rev> <reason>` (a report not
  shown, with a block that says why), or `refused: <reason>` (an error
  result: `stale`, `not-eligible`, `unavailable`, `bad-cursor`,
  `stale-cursor`, `unknown`, `vocabulary-missing`, `cancelled`,
  `internal-check`). Every answer is at most 8,192 UTF-8 bytes; each part
  that could pass it says what it left out.
- **From the command line.** `bb genui-next genui check FILE [--rev REV]`
  and `genui examples ID… [--max N]` (`agent/cli.ts`) give the person the
  same answers: the same read (`readAgentView`), the same cores (`check`,
  `examplesOf`) and the same text writers, so the human output is the
  tool's text. `--json` is the core's whole result, past the tools' 8,192
  bytes. There is no agent gate. `check` takes the current rev unless
  `--rev` names one, reads FILE inside the working directory, and exits 1
  with diagnostics. Refusals carry stable codes: `check_stale`,
  `check_unavailable`, `examples_unknown`, `source_too_large`,
  `file_unreadable`.

## Preparing a Tests report

`genui_prepare` (`{ kind: "tests", path }`) turns a vitest or jest JSON
report (`--reporter=json`) into a block the agent sends in its reply, before
it replies. The block is a Core Card holding a summary Text and a Table with
the rows inline, the Source in its footer; the fence renders it like any
other block and has nothing to request. Durable references to a report are
not supported: the rows are in the block.

- **The path** names one of two roots, each resolved on the call:
  `$BB_THREAD_STORAGE/…` the thread's storage (`threads.storageLocation`),
  a relative path the workspace of the thread's environment, an absolute
  path the root that holds it (the deeper one when both do). The workspace
  is used only when the environment is this project's, `ready`, `active`
  and on an active host; otherwise `unknown-environment`. No other folder is
  read.
- **The read** (`reports/source.ts`) checks the path against its root
  lexically first, then reads it on the root's own host with an absolute
  path inside an absolute root (`files.read` with `rootPath`). Symlinks are
  the host's to resolve: it realpaths the root and the target and refuses a
  target outside the root, or a root that is itself a symlink. A report over
  2 MiB is refused (`too-large`), and so is content that is not UTF-8
  (`not-text`). The host reads a file whole before the size check (up to its
  own 25 MiB limit), since BB has no stat call.
- **The parser** (`reports/tests.ts`) reads only the vitest/jest JSON shape,
  walking at most 5,000 files and 20,000 assertions; past either, the
  counts say "at least". A failure without a line is located from its
  first app frame in its own file.
- **The rows** (`reports/rows.ts`): failures first, then skipped, then
  passed; columns Status, Test, Where (relative to the root, else the
  report's folder, else its last two parts) and Message (the first line,
  colours stripped). Cells are cut to 20, 100, 80 and 140 code points, then
  to the Table's 200 UTF-16 units. At most 50 rows, and no more than keep
  the answer within 8,192 bytes; the caption says how many are shown.
- **When the report is not shown**, the answer is `unavailable <rev>
  <reason>` with a Card that says why and names the Source: `not-found`,
  `not-a-file`, `outside-root`, `unknown-environment`, `root-unavailable`,
  `host-unavailable`, `too-large`, `not-text`, `invalid-report`,
  `unsupported-format`, `empty-report` or `read-failed`. This is not an
  error result: the agent still has a correct block to send.
- **Refusals** (error results): `not-eligible` (nothing is read),
  `vocabulary-missing` when Card, Text or Table is off (the file is not
  read), `cancelled`, and `internal-check` if the written block ever fails
  the check `genui_check` makes.
- **Licence.** `reports/tests.ts` is adapted from
  [ComicBit/bb-plugin-genui](https://github.com/ComicBit/bb-plugin-genui)
  0.3.2 (`core/test-results.ts`), under the Apache License 2.0; the notice
  and the licence are in `LICENSE-bb-plugin-genui`, and the file's header
  lists the changes. `reports/tests.fixture.json` is an original report
  written for these tests.

## Button answers

A Button (`InteractiveButtonV1`, `interactive/button@1`) stages an answer in
its thread's message box. It never sends anything: the person sends.

- **The composers** (`answers/composers.ts`). The `genui-sync` overlay calls
  `useComposers()` once and publishes the thread-scope handles by thread,
  oldest first. Listeners are notified only when the set of handles changes,
  never on a keystroke.
- **The sheet** (`answers/sheet.ts`). Each thread has one sheet, with one
  slot per fence, in pick order. A slot names the Button it came from (its
  statement in the program), so of two Buttons with the same answer only
  the clicked one is pressed. Clicking it again withdraws the pick; clicking
  the other moves it. It writes one block at the end of the
  draft through a functional `replace`, and keeps the person's text and
  mentions. If the person edits or deletes the block, their text stays, and
  every earlier pick is withdrawn. Sheets persist in `localStorage` under
  `genui-next:answers` (`answers/storage.ts`): at most 64 threads, least
  recently used first, with 8 slots of 500 characters.
- **The store** (`answers/store.ts`). It checks every listed draft after the
  overlay renders. The block is present, or the draft is cleared after a
  check that found it, which is held as a possible submission, or it is
  withdrawn. A reported submission folds the held picks into each fence's
  sent entry (`@answer`, read only for that fence's program). The card notes
  are kept for the session, at most 64, the least recently set dropped
  first. The fold runs
  once, however many handles report it. Each handle has one `onSubmitted`
  listener, and only while its thread has something staged or held.
- **The click** (`fence/actions.tsx`). Before it stages anything, the fence
  must have settled, the current active set must still make the contract
  callable with `answer` declared, and the payload must parse.
  - **A Button a Custom recipe draws** has the chain from the recipe down
    as its contract (`custom/x@1>interactive/button@1`) and its place in
    the template as its source (`<call>~p.children.n.0`). Its place also
    names the library key it was drawn under. The click is refused unless
    that is still the current set's key, so every recipe above it and its
    place in their templates are what the set draws now. Then the Button
    contract itself is checked as above. With no
  message box for the thread, the card offers Copy answer and Open thread,
  and says whether the copy worked.
- **The card** (`fence/fence.tsx`). Under the fence, one polite status line
  says what a click did. After the fold, the buttons are disabled and the
  card shows one summary at normal contrast, "Submitted answer · <answer>".
  It says submitted, not sent, because BB may have only queued the message.
  A fold made in this window is announced through the status line. A fold
  restored on a later load is shown outside any live region, so nothing is
  announced.

### Known limits

- **L1: a second send during a hold.** Suppose the person picks while a send
  is still waiting for BB to accept it, and sends that pick before the first
  send is accepted. The store keeps one held set, so the second pick is
  withdrawn when the first send folds. It never shows as submitted. It is never
  marked sent early either. `store.test.ts` pins this, for one and two
  composers.

## Where agents may use it

Agents get the tools and instructions only where the person chose:
Settings → GenUI Next → Generative UI → Availability, or
`bb genui-next genui enable|disable [--project ID | --all]`. Rendering never
reads any of this: a handwritten fence renders in every project.

- **The policy** (`agent/policy.ts`) is one row in the plugin's database:
  the master switch, the project allowlist (`"all"` or IDs) and a revision.
  A fresh install is on with no project listed, so agents stay silent until
  a project is added. configure decides synchronously, so it is read with
  one SQLite query, never from KV; themes cannot suggest it. Writes are
  compare-and-set on the revision. A row that does not parse reads as
  denied.
- **Who** (`agent/gate.ts`): a person reads the thread: a top-level thread,
  a side chat, or one marked `audience: "person"` in this plugin's thread
  metadata. A top-level thread another plugin created is left out on
  purpose; that plugin marks the ones a person reads.
- **configure** gives an allowed session the four tools and the primer
  (`agent/instructions.ts`); a denied one gets nothing.
  **contributeInstructions** adds the list of libraries on now. BB may
  interleave two resolutions of one thread between the two calls, and the
  contribution is told only the thread and project, so each configure
  leaves one decision for one contribute; decisions that disagree while
  pending (or with one that expired unused) are all spoiled. Every bound
  fails closed: it costs the library list, never grants it.
- **Every tool call** rechecks the policy and the thread as BB has it now,
  so an open session loses the tools at once when its project is turned
  off. Other changes reach a session when it next starts.
- **Sizes.** The primer, the library list and the two tools' instructions
  are each at most 4,096 characters; the library list is cut at run time to
  whole lines and a count of the rest. `genui status` shows the standing
  cost (the four sections, and the tools' descriptions and schemas) as
  characters and estimated tokens.
- **This plugin is BB's one configure callback here.** BB allows one per
  plugin load; another feature that needs one shares it.
- `bb genui-next genui status --thread ID` shows what configure last decided
  for a thread since the plugin loaded, with each section's length and
  SHA-256, and no metadata.
