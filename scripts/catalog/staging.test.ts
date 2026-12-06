// The private staging catalog: written outside the repository, its sources
// on a private host, and checked by the same validator in staging mode. Also
// the command that writes it (npm run catalog:staging) for managed installs.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { FIXTURE_PACKAGES, writeStagingCatalog } from "./staging";
import { homeResolver, validateCatalog } from "./validate";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const PRIVATE = "https://git.example.internal/team/genui-next.git";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "staging-"));
  dirs.push(dir);
  return dir;
};
const codes = (findings: Array<{ entry: string | null; code: string }>) => findings.map((finding) => `${finding.entry ?? "-"} ${finding.code}`);

describe("the staging catalog", () => {
  it("lists the fixture themes from the private source at the given ref, and passes in staging mode", () => {
    const out = join(scratch(), "catalog");
    const { findings, catalog } = writeStagingCatalog({ repoRoot: ROOT, out, gitUrl: PRIVATE, ref: "feat/x" });
    expect(findings).toEqual([]);
    expect(catalog.plugins.map((plugin) => plugin.id)).toEqual(["theme-fixture-dawn", "theme-fixture-dusk"]);
    expect(catalog.plugins.map((plugin) => plugin.source)).toEqual(
      FIXTURE_PACKAGES.map((subdir) => ({ git: { url: PRIVATE, subdir, ref: "feat/x" } })),
    );
    expect(JSON.parse(readFileSync(join(out, "marketplace.json"), "utf8"))).toEqual(catalog);
  });

  it("is refused as a public catalog: its sources are private and its entries are fixtures", () => {
    const out = join(scratch(), "catalog");
    writeStagingCatalog({ repoRoot: ROOT, out, gitUrl: PRIVATE, ref: "main" });
    const findings = validateCatalog({ catalogDir: out, repoRoot: ROOT, mode: "public", resolve: homeResolver(ROOT) });
    for (const id of ["theme-fixture-dawn", "theme-fixture-dusk"]) {
      expect(codes(findings)).toEqual(expect.arrayContaining([`${id} private-url`, `${id} source`, `${id} unresolved`]));
    }
  });

  it("is never written inside the repository, also through a link", () => {
    expect(() => writeStagingCatalog({ repoRoot: ROOT, out: join(ROOT, "docs/staging"), gitUrl: PRIVATE, ref: "main" })).toThrow(/outside the repository/);
    const link = join(scratch(), "into-repo");
    symlinkSync(ROOT, link);
    expect(() => writeStagingCatalog({ repoRoot: ROOT, out: join(link, "docs/staging"), gitUrl: PRIVATE, ref: "main" })).toThrow(/outside the repository/);
    expect(existsSync(join(ROOT, "docs/staging"))).toBe(false);
  });

  it("leaves a .draft that was already in the destination alone", () => {
    const out = join(scratch(), "catalog");
    mkdirSync(join(out, ".draft"), { recursive: true });
    writeFileSync(join(out, ".draft/keep.txt"), "someone else's");
    writeStagingCatalog({ repoRoot: ROOT, out, gitUrl: PRIVATE, ref: "main" });
    expect(readFileSync(join(out, ".draft/keep.txt"), "utf8")).toBe("someone else's");
    expect(existsSync(join(out, "marketplace.json"))).toBe(true);
  });

  it("takes only an https source and a ref git accepts", () => {
    const out = join(scratch(), "catalog");
    expect(() => writeStagingCatalog({ repoRoot: ROOT, out, gitUrl: "ssh://git@host/x.git", ref: "main" })).toThrow(/https/);
    expect(() => writeStagingCatalog({ repoRoot: ROOT, out, gitUrl: PRIVATE, ref: "a..b" })).toThrow(/ref/);
  });

  it("reports a deliberately malformed package and writes nothing", () => {
    // A copy of the dawn fixture whose still is text, in a repository of its own.
    const repo = scratch();
    cpSync(join(ROOT, "themes/fixtures/theme-fixture-dawn"), join(repo, "themes/bad"), { recursive: true });
    writeFileSync(join(repo, "themes/bad/assets/dawn.png"), "not a png");
    const out = join(scratch(), "catalog");
    const { findings } = writeStagingCatalog({ repoRoot: repo, out, gitUrl: PRIVATE, ref: "main", packages: ["themes/bad"] });
    expect(codes(findings)).toEqual(["theme-fixture-dawn asset"]);
    expect(existsSync(join(out, "marketplace.json"))).toBe(false);
  });

  it("copies an SVG branding icon beside the catalog, and keeps a host icon name", () => {
    const repo = scratch();
    cpSync(join(ROOT, "themes/fixtures/theme-fixture-dawn"), join(repo, "themes/dawn"), { recursive: true });
    const manifest = JSON.parse(readFileSync(join(repo, "themes/dawn/package.json"), "utf8")) as { bb: { branding: { icon: string } } };
    manifest.bb.branding.icon = "./icon.svg";
    writeFileSync(join(repo, "themes/dawn/package.json"), JSON.stringify(manifest));
    writeFileSync(join(repo, "themes/dawn/icon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    mkdirSync(join(repo, "themes/dusk"), { recursive: true });
    cpSync(join(ROOT, "themes/fixtures/theme-fixture-dusk"), join(repo, "themes/dusk"), { recursive: true });
    const out = join(scratch(), "catalog");
    const { findings, catalog } = writeStagingCatalog({ repoRoot: repo, out, gitUrl: PRIVATE, ref: "main", packages: ["themes/dawn", "themes/dusk"] });
    expect(findings).toEqual([]);
    expect(catalog.plugins.map((plugin) => plugin.icon)).toEqual([{ url: "./icons/theme-fixture-dawn.svg" }, "Moon"]);
    expect(readFileSync(join(out, "icons/theme-fixture-dawn.svg"), "utf8")).toContain("<svg");
  });

  // The command: GNX_STAGING_OUT, GNX_STAGING_GIT_URL and GNX_STAGING_REF (see README, "Catalog").
  it.runIf(process.env.GNX_STAGING_OUT !== undefined)("writes the staging catalog", () => {
    const { findings, catalog } = writeStagingCatalog({
      repoRoot: ROOT,
      out: process.env.GNX_STAGING_OUT!,
      gitUrl: process.env.GNX_STAGING_GIT_URL ?? "",
      ref: process.env.GNX_STAGING_REF ?? "main",
    });
    expect(findings).toEqual([]);
    console.log(`Wrote ${catalog.plugins.length} entries to ${process.env.GNX_STAGING_OUT}/marketplace.json`);
  });
});
