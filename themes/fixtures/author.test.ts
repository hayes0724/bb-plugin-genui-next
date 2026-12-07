// The template's author checks (themes/shared/author-ci.ts) on both fixtures.
// Each vendors contract/ and themes/shared/ as the template does, so BB's
// server build, which refuses a source import from outside the plugin
// directory, accepts a path install. They are not standalone: they declare no
// dependencies and resolve zod and the SDK from this repository's
// node_modules.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { authorChecks } from "../shared/author-ci";

const here = dirname(fileURLToPath(import.meta.url));
const engine = { contract: join(here, "..", "..", "contract"), shared: join(here, "..", "shared") };

authorChecks({ standalone: false, engine, packageDir: join(here, "theme-fixture-dawn") });
authorChecks({ standalone: false, engine, packageDir: join(here, "theme-fixture-dusk"), knownInvalid: ["dusk-malformed"] });
