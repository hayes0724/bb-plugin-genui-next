// The template's author checks (themes/shared/author-ci.ts) on both fixtures.
// They build only inside this repository, so they use contract/ and
// themes/shared/ in place instead of vendored copies.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { authorChecks } from "../shared/author-ci";

const here = dirname(fileURLToPath(import.meta.url));
const inRepo = { standalone: false, engine: null, contractDir: join(here, "..", "..", "contract"), sharedDir: join(here, "..", "shared") };

authorChecks({ ...inRepo, packageDir: join(here, "theme-fixture-dawn") });
authorChecks({ ...inRepo, packageDir: join(here, "theme-fixture-dusk"), knownInvalid: ["dusk-malformed"] });
