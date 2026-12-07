// The upstream notice the Tests parser keeps (Apache License 2.0, §4): the
// licence travels with the adapted file, which says where it came from and
// what changed, and the README names both.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("the Tests parser's upstream notice", () => {
  const notice = read("../LICENSE-bb-plugin-genui");

  it("names the source, then carries upstream's licence unchanged", () => {
    expect(notice.startsWith("features/genui/reports/tests.ts is adapted from core/test-results.ts of\nComicBit/bb-plugin-genui 0.3.2 (commit d8cac8d),")).toBe(true);
    const licence = notice.slice(notice.indexOf("                                 Apache License\n"));
    // The SHA-256 of LICENSE in ComicBit/bb-plugin-genui at d8cac8d.
    expect(createHash("sha256").update(licence).digest("hex")).toBe("c95bae1d1ce0235ecccd3560b772ec1efb97f348a79f0fbe0a634f0c2ccefe2c");
    expect(licence).toContain("4. Redistribution.");
  });

  it("is pointed at by the adapted file, which lists its changes", () => {
    const header = read("./tests.ts").split("\n\n")[0]!;
    expect(header).toContain("Adapted from ComicBit/bb-plugin-genui 0.3.2 (d8cac8d), core/test-results.ts");
    expect(header).toContain("features/genui/LICENSE-bb-plugin-genui");
    expect(header).toContain("Changes from the original:");
  });

  it("is named in the README", () => {
    const readme = read("../README.md");
    expect(readme).toContain("## Preparing a Tests report");
    expect(readme).toContain("`LICENSE-bb-plugin-genui`");
    expect(readme).toContain("Apache License 2.0");
  });
});
