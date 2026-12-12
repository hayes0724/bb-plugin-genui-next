# Developing GenUI Next

The commands are in the README's [Develop](../README.md#develop) section. This
file covers the build scan, installing dependencies, the test projects, CI and
the catalog validator.

## The build scan

`npm test` skips the build scan (`scripts/build-scan.test.ts`) because it reads
a real build. CI's "Build scan" step installs the bb CLI from the public
`bb-app` package, pinned to the BB version the build targets, with install
scripts off, and runs `npm run build:scan`.

### What the build reads for styles

`bb plugin build` makes a Tailwind rule in `dist/app.css` for every class-like
word in every file under the plugin root, except `dist/` and `node_modules/`,
and a plugin cannot change its CSS entry. Its scanner honours `.ignore`, which
git does not read. `.ignore` scopes that scan to exactly the files the app and
the server import. It leaves out every top-level path, and puts back the ones
they import from (`app.tsx`, `server.ts`, `package.json`, `components/`,
`features/`, `lib/`). It then leaves out the tests, fixtures, test helpers and
docs inside them. A change to a test, fixture, script or doc cannot move
`dist/`, and a new top-level path stays out until `.ignore` lists it.
ripgrep reads `.ignore` too, so `.rgignore` puts back what git sees.

`scripts/scan-scope.test.ts` checks these things:
- every file the app or the server imports is read, and nothing else is;
- `.rgignore` matches `.ignore`, and ripgrep lists what git lists;
- each `.ignore` line has a probe word in a file it decides.

Under `npm run build:scan` it builds a copy of the tree twice: before and after
adding the probes the lines leave out. `dist/` must be byte-identical. It then
adds the probes the lines put back, and puts the left-out words in a file the
scan reads. Every word must then get a rule.

## Installing dependencies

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

## Continuous integration

`.gitea/workflows/ci.yml` defines the checks for pull requests and pushes to
`main`: `npm run setup`, `npm test`, `npx tsc --noEmit` and the build scan
(`npm run build:scan`) on the Node version pinned in `.nvmrc`. It is not
active on GitHub yet. The build scan runs `bb plugin build` with the bb CLI
from `tools/bb-app`: the public bb-app package at the BB version the build
targets, with its own public lockfile, installed by `npm ci --ignore-scripts`.
To move it to a new BB version, change the version in
`tools/bb-app/package.json` and run
`npm install --package-lock-only --registry=https://registry.npmjs.org/` in
that directory; `scripts/supply-chain.test.ts` checks the pin and the
lockfile. The live checks are not part of CI: they need a running BB (see
[Live checks](../README.md#live-checks)).

## The catalog validator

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

A development catalog can list theme packages from any https Git repository
at a branch or commit, to try managed Git installs before a release. It is
generated outside this repository and never committed:

```
GNX_STAGING_OUT=<directory outside the repo> GNX_STAGING_GIT_URL=<https URL of the repository> \
  GNX_STAGING_REF=<branch or commit> npm run catalog:staging
```

It is validated in staging mode (any https host, refs and host icon names
allowed) and written only when nothing is found; the public catalog's rules
refuse it.
