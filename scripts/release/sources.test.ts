// The release-source check (sources.ts) on its two fixtures and one mutation
// of the public fixture per rule. Every host, name and address here is a
// reserved placeholder; addresses at unreserved domains and local paths are
// assembled at runtime, so this file holds none for the check to find in the
// repository's own tree.
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readCandidate, readDirectory, readTarball, type Candidate } from "./candidate.ts";
import { makePolicy, readPatterns, Unreadable } from "./policy.ts";
import { checkSources, specTarget, type SourceOptions } from "./sources.ts";
import { packFiles, tar } from "./tar.testing.ts";

const FIXTURES = fileURLToPath(new URL("./fixtures/", import.meta.url));
const POLICY = makePolicy({
  sources: ["https://registry.npmjs.org/", "https://github.com/public-owner/"],
  identities: ["Public Person <public.person@example.com>"],
  deny: readPatterns("Private Person\nprivate\\.example\\.invalid", false),
});
/** An address at an unreserved domain, built here so no tracked file holds one. */
const unreserved = (user: string) => `${user}@${["mail", "placeholder", "org"].join("-")}.net`;
/** A path under a user root, built here for the same reason. */
const localRoot = (...parts: string[]) => `/${["home", ...parts].join("/")}`;

const fixture = (name: string) => readDirectory(join(FIXTURES, name));
const json = (text: Buffer | undefined) => JSON.parse(text!.toString("utf8"));
/** The public fixture with `edit` applied to a copy of its files. */
function mutated(edit: (files: Map<string, Buffer>) => void): Candidate {
  const files = new Map(fixture("public-candidate").files);
  edit(files);
  return { files, unsafe: [], skipped: 0 };
}
const editJson = (files: Map<string, Buffer>, file: string, edit: (value: Record<string, unknown>) => void) => {
  const value = json(files.get(file));
  edit(value);
  files.set(file, Buffer.from(`${JSON.stringify(value, null, 2)}\n`));
};
const codes = (candidate: Candidate, options: SourceOptions = { tag: "v1.0.0" }, policy = POLICY) =>
  checkSources(candidate, policy, options).findings.map((f) => `${f.code} ${f.file}: ${f.detail}`);

