// The catalog validator over a throwaway repository: a theme package that
// passes every rule, and one row per way a catalog or package can break one.
// Then the real public catalog under docs/.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { png, webp } from "./test-images";
import { PUBLIC_REPO, homeResolver, validateCatalog, type Finding, type Mode } from "./validate";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';
const DESCRIPTION = "A test theme. Colours work on their own; the full look (background, fonts, chat) needs the GenUI Next plugin.";

interface Repo {
  root: string;
  catalog: Record<string, unknown> & { plugins: Array<Record<string, unknown>> };
  pkg: Record<string, unknown> & { bb: Record<string, unknown> };
  /** Writes a file under the repository root. */
  file(path: string, content: string | Buffer): void;
  remove(path: string): void;
}

/** A repository whose docs/ catalog lists one theme package that passes every rule. */
function repo(): Repo {
  const root = mkdtempSync(join(tmpdir(), "catalog-"));
  dirs.push(root);
  const file = (path: string, content: string | Buffer) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const pkg = {
    name: "bb-plugin-genui-theme-test",
    version: "1.2.0",
    license: "CC0-1.0",
    engines: { bb: ">=0.51", bbPluginSdk: ">=0.6.216" },
    bb: {
      name: "Test Theme",
      description: DESCRIPTION,
      branding: { icon: "./icon.svg" },
      server: "./server.ts",
      themes: [{ id: "test", name: "Test", css: "./themes/test.css" }],
    },
    genuiNext: { firstInstall: "test" },
    bbMarketplace: { category: "themes-and-appearance", screenshots: ["./screenshots/thread.png"] },
  };
  const dir = "themes/theme-test";
  file(`${dir}/LICENSE`, "CC0 1.0 Universal\n");
  file(`${dir}/icon.svg`, ICON);
  file(`${dir}/server.ts`, "export default () => {};\n");
  file(`${dir}/themes/test.css`, ":root { --background: #001; }\n");
  file(`${dir}/assets/still.png`, png(64, 36));
  file(`${dir}/screenshots/thread.png`, png(1600, 900));
  file(`${dir}/presets/test.json`, JSON.stringify({ version: 2, themeId: "test", clip: { name: "Still", file: "./assets/still.png" } }));
  file(
    `${dir}/README.md`,
    ["# Test", "", "| File | What | Licence | Source |", "| --- | --- | --- | --- |", "| `assets/still.png` | a still | CC0-1.0 | Original work |", ""].join("\n"),
  );
  file("docs/icons/theme-test.svg", ICON);
  file("docs/screenshots/genui-theme-test/thread.webp", webp(1280, 720));
  const catalog = {
    $schema: "https://getbb.app/schemas/marketplace-v2.schema.json",
    schemaVersion: 2,
    name: "genui-next",
    displayName: "GenUI Next",
    plugins: [
      {
        id: "genui-theme-test",
        displayName: "Test Theme",
        description: DESCRIPTION,
        icon: { url: "./icons/theme-test.svg" },
        category: "themes-and-appearance",
        screenshots: ["./screenshots/genui-theme-test/thread.webp"],
        tags: ["theme"],
        author: { name: "hayes0724", github: "hayes0724", url: "https://github.com/hayes0724" },
        source: { git: { url: `${PUBLIC_REPO}.git`, subdir: dir, range: "^1.0.0", tagPrefix: "theme-test/" } },
      },
    ],
  };
  return { root, catalog, pkg, file, remove: (path) => rmSync(join(root, path), { recursive: true, force: true }) };
}

function check(r: Repo, mode: Mode = "public", resolve = homeResolver(r.root)): Finding[] {
  r.file("themes/theme-test/package.json", JSON.stringify(r.pkg));
  r.file("docs/marketplace.json", JSON.stringify(r.catalog));
  return validateCatalog({ catalogDir: join(r.root, "docs"), repoRoot: r.root, mode, resolve });
}
const codes = (findings: Finding[]) => findings.map((finding) => `${finding.entry ?? "-"} ${finding.code}`);
const entry = (r: Repo, index = 0) => r.catalog.plugins[index]!;
const git = (r: Repo) => (entry(r).source as { git: Record<string, unknown> }).git;

