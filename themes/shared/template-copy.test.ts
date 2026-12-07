// themes/theme-default and the fixture themes carry copies of contract/ and
// themes/shared/ (without tests): a Git install of the template alone builds,
// and BB's server build, which refuses a source import from outside the plugin
// directory, accepts a path install of each. With GNX_WRITE_TEMPLATE=1
// (`npm run theme-template`) the copies, VENDORED.json, .gitattributes and .gitignore are
// rewritten; otherwise this fails when they are stale. It runs from the
// engine side, so it holds even when a copy is broken.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GITATTRIBUTES, GITIGNORE, treeHash, vendorInto } from "./author-ci";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const engine = { contract: join(root, "contract"), shared: here };
const PACKAGES = ["theme-default", "fixtures/theme-fixture-dawn", "fixtures/theme-fixture-dusk"];

if (process.env.GNX_WRITE_TEMPLATE === "1") for (const name of PACKAGES) vendorInto(join(root, "themes", name), engine);

describe.each(PACKAGES)("the vendored copies in themes/%s", (name) => {
  it("match contract/ and themes/shared/ (run `npm run theme-template`)", () => {
    const dir = join(root, "themes", name);
    const source = { contract: treeHash(engine.contract), shared: treeHash(engine.shared, (path) => !/\.test\.tsx?$/.test(path)) };
    expect({ contract: treeHash(join(dir, "contract")), shared: treeHash(join(dir, "shared")) }).toEqual(source);
    expect(JSON.parse(readFileSync(join(dir, "VENDORED.json"), "utf8"))).toEqual(source);
    expect(readFileSync(join(dir, ".gitattributes"), "utf8")).toBe(`${GITATTRIBUTES.join("\n")}\n`);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe(`${GITIGNORE.join("\n")}\n`);
  });
});
