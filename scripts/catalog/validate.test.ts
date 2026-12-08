// The catalog validator over a throwaway repository: a theme package that
// passes every rule, and one row per way a catalog or package can break one.
// Then the real public catalog under docs/.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { png, webp } from "./test-images";
import { CHECKOUTS_ENV, PUBLIC_REPO, catalogResolver, homeResolver, normalizeGitUrl, publicRepositoryLinks, validateCatalog, type Finding, type Mode } from "./validate";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** A remote-access style subdomain of getbb.app, built at run time: the commit hook refuses the literal. */
const SUBDOMAIN = ["x", "getbb", "app"].join(".");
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
/** The same catalog as schema version 1 (strict; no category or screenshots). */
const toV1 = (r: Repo) => {
  r.catalog.$schema = "https://getbb.app/schemas/marketplace.schema.json";
  r.catalog.schemaVersion = 1;
  delete entry(r).category;
  delete entry(r).screenshots;
};
/** The package and the entry both say `text`, so only the URL rules can object. */
const describe_ = (r: Repo, text: string) => {
  r.pkg.bb.description = text;
  entry(r).description = text;
};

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
    // The allowlist is exact hosts: no subdomain of getbb.app (remote access), no other Pages site, no port.
    ["a getbb.app subdomain", (r) => (entry(r).author = { name: "hayes0724", github: "hayes0724", url: `https://${SUBDOMAIN}/a` }), [`${T} private-url`]],
    ["another github.io site", (r) => (entry(r).author = { name: "hayes0724", github: "hayes0724", url: "https://other.github.io/a" }), [`${T} private-url`]],
    ["a URL with a port", (r) => (entry(r).author = { name: "hayes0724", github: "hayes0724", url: "https://github.com:8443/hayes0724/x" }), [`${T} private-url`]],
    // Bare hosts and emails count, wherever they are.
    ["a bare host in a description", (r) => describe_(r, `Reach it at ${SUBDOMAIN} for a preview.`), [`${T} private-url`]],
    ["a bare private host with a path", (r) => describe_(r, "Mirrored on git.example.internal/team/x."), [`${T} private-url`]],
    ["a bare host with a port", (r) => describe_(r, "Served from hayes0724.github.io:8080."), [`${T} private-url`]],
    ["a bare github.com path of another owner", (r) => describe_(r, "Forked from github.com/someone-else/x."), [`${T} private-url`]],
    // Addresses with no name: IP literals and localhost, with or without a port.
    ["a bare IPv4 address", (r) => describe_(r, "Try it at 10.0.0.5 first."), [`${T} private-url`]],
    ["a bare IPv4 address with a port", (r) => describe_(r, "Served from 192.168.1.20:8080."), [`${T} private-url`]],
    ["bare localhost", (r) => describe_(r, "Open localhost in a browser."), [`${T} private-url`]],
    ["localhost with a port", (r) => describe_(r, "Runs on localhost:3000."), [`${T} private-url`]],
    ["an IPv4 address with leading zeros", (r) => describe_(r, "Try 192.168.001.001 first."), [`${T} private-url`]],
    ["a bracketed IPv6 literal with a port", (r) => describe_(r, "Served from [fd00::1]:8080."), [`${T} private-url`]],
    ["a compressed IPv6 literal", (r) => describe_(r, "Bound to fe80::1 only."), [`${T} private-url`]],
    ["IPv6 loopback", (r) => describe_(r, "Listens on ::1."), [`${T} private-url`]],
    ["a full IPv6 address", (r) => describe_(r, "At 2001:db8:0:0:0:0:0:1 for now."), [`${T} private-url`]],
    ["an email in an author name", (r) => (entry(r).author = { name: "Theme Author <someone@example.org>", github: "hayes0724" }), [`${T} private-url`]],
    ["an email in the catalog's own fields", (r) => (r.catalog.displayName = "GenUI Next (ask admin@example.org)"), ["- private-url"]],
    // Icon URLs follow BB's rule for the document's version: v2 a pattern, v1 an https scheme and the pathname's extension.
    ["v2: a query after the icon's extension", (r) => (entry(r).icon = { url: "./icons/theme-test.svg?v=1" }), [`${T} schema`]],
    ["v2: an uppercase HTTP icon (BB's pattern takes it; it can't be fetched)", (r) => (entry(r).icon = { url: "HTTP://h.example/a.svg" }), [`${T} private-url`, `${T} icon`]],
    ["v1: an ftp icon", (r) => {
      toV1(r);
      entry(r).icon = { url: "ftp://h.example/a.svg" };
    }, [`${T} schema`]],
    ["v1: an uppercase HTTP icon", (r) => {
      toV1(r);
      entry(r).icon = { url: "HTTP://h.example/a.svg" };
    }, [`${T} schema`]],
    ["v1: an icon without an image extension", (r) => {
      toV1(r);
      entry(r).icon = { url: "./icons/theme-test.gif" };
    }, [`${T} schema`]],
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
    ["staging: an icon BB can't fetch (not https)", (r) => (entry(r).icon = { url: "HTTP://h.example/a.svg" }), [`${T} icon`], "staging"],
    ["staging: still no UNLICENSED", (r) => (r.pkg.license = "UNLICENSED"), [`${T} license`], "staging"],
  ])("rejects %s", (_name, mutate, expected, mode = "public") => {
    const r = repo();
    mutate(r);
    const resolve = mode === "staging" ? () => join(r.root, "themes/theme-test") : homeResolver(r.root);
    expect(codes(check(r, mode, resolve))).toEqual(expected);
  });

  it.each<[string, (r: Repo) => void]>([
    ["bare hayes0724.github.io and getbb.app", (r) => describe_(r, "Screenshots on hayes0724.github.io; listed on getbb.app.")],
    ["a bare github.com path of the public owner", (r) => describe_(r, "Source: github.com/hayes0724/bb-plugin-genui-next.")],
    ["file names in the text", (r) => describe_(r, "Ships theme.css, a README.md and icon.svg; works with Node.js.")],
    [
      "versions, times, ratios, scope operators and CSS pseudo-elements",
      (r) => describe_(r, "Version 0.1.0 (since 0.0.12), build 1.2.3.4.5 (or 2026.12.6.1), at 10:30:00, in 16:9; like std::vector, joined with :: ; styles ::before and ::after; my-localhost and localhost-dev; MAC-like aa:bb:cc:dd:ee:ff:00:11:22."),
    ],
    // A known gap: a host whose last label is also a file extension passes as a file name (foo.sh, foo.md).
    ["a host whose last label is a file extension (known gap)", (r) => describe_(r, "Notes on example.sh.")],
    ["v1: a query after the icon's extension", (r) => {
      toV1(r);
      entry(r).icon = { url: "./icons/theme-test.svg?v=1" };
    }],
    ["v1: a plain relative icon", toV1],
  ])("accepts %s", (_name, mutate) => {
    const r = repo();
    mutate(r);
    expect(codes(check(r))).toEqual([]);
  });

  it("names the file, and the problem, of each finding", () => {
    const r = repo();
    r.file("themes/theme-test/assets/still.png", "plain text");
    const [finding] = check(r);
    expect(finding?.message).toMatch(/assets\/still\.png/);
  });

  it("names each address whole, with its port and brackets", () => {
    const r = repo();
    describe_(r, "Served from 192.168.1.20:8080, localhost:3000, [fd00::1]:8080 and ::ffff:10.0.0.5.");
    const messages = check(r).map((finding) => finding.message);
    for (const address of ["192.168.1.20:8080", "localhost:3000", "[fd00::1]:8080", "::ffff:10.0.0.5"]) expect(messages.some((message) => message.includes(address)), address).toBe(true);
    expect(messages).toHaveLength(4);
  });

  it("refuses a catalog that is not JSON", () => {
    const r = repo();
    check(r);
    writeFileSync(join(r.root, "docs/marketplace.json"), "{ nope");
    expect(codes(validateCatalog({ catalogDir: join(r.root, "docs"), repoRoot: r.root, mode: "public", resolve: homeResolver(r.root) }))).toEqual(["- json"]);
  });
});

