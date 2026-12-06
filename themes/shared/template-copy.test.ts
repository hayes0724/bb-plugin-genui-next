// themes/theme-default carries copies of contract/ and themes/shared/ (without
// tests), so a Git install of that directory alone builds. With
// GNX_WRITE_TEMPLATE=1 (`npm run theme-template`) the copies, VENDORED.json
// and .gitattributes are rewritten; otherwise this fails when they are stale.
// It runs from the engine side, so it holds even when the copy is broken.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GITATTRIBUTES, treeHash, vendorInto } from "./author-ci";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const template = join(root, "themes", "theme-default");
const engine = { contract: join(root, "contract"), shared: here };

if (process.env.GNX_WRITE_TEMPLATE === "1") vendorInto(template, engine);

describe("the template's vendored copies", () => {
  it("match contract/ and themes/shared/ (run `npm run theme-template`)", () => {
    const source = { contract: treeHash(engine.contract), shared: treeHash(engine.shared, (path) => !/\.test\.tsx?$/.test(path)) };
    expect({ contract: treeHash(join(template, "contract")), shared: treeHash(join(template, "shared")) }).toEqual(source);
    expect(JSON.parse(readFileSync(join(template, "VENDORED.json"), "utf8"))).toEqual(source);
    expect(readFileSync(join(template, ".gitattributes"), "utf8")).toBe(`${GITATTRIBUTES.join("\n")}\n`);
  });
});