describe("the fixtures", () => {
  it("passes the public candidate", () => {
    const report = checkSources(fixture("public-candidate"), POLICY, { tag: "v1.0.0" });
    expect(report.findings).toEqual([]);
    expect(report.files).toBe(4);
  });

  const PRIVATE = [
    ["unapproved-source", "package.json", 7, "repository: https://git.private.example.invalid/team/theme.git (not on an approved source)"],
    ["unapproved-source", "package.json", 8, "homepage: https://git.private.example.invalid/team/theme (not on an approved source)"],
    ["unapproved-source", "package-lock.json", 17, "node_modules/semver.resolved: https://registry.private.example.invalid/semver/-/semver-7.8.5.tgz (not on an approved source)"],
    ["private-identity", "NOTICE", 2, "utf8: Private Person"],
    ["private-identity", "README.md", 4, "utf8: Private Person"],
    ["private-identity", "package-lock.json", 17, "utf8: private.example.invalid"],
    ["private-identity", "package.json", 6, "utf8: Private Person"],
    ["private-identity", "package.json", 7, "utf8: private.example.invalid"],
    ["private-identity", "package.json", 8, "utf8: private.example.invalid"],
    ["unapproved-identity", "package.json", 6, "author: Private Person <private.person@example.invalid>"],
    ["version-mismatch", "package.json", null, "version 1.0.1 is not the tag's 1.0.0"],
    ["version-mismatch", "package-lock.json", null, 'name "bb-plugin-other-name" is not the package\'s "bb-plugin-example-theme"'],
  ];

  it("refuses the private candidate with exactly its planted findings", () => {
    const report = checkSources(fixture("private-candidate"), POLICY, { tag: "v1.0.0" });
    expect(report.findings.map((f) => [f.code, f.file, f.line ?? null, f.detail])).toEqual(PRIVATE);
  });

  it("finds the same in the private candidate packed as an npm tarball", () => {
    const packed = readTarball(packFiles(fixture("private-candidate").files));
    expect([...packed.files.keys()].sort()).toEqual([...fixture("private-candidate").files.keys()].sort());
    expect(checkSources(packed, POLICY, { tag: "v1.0.0" }).findings.map((f) => [f.code, f.file, f.line ?? null, f.detail])).toEqual(PRIVATE);
  });

  it("reads a tarball path the same as a directory (readCandidate)", () => {
    const dir = mkdtempSync(join(tmpdir(), "gnx-release-"));
    try {
      writeFileSync(join(dir, "c.tgz"), packFiles(fixture("public-candidate").files));
      expect(checkSources(readCandidate(join(dir, "c.tgz")), POLICY, { tag: "v1.0.0" }).findings).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("rule 1: sources", () => {
  const lockResolved = (url: string) => mutated((f) => editJson(f, "package-lock.json", (l) => (((l.packages as Record<string, Record<string, unknown>>)["node_modules/semver"]!.resolved = url))));
  it.each([
    ["a longer host past an approved prefix", "https://registry.npmjs.org.example.invalid/semver/-/semver-7.8.5.tgz"],
    ["credentials on an approved host", "https://user:token@registry.npmjs.org/semver/-/semver-7.8.5.tgz"],
    ["git over ssh", "git+ssh://git@github.com/public-owner/semver.git"],
    ["dot segments out of an approved owner", "https://github.com/public-owner/../other-owner/semver.git"],
    ["encoded dot segments", "https://github.com/public-owner/%2e%2e/other-owner/semver.git"],
    ["mixed-case encoded dot segments", "https://github.com/public-owner/%2E./other-owner/semver.git"],
    ["dot segments deeper in the path", "https://github.com/public-owner/x/../../evil/y"],
    ["a backslash dot segment", "https://github.com/public-owner/..\\evil/y"],
    ["an encoded slash around dot segments", "https://github.com/public-owner/x%2F..%2F..%2Fevil/y"],
    ["a single-dot segment", "https://github.com/public-owner/./semver.git"],
    ["a malformed escape", "https://github.com/public-owner/%zz/semver.git"],
  ])("refuses a lockfile resolved URL: %s", (_, url) => {
    expect(codes(lockResolved(url))).toEqual([`unapproved-source package-lock.json: node_modules/semver.resolved: ${url} (not on an approved source)`]);
  });

  it.each([
    ["a host in capitals", "https://GitHub.COM/public-owner/semver.git"],
    ["the default port", "https://github.com:443/public-owner/semver.git"],
  ])("compares the normalised URL, so it approves %s", (_, url) => {
    expect(codes(lockResolved(url))).toEqual([]);
  });

  it.each([
    ["a host shorthand", "github:public-owner/../evil/x"],
    ["a bare owner/repo shorthand", "public-owner/.."],
  ])("refuses dot segments in %s", (_, spec) => {
    const candidate = mutated((f) => editJson(f, "package.json", (m) => ((m.dependencies as Record<string, string>).semver = spec)));
    expect(codes(candidate).filter((c) => c.startsWith("unapproved-source"))).toEqual([expect.stringMatching(new RegExp(`^unapproved-source package.json: dependencies.semver: ${spec.replace(/[.\\/]/g, "\\$&")} `))]);
  });

  it("judges a lockfile link entry by where it points", () => {
    const linked = (resolved: string) =>
      mutated((f) => editJson(f, "package-lock.json", (l) => ((l.packages as Record<string, unknown>)["node_modules/local"] = { resolved, link: true })));
    expect(codes(linked("packages/local"))).toEqual([]);
    expect(codes(linked("../outside/local"))).toEqual(["unapproved-source package-lock.json: node_modules/local.resolved: ../outside/local (a path outside the package)"]);
  });

  it.each([
    ["git+ssh", { dependencies: { a: "git+ssh://git@github.com/public-owner/a.git" } }, ["dependencies.a: git+ssh://git@github.com/public-owner/a.git (not on an approved source)"]],
    ["github: shorthand, another owner", { dependencies: { a: "github:someone-else/a" } }, ["dependencies.a: github:someone-else/a (not on an approved source)"]],
    ["github: shorthand, the approved owner", { dependencies: { a: "github:public-owner/a" } }, []],
    ["bare owner/repo", { devDependencies: { a: "someone-else/a#main" } }, ["devDependencies.a: someone-else/a#main (not on an approved source)"]],
    ["file: outside", { optionalDependencies: { a: "file:../a" } }, ["optionalDependencies.a: file:../a (a path outside the package)"]],
    ["an override URL", { overrides: { a: { b: "https://registry.example.invalid/b.tgz" } } }, ["overrides.a.b: https://registry.example.invalid/b.tgz (not on an approved source)"]],
    ["publishConfig.registry", { publishConfig: { registry: "https://registry.example.invalid/" } }, ["publishConfig.registry: https://registry.example.invalid/ (not on an approved source)"]],
    ["a string repository shorthand", { repository: "someone-else/theme" }, ["repository: someone-else/theme (not on an approved source)"]],
    ["bugs.url", { bugs: { url: "https://tracker.example.invalid/issues" } }, ["bugs: https://tracker.example.invalid/issues (not on an approved source)"]],
    ["funding", { funding: [{ url: "https://pay.example.invalid/" }] }, ["funding: https://pay.example.invalid/ (not on an approved source)"]],
  ])("in package.json: %s", (_, fields, expected) => {
    expect(codes(mutated((f) => editJson(f, "package.json", (p) => Object.assign(p, fields))))).toEqual(expected.map((d) => `unapproved-source package.json: ${d}`));
  });

  it("refuses a packaged .npmrc registry, scoped or not", () => {
    const candidate = mutated((f) => f.set("sub/.npmrc", Buffer.from("registry=https://registry.example.invalid/\n@scope:registry=https://registry.npmjs.org/\n@other:registry=https://npm.example.invalid/\n")));
    expect(codes(candidate)).toEqual([
      "unapproved-source sub/.npmrc: registry: https://registry.example.invalid/ (not on an approved source)",
      "unapproved-source sub/.npmrc: @other:registry: https://npm.example.invalid/ (not on an approved source)",
    ]);
  });

  it("reads a version, a range, a tag and an npm alias as registry specs", () => {
    for (const spec of ["7.8.5", "^7.0.0", "latest", "npm:semver@7.8.5", "*"]) expect(specTarget(spec)).toBeNull();
  });

  it("treats a nested manifest as content: no rule-1 or rule-4 finding from it", () => {
    const candidate = mutated((f) => f.set("fixtures/x/package.json", Buffer.from(JSON.stringify({ name: "x", version: "9.9.9", repository: "https://git.example.invalid/x.git" }))));
    expect(codes(candidate)).toEqual([]);
  });
});

describe("rule 2: deny patterns", () => {
  it("finds a hit in a file name", () => {
    expect(codes(mutated((f) => f.set("docs/Private Person.md", Buffer.from("hello\n"))))).toEqual(["private-identity docs/Private Person.md: the path matches a deny pattern: Private Person"]);
  });

  it("finds a hit in a binary's latin-1 text (PNG tEXt) and in UTF-16 of either byte order at either alignment (font names)", () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]), Buffer.from("tEXtAuthor\0Private Person", "latin1"), Buffer.from([0, 0xff])]);
    expect(codes(mutated((f) => f.set("assets/still.png", png)))).toEqual(["private-identity assets/still.png: latin1: Private Person"]);
    const be = Buffer.from("Private Person", "utf16le").swap16();
    const le = Buffer.from("Private Person", "utf16le");
    for (const [name, text] of [["be", be], ["le", le]] as const) {
      for (const lead of [4, 5]) {
        const font = Buffer.concat([Buffer.alloc(lead, 0xff), text, Buffer.from([0, 0])]);
        expect(codes(mutated((f) => f.set("assets/face.ttf", font))), `${name} at ${lead}`).toEqual(["private-identity assets/face.ttf: utf16: Private Person"]);
      }
    }
  });

  it("refuses a deny hit under dist/ too", () => {
    expect(codes(mutated((f) => f.set("dist/app.js", Buffer.from("// by Private Person\n"))))).toEqual(["private-identity dist/app.js: utf8: Private Person"]);
  });
});