describe("the catalog validator", () => {
  it("passes a catalog whose entry and package keep every rule", () => {
    expect(check(repo())).toEqual([]);
  });

  type Row = [string, (r: Repo) => void, string[], Mode?];
  const T = "genui-theme-test";
  it.each<Row>([
    // Private URLs and local paths: public mode allows only the public owner's GitHub and Pages, and getbb.app.
    ["a private git host", (r) => (git(r).url = "https://git.example.internal/team/genui-next.git"), [`${T} private-url`, `${T} unresolved`]],
    ["another GitHub owner", (r) => (git(r).url = "https://github.com/someone-else/bb-plugin-genui-next.git"), [`${T} private-url`, `${T} unresolved`]],
    ["credentials in the source URL", (r) => (git(r).url = "https://token@github.com/hayes0724/bb-plugin-genui-next.git"), [`${T} private-url`, `${T} unresolved`]],
    ["an IP-literal icon", (r) => (entry(r).icon = { url: "https://10.0.0.5/icon.svg" }), [`${T} private-url`, `${T} icon`]],
    ["a private author URL", (r) => (entry(r).author = { name: "hayes0724", github: "hayes0724", url: "https://intranet.example.lan/me" }), [`${T} private-url`]],
    ["another author", (r) => (entry(r).author = { name: "Someone", github: "someone-else" }), [`${T} author`]],
    ["a local path in the text", (r) => (entry(r).description = "Built in /opt/example/theme."), [`${T} private-url`, `${T} listing`]],
    ["a private URL in the catalog's own fields", (r) => (r.catalog.description = "Mirror: https://npm.example.dev/x"), ["- private-url"]],
    // IDs.
    ["a duplicate id", (r) => r.catalog.plugins.push({ ...entry(r) }), [`${T} duplicate-id`]],
    ["an id other than the package's", (r) => (r.pkg.name = "bb-plugin-genui-theme-other"), [`${T} id`]],
    // Icons.
    ["a missing icon file", (r) => r.remove("docs/icons/theme-test.svg"), [`${T} icon`]],
    ["an icon whose bytes are not its type", (r) => r.file("docs/icons/theme-test.svg", png(16, 16)), [`${T} icon`]],
    ["an icon with a script", (r) => r.file("docs/icons/theme-test.svg", ICON.replace("<circle", "<script>alert(1)</script><circle")), [`${T} icon`]],
    ["a host icon name on a public entry", (r) => (entry(r).icon = "Sun"), [`${T} icon`]],
    ["an icon outside the catalog", (r) => (entry(r).icon = { url: "../themes/theme-test/icon.svg" }), [`${T} icon`]],
    ["a package icon that is not SVG", (r) => r.file("themes/theme-test/icon.svg", "not an image"), [`${T} icon`]],
    // Licences.
    ["no licence field", (r) => delete r.pkg.license, [`${T} license`]],
    ["UNLICENSED", (r) => (r.pkg.license = "UNLICENSED"), [`${T} license`]],
    ["not an SPDX expression", (r) => (r.pkg.license = "see the file"), [`${T} license`]],
    ["no licence file on a public entry", (r) => r.remove("themes/theme-test/LICENSE"), [`${T} license`]],
    // Versions, ranges and tags.
    ["a malformed package version", (r) => (r.pkg.version = "1.2"), [`${T} version`]],
    ["a malformed range", (r) => (git(r).range = "^^1"), [`${T} schema`]],
    ["a version the range does not select", (r) => (git(r).range = "^2.0.0"), [`${T} range`]],
    ["a tag prefix other than the directory's", (r) => (git(r).tagPrefix = "test/"), [`${T} tag-prefix`]],
    ["no tag prefix for a subdirectory", (r) => delete git(r).tagPrefix, [`${T} tag-prefix`]],
    ["a ref on a public entry", (r) => (entry(r).source = { git: { url: PUBLIC_REPO, subdir: "themes/theme-test", ref: "main" } }), [`${T} source`]],
    ["no engines", (r) => delete r.pkg.engines, [`${T} engines`]],
    ["a malformed engines range", (r) => (r.pkg.engines = { bb: ">=0.51", bbPluginSdk: "latest!" }), [`${T} engines`]],
    // The listing agrees with the package.
    ["a display name other than bb.name", (r) => (entry(r).displayName = "Another"), [`${T} listing`]],
    ["a description other than bb.description", (r) => (entry(r).description = "Something else."), [`${T} listing`]],
    // Packaged assets.
    ["an asset whose bytes are not its extension", (r) => r.file("themes/theme-test/assets/still.png", "plain text"), [`${T} asset`]],
    ["a font whose bytes are not its extension", (r) => {
      r.file("themes/theme-test/assets/fonts/face.woff2", Buffer.from([0x00, 0x01, 0x00, 0x00, 1, 2]));
      r.file("themes/theme-test/README.md", `${readFileSync(join(r.root, "themes/theme-test/README.md"), "utf8")}| \`assets/fonts/face.woff2\` | a face | OFL-1.1 | Original work |\n`);
    }, [`${T} asset`]],
    ["an asset of a type themes don't ship", (r) => r.file("themes/theme-test/assets/run.sh", "#!/bin/sh"), [`${T} asset`, `${T} asset`]],
    ["an asset without a licence row", (r) => r.file("themes/theme-test/assets/extra.webp", webp(64, 36)), [`${T} asset`]],
    [
      "an asset that links outside the package",
      (r) => {
        r.file("outside.png", png(8, 8));
        symlinkSync(join(r.root, "outside.png"), join(r.root, "themes/theme-test/assets/linked.png"));
      },
      [`${T} asset`, `${T} asset`],
    ],
    ["a preset naming a missing asset", (r) => r.file("themes/theme-test/presets/test.json", JSON.stringify({ themeId: "test", clip: { file: "./assets/gone.png" } })), [`${T} asset`]],
    // Screenshots and marketplace fields.
    ["a narrow package screenshot", (r) => r.file("themes/theme-test/screenshots/thread.png", png(800, 450)), [`${T} screenshot`]],
    ["a catalog screenshot whose bytes are not its type", (r) => r.file("docs/screenshots/genui-theme-test/thread.webp", png(1600, 900)), [`${T} screenshot`]],
    ["a missing catalog screenshot", (r) => r.remove("docs/screenshots"), [`${T} screenshot`]],
    ["an unknown category", (r) => (r.pkg.bbMarketplace = { category: "wallpapers" }), [`${T} marketplace`]],
    ["an unknown bbMarketplace key", (r) => (r.pkg.bbMarketplace = { category: "themes-and-appearance", banner: "x" }), [`${T} marketplace`]],
    // Themes.
    ["a first-install palette it does not declare", (r) => (r.pkg.genuiNext = { firstInstall: "other" }), [`${T} theme`]],
    ["a palette whose CSS is missing", (r) => r.remove("themes/theme-test/themes/test.css"), [`${T} theme`]],
    // Resolution and shape.
    ["a public repository this checkout can't resolve", (r) => (git(r).url = "https://github.com/hayes0724/bb-plugin-genui-theme-matrix.git"), [`${T} unresolved`]],
    ["an unknown key in a source", (r) => (git(r).branch = "main"), [`${T} schema`]],
    [
      "a public entry that is a test fixture",
      (r) => {
        mkdirSync(join(r.root, "themes/fixtures"), { recursive: true });
        symlinkSync(join(r.root, "themes/theme-test"), join(r.root, "themes/fixtures/theme-test"));
        git(r).subdir = "themes/fixtures/theme-test";
      },
      [`${T} fixture`],
    ],
    // Staging: private hosts, refs and host icons are fine; licences still need the field.
    ["staging: a private host with a ref", (r) => (entry(r).source = { git: { url: "https://git.example.internal/team/genui-next.git", subdir: "themes/theme-test", ref: "main" } }), [], "staging"],
    ["staging: a host icon and no licence file", (r) => {
      entry(r).icon = "Sun";
      r.remove("themes/theme-test/LICENSE");
    }, [], "staging"],
    ["staging: still no UNLICENSED", (r) => (r.pkg.license = "UNLICENSED"), [`${T} license`], "staging"],
  ])("rejects %s", (_name, mutate, expected, mode = "public") => {
    const r = repo();
    mutate(r);
    const resolve = mode === "staging" ? () => join(r.root, "themes/theme-test") : homeResolver(r.root);
    expect(codes(check(r, mode, resolve))).toEqual(expected);
  });

  it("names the file, and the problem, of each finding", () => {
    const r = repo();
    r.file("themes/theme-test/assets/still.png", "plain text");
    const [finding] = check(r);
    expect(finding?.message).toMatch(/assets\/still\.png/);
  });

  it("refuses a catalog that is not JSON", () => {
    const r = repo();
    check(r);
    writeFileSync(join(r.root, "docs/marketplace.json"), "{ nope");
    expect(codes(validateCatalog({ catalogDir: join(r.root, "docs"), repoRoot: r.root, mode: "public", resolve: homeResolver(r.root) }))).toEqual(["- json"]);
  });
});

describe("the public catalog under docs/", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));

  it("passes, but for the engine's missing licence", () => {
    const findings = validateCatalog({ catalogDir: join(root, "docs"), repoRoot: root, mode: "public", resolve: homeResolver(root) });
    // Pinned: the engine has no licence yet (no package.json "license", no
    // LICENSE file). Once one is chosen, add both and drop this pin; the
    // expectation becomes [].
    expect(codes(findings)).toEqual(["genui-next license"]);
  });

  it("lists the engine from this repository's public home", () => {
    const catalog = JSON.parse(readFileSync(join(root, "docs/marketplace.json"), "utf8")) as { plugins: Array<{ id: string; source: unknown }> };
    expect(catalog.plugins.map((plugin) => plugin.id)).toContain("genui-next");
  });
});
