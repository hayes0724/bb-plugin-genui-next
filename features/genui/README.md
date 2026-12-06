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
  (value props a reply may bind to local state), `dependencies`, `style` tokens
  and `examples` (named props; slot props hold `{ use, props }` nodes).
- `implementation`: the canonical implementation, either a native renderer key
  compiled into the engine or a declarative recipe that composes installed
  contracts. A recipe projects its own props (`{ input }`), passes literals
  (`{ value }`) or fills slots with nodes (`{ nodes }`); it has no code and no
  URLs, and must list every contract it uses in `dependencies`.

A **binding** is an alternate native implementation of an existing contract:
`{ contractId, implementationId, rendererKey, version }`. Bindings add
implementations, never contracts, so they do not change contract counts.

Bounds on nesting, sizes and counts are published in `GENUI_LIMITS`; a value at
a bound is accepted and one past it is refused.

## Compatibility

`compat.ts` decides whether a new descriptor keeps old replies valid. The alias
must stay the same; existing props must keep their positions and names with the
same or wider types (a longer `maxLength`, more enum values, looser number
bounds, required to optional); new props are allowed only at the end and must be
optional; existing actions, state bindings and style tokens must remain.
Implementation, purpose, tags, examples and dependencies may change. Anything
else needs a new major with a new alias.

## Catalog

`catalog.ts` holds immutable snapshots. `applyCatalogChanges` takes a batch of
installs and removals and the revision it was prepared against, validates the
whole resulting catalog and returns either a new snapshot at the next revision
or the issues with the previous snapshot unchanged. `createCatalogStore` wraps
that so its current snapshot only moves on success. `restoreCatalog` rebuilds a
snapshot from its plain `state` and revalidates it against the running engine.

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