describe("rule 3: identities", () => {
  it.each([
    ["a string author", { author: "Someone Else <someone@example.com>" }, "author: Someone Else <someone@example.com>"],
    ["an object author", { author: { name: "Public Person", email: "other@example.com" } }, "author: Public Person <other@example.com>"],
    ["a contributor", { contributors: ["Public Person <public.person@example.com>", { name: "Someone Else" }] }, "contributors[1]: Someone Else"],
    ["a maintainer", { maintainers: [{ name: "Someone Else", email: "someone@example.com", url: "https://example.com" }] }, "maintainers[0]: Someone Else <someone@example.com>"],
  ])("refuses %s that is not approved", (_, fields, detail) => {
    expect(codes(mutated((f) => editJson(f, "package.json", (p) => Object.assign(p, fields))))).toEqual([`unapproved-identity package.json: ${detail}`]);
  });

  it("accepts the approved identity as an object and by name alone", () => {
    expect(codes(mutated((f) => editJson(f, "package.json", (p) => Object.assign(p, { author: { name: "Public Person", email: "public.person@example.com" }, contributors: ["Public Person"] }))))).toEqual([]);
  });

  it("refuses an unreserved address, ignores reserved ones and asset names, and accepts allowEmails", () => {
    const text = `Ask ${unreserved("someone")} or someone@example.org; icon@2x.png; a@b.invalid; c@d.test\n`;
    expect(codes(mutated((f) => f.set("NOTICE", Buffer.from(text))))).toEqual([`unapproved-identity NOTICE: an e-mail address not approved: ${unreserved("someone")}`]);
    const allowing = makePolicy({ ...POLICY, allowEmails: [unreserved("someone")] });
    expect(codes(mutated((f) => f.set("NOTICE", Buffer.from(text))), { tag: "v1.0.0" }, allowing)).toEqual([]);
  });

  it("notes an address under dist/ with its count instead of failing", () => {
    const report = checkSources(mutated((f) => f.set("dist/app.js", Buffer.from(`/*! (c) ${unreserved("author")} */\n`))), POLICY, { tag: "v1.0.0" });
    expect(report.findings).toEqual([]);
    expect(report.notes).toContainEqual({ code: "dist-email", file: "dist", detail: `${unreserved("author")} in 1 built file(s)` });
  });
});