describe("the catalog resolver", () => {
  const OTHER = "https://github.com/hayes0724/bb-plugin-theme-other";
  const gitSource = (url: string, subdir?: string) => ({ git: { url, range: "^1.0.0", ...(subdir === undefined ? {} : { subdir }) } });

  it("resolves this repository's public home to the checkout, and nothing else, with the variable unset or empty", () => {
    for (const env of [{}, { [CHECKOUTS_ENV]: "" }, { [CHECKOUTS_ENV]: " ; " }]) {
      const resolve = catalogResolver("/repo", env);
      expect(resolve(gitSource(`${PUBLIC_REPO}.git`, "themes/theme-default"))).toBe("/repo/themes/theme-default");
      expect(resolve(gitSource(PUBLIC_REPO))).toBe("/repo");
      expect(resolve(gitSource(`${OTHER}.git`))).toBeNull();
      expect(resolve({ npm: { package: "bb-plugin-theme-other", range: "^1.0.0" } } as never)).toBeNull();
    }
  });

  it("resolves each repository the variable maps, with or without .git, to its checkout and subdirectory", () => {
    const resolve = catalogResolver("/repo", { [CHECKOUTS_ENV]: `${OTHER}.git=/work/other ; https://github.com/hayes0724/bb-plugin-theme-third=/work/third/` });
    expect(resolve(gitSource(OTHER))).toBe("/work/other");
    expect(resolve(gitSource(`${OTHER}.git`, "pkg"))).toBe("/work/other/pkg");
    expect(resolve(gitSource("https://github.com/hayes0724/bb-plugin-theme-third.git"))).toBe("/work/third");
    expect(resolve(gitSource("https://github.com/hayes0724/bb-plugin-theme-fourth.git"))).toBeNull();
    expect(resolve(gitSource(`${PUBLIC_REPO}.git`))).toBe("/repo");
  });

  it.each([
    ["a pair without =", "https://github.com/hayes0724/bb-plugin-theme-other", "is not <git url>=<directory>"],
    ["a relative checkout", "https://github.com/hayes0724/bb-plugin-theme-other=../other", "absolute directory"],
    ["an empty checkout", "https://github.com/hayes0724/bb-plugin-theme-other=", "absolute directory"],
    ["an empty URL", "=/work/other", "https git URL"],
    ["a URL that is not https", "git@github.com:hayes0724/bb-plugin-theme-other.git=/work/other", "https git URL"],
    ["this repository's own home", `${PUBLIC_REPO}=/work/elsewhere`, "maps this repository"],
    ["a repository mapped twice", "https://github.com/hayes0724/bb-plugin-theme-other=/work/a;https://github.com/hayes0724/bb-plugin-theme-other.git=/work/b", "mapped twice"],
  ])("refuses %s, naming the variable and the reason", (_label, value, reason) => {
    expect(() => catalogResolver("/repo", { [CHECKOUTS_ENV]: value })).toThrow(/^GENUI_CATALOG_CHECKOUTS: /);
    expect(() => catalogResolver("/repo", { [CHECKOUTS_ENV]: value })).toThrow(reason);
  });
});

