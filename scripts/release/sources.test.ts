// The release-source check (sources.ts) on its two fixtures and one mutation
// of the public fixture per rule. Every host, name and address here is a
// reserved placeholder; addresses at unreserved domains and local paths are
// assembled at runtime, so this file holds none for the check to find in the
// repository's own tree.
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readCandidate, readDirectory, readTarball, type Candidate } from "./candidate.ts";
import { makePolicy, readPatterns, Unreadable } from "./policy.ts";
import { checkSources, specTarget, type SourceOptions } from "./sources.ts";
import { box, com, exifApp1, ftyp, idat, iptcApp13, iTXt, jpeg, nameTable, png, sfnt, tEXt, tiff, tiffArtist, udtaComment, woff, woff2, xmpApp1, xmpExtensionApp1, xmpPacket, xmpUuid, zTXt } from "./metadata.testing.ts";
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

describe("rule 2: a package's preserved licence comment in a managed build's dist/", () => {
  const managed: SourceOptions = { tag: "v1.0.0", as: "managed-build" };
  const COMMENT = "(*! ws. MIT License. Private Person <someone@private.example.invalid> *)";
  /** A minified bundle with esbuild's end-of-file licence block: one entry per source that kept a /*! comment. */
  const bundle = (entries: ReadonlyArray<readonly [path: string, comment: string]>, code = "var a=1;") =>
    Buffer.from(`${code}\n/*! Bundled license information:\n${entries.map(([path, comment]) => `\n${path}:\n  ${comment}\n`).join("")}*/\n//# sourceMappingURL=server.js.map\n`);
  const map = (...sources: string[]) => Buffer.from(JSON.stringify({ version: 3, sources, mappings: "" }));
  const built = (js: Buffer, sources: string[] | null, file = "dist/server.js") =>
    mutated((f) => {
      f.set(file, js);
      if (sources !== null) f.set(`${file}.map`, map(...sources));
    });
  const report = (candidate: Candidate, options = managed) => checkSources(candidate, POLICY, options);
  const lines = (r: ReturnType<typeof report>) => r.findings.map((f) => `${f.code} ${f.file}:${f.line ?? ""}: ${f.detail}`);
  const WS = ["../node_modules/undici/lib/web/websocket/frame.js", "../features/own.ts"];

  it("notes a deny hit in a node_modules package's licence comment, naming the package", () => {
    const r = report(built(bundle([["undici/lib/web/websocket/frame.js", COMMENT]]), WS));
    expect(lines(r)).toEqual([]);
    expect(r.notes.filter((n) => n.code === "licence-comment")).toEqual([
      { code: "licence-comment", file: "dist/server.js", detail: "undici (undici/lib/web/websocket/frame.js): Private Person, private.example.invalid in its preserved licence comment, built on the installing host" },
    ]);
  });

  it("matches a map source that resolves above the candidate, as a workspace's hoisted node_modules does", () => {
    // genui-next's own build: its map lists ../../node_modules/… from dist/, which resolves to ../node_modules/….
    const r = report(built(bundle([["undici/lib/web/websocket/frame.js", COMMENT]]), ["../../node_modules/undici/lib/web/websocket/frame.js"]));
    expect(lines(r)).toEqual([]);
    expect(r.notes.find((n) => n.code === "licence-comment")?.detail).toMatch(/^undici \(undici\/lib\/web\/websocket\/frame\.js\): /);
  });

  it("names a scoped package by its scope and name", () => {
    const r = report(built(bundle([["@scope/pkg/lib/x.js", COMMENT]]), ["../node_modules/@scope/pkg/lib/x.js"]));
    expect(lines(r)).toEqual([]);
    expect(r.notes.find((n) => n.code === "licence-comment")?.detail).toMatch(/^@scope\/pkg \(@scope\/pkg\/lib\/x\.js\): /);
  });

  it.each([
    ["packed", { tag: "v1.0.0", as: "packed" } as SourceOptions],
    ["repo", { tag: "v1.0.0", as: "repo" } as SourceOptions],
  ])("refuses the same comment when the candidate is %s: its dist/ ships", (_, options) => {
    expect(lines(report(built(bundle([["undici/lib/web/websocket/frame.js", COMMENT]]), WS), options))).toEqual([
      "private-identity dist/server.js:5: utf8: Private Person",
      "private-identity dist/server.js:5: utf8: private.example.invalid",
    ]);
  });

  it("refuses the same address outside the licence comment, at its own line", () => {
    const r = report(built(bundle([["undici/lib/web/websocket/frame.js", COMMENT]], 'var a="someone@private.example.invalid";'), WS));
    expect(lines(r)).toEqual(["private-identity dist/server.js:1: utf8: private.example.invalid"]);
    expect(r.notes.some((n) => n.code === "licence-comment")).toBe(true);
  });

  it("refuses a licence comment whose source is the package's own code, not a node_modules package", () => {
    expect(lines(report(built(bundle([["features/own.ts", COMMENT]]), WS)))).toEqual([
      "private-identity dist/server.js:5: utf8: Private Person",
      "private-identity dist/server.js:5: utf8: private.example.invalid",
    ]);
  });

  it("refuses a licence comment when no source map says where it came from", () => {
    expect(lines(report(built(bundle([["undici/lib/web/websocket/frame.js", COMMENT]]), null)))).toHaveLength(2);
  });

  it("refuses a licence block in a shipped file outside dist/", () => {
    expect(lines(report(built(bundle([["undici/lib/web/websocket/frame.js", COMMENT]]), WS, "lib/vendor.js")))).toEqual([
      "private-identity lib/vendor.js:5: utf8: Private Person",
      "private-identity lib/vendor.js:5: utf8: private.example.invalid",
    ]);
  });

  it("refuses an inline /*! comment in dist/: only the end-of-file block names its source", () => {
    const inline = Buffer.from(`/*! ws. MIT License. Private Person */var a=1;\n//# sourceMappingURL=server.js.map\n`);
    expect(lines(report(built(inline, WS)))).toEqual(["private-identity dist/server.js:1: utf8: Private Person"]);
  });

  it("refuses a block-shaped comment that does not end the file: only esbuild's end-of-file block is read", () => {
    const early = `/*! Bundled license information:\n\nundici/lib/web/websocket/frame.js:\n  ${COMMENT}\n*/var b=2;`;
    const r = report(built(bundle([["undici/lib/web/websocket/frame.js", COMMENT]], early), WS));
    expect(lines(r)).toEqual([
      "private-identity dist/server.js:4: utf8: Private Person",
      "private-identity dist/server.js:4: utf8: private.example.invalid",
    ]);
    expect(r.notes.filter((n) => n.code === "licence-comment")).toHaveLength(1);
  });

  it("excuses only the package's entry when the block also holds the package's own code", () => {
    const r = report(built(bundle([["undici/lib/web/websocket/frame.js", COMMENT], ["features/own.ts", "(*! own. Private Person *)"]]), WS));
    expect(lines(r)).toEqual(["private-identity dist/server.js:8: utf8: Private Person"]);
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

describe("rule 3 in binaries: text-bearing metadata only, never payload", () => {
  const tag = { tag: "v1.0.0" };
  const address = unreserved("someone");
  const found = (file: string) => [`unapproved-identity ${file}: an e-mail address not approved: ${address}`];
  /** Payload bytes that read as an address in latin-1, between bytes no text holds. */
  const payload = Buffer.concat([Buffer.from([0x13, 0x37, 0xff]), Buffer.from(` ${address} `, "latin1"), Buffer.from([0xfe, 0x00])]);
  const scan = Buffer.alloc(16, 0x55);
  const named = nameTable([{ platform: 3, text: "Face" }]);

  it("ignores the Matrix rain's frame bytes that read as an address", () => {
    // 4096 bytes of the Matrix theme's assets/rain.mp4 (CC0-1.0) mdat, from byte 557056, in an ftyp and an mdat box.
    const rain = readFileSync(join(FIXTURES, "media", "rain-mdat.mp4"));
    expect(rain.toString("latin1")).toContain(["7@b", "zl"].join("."));
    expect(codes(mutated((f) => f.set("assets/rain.mp4", rain)))).toEqual([]);
  });

  it.each([
    ["a PNG's image data", "assets/still.png", () => png([idat(payload)])],
    ["a JPEG's scan", "assets/still.jpg", () => jpeg([], payload)],
    ["an MP4's mdat", "assets/clip.mp4", () => Buffer.concat([ftyp(), box("mdat", payload)])],
    ["an MP4 box outside udta and meta", "assets/clip.mp4", () => Buffer.concat([ftyp(), box("moov", box("trak", box("free", payload)))])],
    ["a TTF's glyph table", "assets/face.ttf", () => sfnt([["glyf", payload], ["name", named]])],
    ["a WOFF's glyph table", "assets/face.woff", () => woff([["glyf", payload], ["name", named]])],
    ["a WOFF2's glyph table", "assets/face.woff2", () => woff2([["glyf", payload], ["name", named]])],
  ])("ignores an address in %s", (_, file, make) => {
    expect(codes(mutated((f) => f.set(file, make())))).toEqual([]);
  });

  it.each([
    ["PNG tEXt", "assets/still.png", () => png([tEXt("Author", address), idat(scan)])],
    ["PNG zTXt", "assets/still.png", () => png([zTXt("Author", address)])],
    ["PNG iTXt", "assets/still.png", () => png([iTXt("Author", address, false)])],
    ["compressed PNG iTXt", "assets/still.png", () => png([iTXt("XML:com.adobe.xmp", xmpPacket(address), true)])],
    ["PNG eXIf", "assets/still.png", () => png([["eXIf", tiffArtist(address)]])],
    ["a JPEG comment", "assets/still.jpg", () => jpeg([com(address)], scan)],
    ["a JPEG's Exif Artist", "assets/still.jpg", () => jpeg([exifApp1(address)], scan)],
    ["a JPEG's XMP", "assets/still.jpg", () => jpeg([xmpApp1(address)], scan)],
    ["a JPEG's IPTC by-line", "assets/still.jpg", () => jpeg([iptcApp13(address)], scan)],
    ["an MP4 user-data comment", "assets/clip.mp4", () => Buffer.concat([ftyp(), box("moov", udtaComment(address)), box("mdat", scan)])],
    ["an MP4 XMP uuid box", "assets/clip.mp4", () => Buffer.concat([ftyp(), box("moov", xmpUuid(address))])],
    ["a TTF name record (UTF-16BE)", "assets/face.ttf", () => sfnt([["name", nameTable([{ platform: 3, text: `(c) ${address}` }])]])],
    ["a TTF name record (Mac)", "assets/face.ttf", () => sfnt([["name", nameTable([{ platform: 1, text: `(c) ${address}` }])]])],
    ["a WOFF name table", "assets/face.woff", () => woff([["glyf", scan], ["name", nameTable([{ platform: 3, text: address }])]])],
    ["WOFF extended metadata", "assets/face.woff", () => woff([["name", named]], `<metadata><vendor name="${address}"/></metadata>`)],
    ["a WOFF2 name table", "assets/face.woff2", () => woff2([["glyf", scan], ["name", nameTable([{ platform: 3, text: address }])]])],
    ["a WOFF2 name table after a transformed glyf", "assets/face.woff2", () => woff2([["glyf", scan], ["name", nameTable([{ platform: 3, text: address }])]], undefined, true)],
    ["a JPEG's extended XMP", "assets/still.jpg", () => jpeg([xmpExtensionApp1(`<dc:creator>${address}</dc:creator>`)], scan)],
    ["an MP4 track's user data", "assets/clip.mp4", () => Buffer.concat([ftyp(), box("moov", box("trak", udtaComment(address)))])],
    ["WOFF2 extended metadata", "assets/face.woff2", () => woff2([["name", named]], `<metadata><vendor name="${address}"/></metadata>`)],
  ])("finds an unapproved address in %s", (_, file, make) => {
    expect(codes(mutated((f) => f.set(file, make())))).toEqual(found(file));
  });

  it("finds addresses in Exif's XP tags, UserComment, Exif and GPS sub-IFDs, and IFD1", () => {
    const [xp, comment, gps, thumbnail] = ["xp", "comment", "gps", "thumbnail"].map(unreserved);
    const ascii = (text: string) => Buffer.from(`${text}\0`, "latin1");
    const exif = tiff([{ tag: 0x9c9d, type: 1, value: Buffer.from(`${xp}\0`, "utf16le") }], {
      exif: [{ tag: 0x9286, type: 7, value: Buffer.concat([Buffer.from("UNICODE\0", "latin1"), Buffer.from(comment!, "utf16le")]) }],
      gps: [{ tag: 0x001d, type: 2, value: ascii(gps!) }],
      ifd1: [{ tag: 0x013b, type: 2, value: ascii(thumbnail!) }],
    });
    const file = "assets/still.jpg";
    const report = checkSources(mutated((f) => f.set(file, jpeg([[0xe1, Buffer.concat([Buffer.from("Exif\0\0", "latin1"), exif])]], scan))), POLICY, tag);
    expect(report.findings.map((f) => f.detail).sort()).toEqual([xp, comment, gps, thumbnail].map((a) => `an e-mail address not approved: ${a}`).sort());
  });

  it.each([
    ["latin-1 text file", () => Buffer.from(`Café notice: ${address}\n`, "latin1")],
    ["UTF-16LE text file with a byte-order mark", () => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`Notice: ${address}\n`, "utf16le")])],
    ["UTF-16BE text file with a byte-order mark", () => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(`Notice: ${address}\n`, "utf16le").swap16()])],
  ])("reads a %s whole, though it is not UTF-8", (_, make) => {
    const report = checkSources(mutated((f) => f.set("NOTICE", make())), POLICY, tag);
    expect(report.findings.map((f) => `${f.code} ${f.file}: ${f.detail}`)).toEqual(found("NOTICE"));
    expect(report.notes.filter((n) => n.code === "email-sweep")).toEqual([]);
  });

  it("reads only the XMP packets of an unknown binary, and notes it", () => {
    const blob = Buffer.concat([Buffer.from("GIF89a"), payload, Buffer.from(xmpPacket(unreserved("creator")))]);
    const report = checkSources(mutated((f) => f.set("assets/anim.gif", blob)), POLICY, tag);
    expect(report.findings.map((f) => `${f.code} ${f.file}: ${f.detail}`)).toEqual([`unapproved-identity assets/anim.gif: an e-mail address not approved: ${unreserved("creator")}`]);
    expect(report.notes).toContainEqual({ code: "email-sweep", file: "assets/anim.gif", detail: "an unknown binary format: only its XMP packets were read for e-mail addresses" });
  });

  it("keeps what it read of a truncated PNG, and notes that it stopped", () => {
    const whole = png([tEXt("Author", address), idat(payload)]);
    const cut = whole.subarray(0, whole.indexOf(payload) + 4);
    const report = checkSources(mutated((f) => f.set("assets/still.png", cut)), POLICY, tag);
    expect(report.findings.map((f) => `${f.code} ${f.file}: ${f.detail}`)).toEqual(found("assets/still.png"));
    expect(report.notes).toContainEqual({ code: "email-sweep", file: "assets/still.png", detail: expect.stringMatching(/^PNG: read in part: /) });
  });

  it("still notes an address in a binary under dist/ rather than failing", () => {
    const report = checkSources(mutated((f) => f.set("dist/still.png", png([tEXt("Author", address)]))), POLICY, tag);
    expect(report.findings).toEqual([]);
    expect(report.notes).toContainEqual({ code: "dist-email", file: "dist", detail: `${address} in 1 built file(s)` });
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