describe("rule 4: versions", () => {
  it.each([
    [{ tag: "theme-v1.0.0", tagPrefix: "theme-" }, []],
    [{ tag: "theme-v1.0.1", tagPrefix: "theme-" }, ["package.json: version 1.0.0 is not the tag's 1.0.1", 'package-lock.json: version "1.0.0" is not 1.0.1', 'package-lock.json: packages[""].version "1.0.0" is not 1.0.1']],
    [{ tag: "v1.0.0", tagPrefix: "theme-" }, ["package.json: the tag v1.0.0 is not theme-v<semver>"]],
    [{ tag: "1.0.0" }, ["package.json: the tag 1.0.0 is not v<semver>"]],
    [{ tag: "v1.0" }, ["package.json: the tag v1.0 is not v<semver>"]],
    [{ tag: "v1.0.0", range: "^2.0.0" }, ["package.json: 1.0.0 does not satisfy the range ^2.0.0"]],
    [{ tag: "v1.0.0", range: "^1.0.0" }, []],
  ])("checks the tag %j", (options, expected) => {
    expect(codes(fixture("public-candidate"), options)).toEqual(expected.map((d) => `version-mismatch ${d}`));
  });

  it("checks the lockfile's versions and dist/app.meta.json's pluginVersion against the resolved one", () => {
    const candidate = mutated((f) => {
      editJson(f, "package-lock.json", (l) => {
        l.version = "0.9.0";
        (l.packages as Record<string, Record<string, unknown>>)[""]!.version = "0.9.1";
      });
      f.set("dist/app.meta.json", Buffer.from(JSON.stringify({ pluginVersion: "0.9.2" })));
    });
    expect(codes(candidate)).toEqual([
      'version-mismatch package-lock.json: version "0.9.0" is not 1.0.0',
      'version-mismatch package-lock.json: packages[""].version "0.9.1" is not 1.0.0',
      'version-mismatch dist/app.meta.json: pluginVersion "0.9.2" is not 1.0.0',
    ]);
  });

  it("stops on a malformed lockfile or a missing package.json (exit 2), never reporting clean", () => {
    expect(() => checkSources(mutated((f) => f.set("package-lock.json", Buffer.from("{ nope"))), POLICY)).toThrow(Unreadable);
    expect(() => checkSources(mutated((f) => f.delete("package.json")), POLICY)).toThrow(Unreadable);
  });

  it("notes a candidate without a lockfile", () => {
    const report = checkSources(mutated((f) => f.delete("package-lock.json")), POLICY, { tag: "v1.0.0" });
    expect(report.findings).toEqual([]);
    expect(report.notes.map((n) => n.code)).toContain("no-lockfile");
  });
});