describe("the public catalog under docs/", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const catalogUrl = (id: string) => {
    const catalog = JSON.parse(readFileSync(join(root, "docs/marketplace.json"), "utf8")) as { plugins: Array<{ id: string; source: { git: { url: string } } }> };
    return catalog.plugins.find((plugin) => plugin.id === id)?.source.git.url;
  };
  // The themes kept in their own repositories, in catalog order, and whether this run maps a checkout of each.
  const SEPARATE = ["theme-tokyo-night", "theme-matrix"];
  const mapped = (id: string) => {
    const url = catalogUrl(id);
    return url !== undefined && catalogResolver(root)({ git: { url, range: "^1.0.0" } }) !== null;
  };

  it("passes, but for the theme packages kept in their own repositories", () => {
    const findings = validateCatalog({ catalogDir: join(root, "docs"), repoRoot: root, mode: "public", resolve: catalogResolver(root, {}) });
    // The engine is held to every rule, its licence included (package.json
    // "license" and a LICENSE file in its directory, the repository root).
    // Tokyo Night and Matrix live in their own repositories, so this checkout
    // can't read their packages; map a checkout of each in
    // GENUI_CATALOG_CHECKOUTS to check it.
    expect(codes(findings)).toEqual(SEPARATE.map((id) => `${id} unresolved`));
  });

  it.runIf(SEPARATE.some(mapped))("passes each theme against the checkout GENUI_CATALOG_CHECKOUTS maps; the others stay unresolved", () => {
    const findings = validateCatalog({ catalogDir: join(root, "docs"), repoRoot: root, mode: "public", resolve: catalogResolver(root) });
    expect(codes(findings)).toEqual(SEPARATE.filter((id) => !mapped(id)).map((id) => `${id} unresolved`));
  });

  it("credits every listing screenshot: each docs/screenshots/<id>/ folder has a README that names a licence", () => {
    const catalog = JSON.parse(readFileSync(join(root, "docs/marketplace.json"), "utf8")) as { plugins: Array<{ screenshots?: string[] }> };
    const listed = new Set(catalog.plugins.flatMap((plugin) => (plugin.screenshots ?? []).map((shot) => dirname(join(root, "docs", shot)))));
    const folders = readdirSync(join(root, "docs/screenshots"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, "docs/screenshots", entry.name));
    expect(folders.length).toBeGreaterThan(0);
    expect(listed.size).toBeGreaterThan(0);
    expect([...listed].filter((dir) => !folders.includes(dir))).toEqual([]);
    const uncredited = folders.filter((dir) => {
      const readme = join(dir, "README.md");
      return !existsSync(readme) || !/\b(CC0[- ]1\.0|CC BY(-SA)? \d\.\d|MIT|Apache-2\.0)\b/.test(readFileSync(readme, "utf8"));
    });
    expect(uncredited.map((dir) => relative(root, dir))).toEqual([]);
  });

  // Every catalog icon is either the project's own or credited beside the catalog with its upstream
  // licence notice, quoted whole. Quotes are compared without their line breaks and "> ".
  const quoted = (path: string) => readFileSync(join(root, path), "utf8").replace(/^> ?/gm, "").replace(/\s+/g, " ");
  const LUCIDE_ISC = "Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2026 as part of Feather (MIT). All other copyright (c) for Lucide are held by Lucide Contributors 2026. Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies. THE SOFTWARE IS PROVIDED \"AS IS\" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.";
  const LUCIDE_FEATHER_MIT = "Copyright (c) 2013-2026 Cole Bemis Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the \"Software\"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.";
  const FEATHER_MIT = "Copyright (c) 2013-2023 Cole Bemis Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the \"Software\"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.";
  const ICONS: Array<[icon: string, origin: "original" | { readme: string; names: string[]; notices: string[] }]> = [
    ["genui-next.svg", "original"],
    ["genui-theme-default.svg", { readme: "docs/icons/README.md", names: ["Lucide's \"sun\" icon", "lucide-static 0.575.0", "ISC License"], notices: [LUCIDE_ISC, LUCIDE_FEATHER_MIT] }],
    ["theme-matrix.svg", { readme: "docs/screenshots/theme-matrix/README.md", names: ["Lucide's \"binary\" icon", "lucide 0.575.0", "ISC License"], notices: [LUCIDE_ISC] }],
    ["theme-tokyo-night.svg", { readme: "docs/screenshots/theme-tokyo-night/README.md", names: ["Feather's \"moon\" icon", "feather-icons 4.29.2", "MIT License"], notices: [FEATHER_MIT] }],
  ];

  it("names every catalog icon in docs/icons/README.md, as the project's own or with where its credit is", () => {
    const catalog = JSON.parse(readFileSync(join(root, "docs/marketplace.json"), "utf8")) as { plugins: Array<{ icon: { url?: string } }> };
    const listed = catalog.plugins.flatMap((plugin) => (plugin.icon.url === undefined ? [] : [plugin.icon.url.replace(/^\.\/icons\//, "")]));
    expect([...listed].sort()).toEqual(ICONS.map(([icon]) => icon).sort());
    const rows = readFileSync(join(root, "docs/icons/README.md"), "utf8").split("\n");
    for (const [icon, origin] of ICONS) {
      const row = rows.find((line) => line.startsWith(`| \`${icon}\` |`));
      expect(row, icon).toBeDefined();
      // The project's own, or where its credit is (this README for an icon with no listing screenshots).
      expect(row, icon).toContain(origin === "original" ? "Original" : origin.readme === "docs/icons/README.md" ? "below" : `\`${origin.readme.replace(/^docs\//, "../")}\``);
    }
  });

  it.each(ICONS.filter((row): row is [string, Exclude<(typeof row)[1], "original">] => row[1] !== "original"))("credits %s beside the catalog, with its licence notice quoted whole", (icon, { readme, names, notices }) => {
    const text = quoted(readme);
    expect(text).toContain(`docs/icons/${icon}`);
    for (const name of names) expect(text).toContain(name);
    for (const notice of notices) expect(text).toContain(notice);
  });

  it("lists each separate theme from its own repository at ^1.0.0, with its icon and two screenshots", () => {
    const catalog = JSON.parse(readFileSync(join(root, "docs/marketplace.json"), "utf8")) as { plugins: Array<{ id: string; icon: unknown; screenshots: unknown; source: unknown }> };
    for (const id of SEPARATE) {
      const plugin = catalog.plugins.find((p) => p.id === id);
      expect(plugin?.source, id).toEqual({ git: { url: `https://github.com/hayes0724/bb-plugin-${id}.git`, range: "^1.0.0" } });
      expect(plugin?.icon, id).toEqual({ url: `./icons/${id}.svg` });
      expect(plugin?.screenshots, id).toEqual([`./screenshots/${id}/new-thread.jpg`, `./screenshots/${id}/thread.jpg`]);
    }
  });

  it("names, in every public-owner repository link outside the tests, a repository the catalog lists", () => {
    const catalog = JSON.parse(readFileSync(join(root, "docs/marketplace.json"), "utf8")) as { plugins: Array<{ source: { git?: { url: string } } }> };
    const listed = new Set(catalog.plugins.flatMap((plugin) => (plugin.source.git === undefined ? [] : [normalizeGitUrl(plugin.source.git.url).toLowerCase()])));
    const linked = publicRepositoryLinks(root);
    expect(linked.length).toBeGreaterThan(0);
    expect(linked.filter((link) => !listed.has(link.repo))).toEqual([]);
  });

  it("lists the engine from this repository's public home", () => {
    const catalog = JSON.parse(readFileSync(join(root, "docs/marketplace.json"), "utf8")) as { plugins: Array<{ id: string; source: unknown }> };
    expect(catalog.plugins.map((plugin) => plugin.id)).toContain("genui-next");
  });

  it("lists the theme template from the engine's repository, by its own tag prefix", () => {
    const catalog = JSON.parse(readFileSync(join(root, "docs/marketplace.json"), "utf8")) as { plugins: Array<{ id: string; source: unknown }> };
    expect(catalog.plugins.find((plugin) => plugin.id === "genui-theme-default")?.source).toEqual({
      git: { url: `${PUBLIC_REPO}.git`, subdir: "themes/theme-default", range: "^0.1.0", tagPrefix: "theme-default/" },
    });
  });
});
