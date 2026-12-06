# features/genui

The generative UI feature. Today it holds the component pack format and the
revisioned catalog: pure data and logic shared by the server and the app
bundle, with no storage, no UI and no UI-language dependency. It is not
registered in `features/server.ts` or `features/app.ts` yet.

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
against the ledger, so old replies stay valid. Recording each pack's last
committed revision, if wanted, belongs with persisting the active set. `createCatalogStore` wraps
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

Which installed contracts are active, and which binding serves each, is
resolved on top of a snapshot by later work.

## When the engine loses a renderer (proposal for later work)

Today every change and every restore validates the whole catalog, so an engine
update that drops a native renderer an installed pack names makes
`restoreCatalog` fail and would block unrelated edits. Before persistence is
wired, the proposed policy is:

- Split checks into structural ones (format, IDs, aliases, ledger,
  compatibility, cycles, dependencies, recipes, examples), which always refuse,
  and environmental ones (unknown native key, engine too old), which depend on
  the running engine.
- On restore, an environmental failure marks the pack **unavailable** instead of
  refusing the state. It stays in the saved state and the ledger, so its IDs and
  aliases stay reserved and user choices keep their references. Its contracts
  are not callable and render as Source; contracts that depend on them become
  unavailable too. A binding with an unknown key is unavailable on its own and
  the canonical implementation keeps working.
- A change checks environmental rules only for the packs it touches, so
  unrelated edits still commit. An unavailable pack can be removed or updated.
- When an engine that ships the renderer returns, the next restore makes the
  pack available again without any edit.

This belongs to resolving and persisting the active set and to the first
renderer adapter; it is not implemented here.