describe("rule 6: local paths", () => {
  const map = (sources: string[], sourceRoot?: string) => Buffer.from(JSON.stringify({ version: 3, sources, ...(sourceRoot === undefined ? {} : { sourceRoot }), mappings: "" }));
  const stub = `bb-zod-locale-stub:${localRoot("placeholder", "build", "node_modules", "zod", "index.js")}`;

  it("refuses a source map entry with an absolute build path when packed, and notes it in a managed build's dist/", () => {
    const candidate = mutated((f) => f.set("dist/server.js.map", map(["../server.ts", stub])));
    expect(codes(candidate)).toEqual([`local-path dist/server.js.map: sources: an absolute path: ${stub}`]);
    const managed = checkSources(candidate, POLICY, { tag: "v1.0.0", as: "managed-build" });
    expect(managed.findings).toEqual([]);
    expect(managed.notes).toContainEqual({ code: "local-path", file: "dist/server.js.map", detail: `sources: an absolute path: ${stub} (built on the installing host)` });
  });

  it("notes a managed build's map once per kind, with a count and the first entry", () => {
    const candidate = mutated((f) => f.set("dist/server.js.map", map(["../../package.json", "../../server.ts", "../../shared/a.ts", stub, `${stub}2`])));
    const managed = checkSources(candidate, POLICY, { tag: "v1.0.0", as: "managed-build" });
    expect(managed.notes.filter((n) => n.code === "local-path")).toEqual([
      { code: "local-path", file: "dist/server.js.map", detail: "sources: outside the package: ../../package.json and 2 more (built on the installing host)" },
      { code: "local-path", file: "dist/server.js.map", detail: `sources: an absolute path: ${stub} and 1 more (built on the installing host)` },
    ]);
    expect(codes(candidate)).toHaveLength(5);
  });

  it("refuses a map entry or sourceRoot that leaves the package", () => {
    expect(codes(mutated((f) => f.set("dist/server.js.map", map(["../../outside.ts"]))))).toEqual(["local-path dist/server.js.map: sources: outside the package: ../../outside.ts"]);
    expect(codes(mutated((f) => f.set("dist/app.js.map", map(["a.ts"], "../../src"))))).toEqual([
      "local-path dist/app.js.map: sourceRoot: outside the package: ../../src",
      "local-path dist/app.js.map: sources: outside the package: a.ts",
    ]);
    expect(codes(mutated((f) => f.set("dist/app.js.map", map(["../app.tsx", "webpack://pkg/./x.ts"]))))).toEqual([]);
  });

  it("refuses a user or build root in text, bare or as a file URL, and passes system paths", () => {
    const tmp = `/${["tmp", "build-42", "out.log"].join("/")}`;
    expect(codes(mutated((f) => f.set("README.md", Buffer.from(`See ${tmp} or file://${localRoot("x", "y")}.\nNot file:///etc/passwd or /usr/bin/env.\n`))))).toEqual([
      `local-path README.md: ${tmp}`,
      `local-path README.md: file://${localRoot("x", "y")}.`,
    ]);
  });

  it("passes a system path in a repository's own files, never in a packed candidate or a source map", () => {
    const tmp = `/${["tmp", "build-42", "out.log"].join("/")}`;
    const varTmp = `/${["var", "tmp", "x.log"].join("/")}`;
    const text = Buffer.from(`See ${tmp}, ${varTmp} and file://${tmp}.\nNot ${localRoot("x", "y")}.\n`);
    const candidate = mutated((f) => {
      f.set("README.md", text);
      f.set("docs/run.md", text);
      f.set("dist/server.js.map", map([tmp]));
    });
    for (const as of ["repo", "managed-build"] as const) {
      const report = checkSources(candidate, POLICY, { tag: "v1.0.0", as });
      const local = [...report.findings, ...report.notes].filter((f) => f.code === "local-path").map((f) => `${f.file}: ${f.detail}`);
      expect(local, as).toEqual(
        as === "repo"
          ? [`README.md: ${localRoot("x", "y")}.`, `docs/run.md: ${localRoot("x", "y")}.`, `dist/server.js.map: sources: an absolute path: ${tmp}`]
          : [`README.md: ${localRoot("x", "y")}.`, `docs/run.md: ${localRoot("x", "y")}.`, `dist/server.js.map: sources: an absolute path: ${tmp} (built on the installing host)`],
      );
    }
    expect(codes(candidate)).toEqual([
      `local-path README.md: ${tmp}`,
      `local-path README.md: file://${tmp}.`,
      `local-path README.md: ${localRoot("x", "y")}.`,
      `local-path docs/run.md: ${tmp}`,
      `local-path docs/run.md: file://${tmp}.`,
      `local-path docs/run.md: ${localRoot("x", "y")}.`,
      `local-path dist/server.js.map: sources: an absolute path: ${tmp}`,
    ]);
  });

  it("accepts a reviewed placeholder by its allowPaths entry, and logs it", () => {
    const placeholder = `/${["srv", "w"].join("/")}`;
    const candidate = mutated((f) => f.set("test/rows.ts", Buffer.from(`rootPath: "${placeholder}"\n`)));
    expect(codes(candidate)).toEqual([`local-path test/rows.ts: ${placeholder}`]);
    const allowing = makePolicy({ ...POLICY, allowPaths: [{ file: "test/rows.ts", path: placeholder }] });
    const report = checkSources(candidate, allowing, { tag: "v1.0.0" });
    expect(report.findings).toEqual([]);
    expect(report.notes).toContainEqual({ code: "allowed-path", file: "test/rows.ts", detail: `${placeholder} (allowed: ${placeholder})` });
  });
});

