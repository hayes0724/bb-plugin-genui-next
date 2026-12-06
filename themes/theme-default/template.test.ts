// This package's author checks (shared/author-ci.ts). Inside the GenUI Next
// repository the vendored copies are also compared with their source.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { authorChecks } from "./shared/author-ci";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const inEngine = existsSync(join(root, "contract", "preset.schema.json")) && existsSync(join(root, "themes", "shared", "author-ci.ts"));

authorChecks({ packageDir: here, engine: inEngine ? { contract: join(root, "contract"), shared: join(root, "themes", "shared") } : null });