describe("assets", () => {
  it("lists each packaged asset's digest and size beside the licence its README row gives, or null", () => {
    const candidate = mutated((files) => {
      files.set("assets/clip.webm", Buffer.from("clip"));
      files.set("assets/font.woff2", Buffer.from("font"));
      files.set("README.md", Buffer.from("| File | What | Licence | Source |\n| --- | --- | --- | --- |\n| `assets/clip.webm` | a clip | CC0-1.0 | Original work |\n"));
    });
    expect(checkSources(candidate, POLICY, { tag: "v1.0.0" }).assets).toEqual([
      { path: "assets/clip.webm", sha256: "67905ad3cc2dd52b1f5f6a6d2814de0396618b29b4238b9af5207aeb69936e6d", bytes: 4, licence: "CC0-1.0" },
      { path: "assets/font.woff2", sha256: "795ea3efa43d0872b63bf0067be97553b46983e4f075097669391e9d15388ecc", bytes: 4, licence: null },
    ]);
  });
});

describe("reading candidates", () => {
  it("refuses a symlink in a directory without following it", () => {
    const dir = mkdtempSync(join(tmpdir(), "gnx-release-"));
    try {
      for (const [path, bytes] of fixture("public-candidate").files) writeFileSync(join(dir, path), bytes);
      symlinkSync("/etc/hostname", join(dir, "linked"));
      const candidate = readDirectory(dir);
      expect(candidate.files.has("linked")).toBe(false);
      expect(codes(candidate)).toEqual(["unsafe-entry linked: a symbolic link"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const long = `package/${"deep/".repeat(30)}file.txt`;
  it.each([
    ["a pax path past 100 bytes, read whole", [{ name: long.slice(0, 100), pax: { path: long }, data: "x" }], [long.slice("package/".length)], []],
    ["a GNU long name, read whole", [{ name: long.slice(0, 100), longName: long, data: "x" }], [long.slice("package/".length)], []],
    ["a ustar prefix", [{ name: "file.txt", prefix: "package/a", data: "x" }], ["a/file.txt"], []],
    ["a global pax path for the next entry", [{ name: "package/ignored.txt", data: "x" }], ["from-global.txt"], [], { path: "package/from-global.txt" }],
    ["a pax linkpath", [{ name: "package/a.txt", pax: { linkpath: "/etc/hostname" }, data: "x" }], [], ["unsafe-entry package/a.txt: a regular file with a link path"]],
    ["a GNU long link", [{ name: "package/a.txt", longLink: "/etc/hostname", data: "x" }], [], ["unsafe-entry package/a.txt: a regular file with a link path"]],
    ["a symlink", [{ name: "package/a", type: "2", linkname: "/etc/hostname" }], [], ['unsafe-entry package/a: tar type "2" is not a regular file or directory']],
    ["a hard link", [{ name: "package/a", type: "1", linkname: "package/b" }], [], ['unsafe-entry package/a: tar type "1" is not a regular file or directory']],
    ["an unknown typeflag", [{ name: "package/a", type: "V" }], [], ['unsafe-entry package/a: tar type "V" is not a regular file or directory']],
    ["a ../ entry", [{ name: "package/../a.txt", data: "x" }], [], ["unsafe-entry package/../a.txt: outside the package/ root"]],
    ["an entry outside package/", [{ name: "other/a.txt", data: "x" }], [], ["unsafe-entry other/a.txt: outside the package/ root"]],
  ])("tar: %s", (_, entries, paths, unsafe, globalPax?: Record<string, string>) => {
    const candidate = readTarball(tar(entries, globalPax));
    expect([...candidate.files.keys()]).toEqual(paths);
    expect(candidate.unsafe.map((f) => `${f.code} ${f.file}: ${f.detail}`)).toEqual(unsafe);
  });

  it("never reads a long name as its truncation, even when the truncation is a path of its own", () => {
    const truncation = long.slice(0, 100);
    const candidate = readTarball(tar([{ name: truncation, data: "decoy" }, { name: truncation, pax: { path: long }, data: "real" }]));
    expect([...candidate.files].map(([p, b]) => [p, b.toString()])).toEqual([
      [truncation.slice("package/".length), "decoy"],
      [long.slice("package/".length), "real"],
    ]);
  });

  it("stops on a tarball cut inside an entry", () => {
    expect(() => readTarball(tar([{ name: "package/a.txt", data: "x".repeat(600) }]).subarray(0, 1024))).toThrow(Unreadable);
  });
});
