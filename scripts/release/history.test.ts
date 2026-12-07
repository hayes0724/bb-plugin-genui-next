// The raw-object history scan (history.ts) on throwaway repositories with
// placeholder identities. Each row builds exactly the history it needs.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanHistory, signatureOf, type HistoryOptions } from "./history.ts";
import { readPatterns, Unreadable } from "./policy.ts";

const OK = { name: "Public Person", email: "public.person@example.com" };
const OTHER = { name: "Private Person", email: "private.person@example.invalid" };
type Who = { name: string; email: string };
const IDENTITIES = [`${OK.name} <${OK.email}>`];
const DENY = readPatterns("secret-word", false);

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

const env = (author: Who, committer: Who = author) => ({
  ...process.env,
  GIT_AUTHOR_NAME: author.name,
  GIT_AUTHOR_EMAIL: author.email,
  GIT_COMMITTER_NAME: committer.name,
  GIT_COMMITTER_EMAIL: committer.email,
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
});

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "gnx-history-"));
  dirs.push(dir);
  const run = (args: string[], who: Who = OK, committer: Who = who, input?: string) => execFileSync("git", ["-C", dir, ...args], { env: env(who, committer), encoding: "utf8", input }).trim();
  run(["init", "-q", "-b", "main"]);
  const write = (path: string, content: string | Buffer) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  const commit = (message: string, who: Who = OK, committer: Who = who, files: Record<string, string | Buffer> = { [`${message}.txt`]: message }) => {
    for (const [path, content] of Object.entries(files)) write(path, content);
    run(["add", "-A"]);
    run(["commit", "-q", "--allow-empty", "-m", message], who, committer);
    return run(["rev-parse", "HEAD"]);
  };
  return { dir, run, write, commit };
}

const scan = (dir: string, more: Partial<HistoryOptions> = {}) => scanHistory({ repo: dir, identities: IDENTITIES, deny: DENY, ...more });
const lines = (dir: string, more: Partial<HistoryOptions> = {}) => scan(dir, more).findings.map((f) => `${f.code}: ${f.detail}`);
const who = (w: Who) => `${w.name} <${w.email}>`;

describe("identities", () => {
  it("passes a history with approved identities only, and reports its scope", () => {
    const r = repo();
    r.commit("one");
    const tip = r.commit("two");
    r.run(["tag", "-a", "v1.0.0", "-m", "release"]);
    const report = scan(r.dir);
    expect(report.findings).toEqual([]);
    expect(report.scope.map((s) => s.ref)).toEqual(["refs/heads/main", "refs/tags/v1.0.0"]);
    expect(report.scope[0]!.oid).toBe(tip);
    expect(report.counts).toMatchObject({ commits: 2, tags: 1 });
  });

  it.each([
    ["an author", OTHER, OK, "author"],
    ["a committer", OK, OTHER, "committer"],
  ])("refuses %s that is not approved", (_, author, committer, role) => {
    const r = repo();
    r.commit("one");
    const bad = r.commit("two", author, committer);
    expect(lines(r.dir)).toEqual([`unapproved-identity: ${role}: ${who(OTHER)} (1 object, first ${bad})`]);
  });

  it("refuses the same e-mail under another name", () => {
    const r = repo();
    const bad = r.commit("one", { name: "Public P.", email: OK.email });
    expect(lines(r.dir)).toEqual([
      `unapproved-identity: author: Public P. <${OK.email}> (1 object, first ${bad})`,
      `unapproved-identity: committer: Public P. <${OK.email}> (1 object, first ${bad})`,
    ]);
  });

  it("refuses an annotated tag's tagger, through a tag of a tag", () => {
    const r = repo();
    r.commit("one");
    r.run(["tag", "-a", "inner", "-m", "inner"], OTHER);
    const inner = r.run(["rev-parse", "inner"]);
    r.run(["tag", "-a", "outer", "inner", "-m", "outer"]);
    r.run(["tag", "-d", "inner"]);
    expect(lines(r.dir)).toEqual([`unapproved-identity: tagger: ${who(OTHER)} (1 object, first ${inner})`]);
  });

  it("refuses the tagger of a tag a merge embeds (mergetag)", () => {
    const r = repo();
    const base = r.commit("one");
    const tree = r.run(["rev-parse", "HEAD^{tree}"]);
    const embedded = [`object ${base}`, "type commit", "tag side", `tagger ${who(OTHER)} 1700000000 +0000`, "", "side"];
    const raw = [`tree ${tree}`, `parent ${base}`, `author ${who(OK)} 1700000000 +0000`, `committer ${who(OK)} 1700000000 +0000`, `mergetag ${embedded[0]}`, ...embedded.slice(1).map((l) => ` ${l}`), "", "Merge tag 'side'", ""].join("\n");
    const merge = r.run(["hash-object", "-t", "commit", "-w", "--stdin"], OK, OK, raw);
    r.run(["update-ref", "refs/heads/main", merge]);
    expect(lines(r.dir)).toEqual([`unapproved-identity: mergetag tagger: ${who(OTHER)} (1 object, first ${merge})`]);
  });

  it("finds a commit hidden behind a replace ref, and lists the replace ref", () => {
    const r = repo();
    r.commit("one");
    const bad = r.commit("two", OTHER);
    r.run(["reset", "-q", "--hard", "HEAD~1"]);
    const good = r.commit("two");
    r.run(["update-ref", "refs/heads/main", bad]);
    r.run(["replace", bad, good]);
    const found = lines(r.dir);
    expect(found).toContain(`out-of-scope-ref: refs/replace/${bad} (commit ${good}) is not scanned and must not be pushed`);
    expect(found).toContain(`unapproved-identity: author: ${who(OTHER)} (1 object, first ${bad})`);
  });

  it("finds an unapproved commit under a lightweight tag", () => {
    const r = repo();
    r.commit("one");
    const bad = r.commit("two", OTHER);
    r.run(["tag", "light"]);
    r.run(["reset", "-q", "--hard", "HEAD~1"]);
    expect(lines(r.dir)).toEqual([`unapproved-identity: author: ${who(OTHER)} (1 object, first ${bad})`, `unapproved-identity: committer: ${who(OTHER)} (1 object, first ${bad})`]);
  });
});

describe("scope", () => {
  it("lists a note and a remote-tracking ref when they are outside --ref, and scans them when inside", () => {
    const r = repo();
    const base = r.commit("one");
    r.run(["notes", "add", "-m", "a note", base], OTHER);
    const notes = r.run(["rev-parse", "refs/notes/commits"]);
    r.run(["checkout", "-q", "-b", "side"]);
    const remote = r.commit("remote", OTHER);
    r.run(["update-ref", "refs/remotes/origin/x", remote]);
    r.run(["checkout", "-q", "main"]);
    r.run(["branch", "-D", "side"]);

    const out = lines(r.dir, { refs: ["refs/heads/main"] });
    expect(out).toEqual([
      `out-of-scope-ref: refs/notes/commits (commit ${notes}) is not scanned and must not be pushed`,
      `out-of-scope-ref: refs/remotes/origin/x (commit ${remote}) is not scanned and must not be pushed`,
    ]);

    // In scope, both are read: the notes commit first (refs in for-each-ref order), then the remote one.
    expect(lines(r.dir, { refs: ["refs/heads/main", "refs/notes/commits", "refs/remotes/origin/x"] })).toEqual([
      `unapproved-identity: author: ${who(OTHER)} (2 objects, first ${notes})`,
      `unapproved-identity: committer: ${who(OTHER)} (2 objects, first ${notes})`,
    ]);
  });

  it("does not scan a branch left out of --ref", () => {
    const r = repo();
    r.commit("one");
    r.run(["checkout", "-q", "-b", "wip"]);
    const bad = r.commit("wip", OTHER);
    r.run(["checkout", "-q", "main"]);
    expect(lines(r.dir, { refs: ["refs/heads/main"] })).toEqual([`out-of-scope-ref: refs/heads/wip (commit ${bad}) is not scanned and must not be pushed`]);
  });

  it("lists a detached HEAD", () => {
    const r = repo();
    const one = r.commit("one");
    r.run(["checkout", "-q", "--detach", one]);
    expect(lines(r.dir)).toEqual([`out-of-scope-ref: HEAD is detached at ${one}`]);
  });

  it("stops on a shallow clone, info/grafts, or a --ref that is not there", () => {
    const r = repo();
    r.commit("one");
    r.commit("two");
    const shallow = mkdtempSync(join(tmpdir(), "gnx-history-"));
    dirs.push(shallow);
    execFileSync("git", ["clone", "-q", "--depth", "1", `file://${r.dir}`, shallow], { env: env(OK) });
    expect(() => scan(shallow)).toThrow(/shallow/);
    expect(() => scan(r.dir, { refs: ["refs/heads/nope"] })).toThrow(Unreadable);
    writeFileSync(join(r.dir, ".git", "info", "grafts"), "");
    expect(() => scan(r.dir)).toThrow(/grafts/);
  });
});

describe("content", () => {
  it("finds a word first written while committing a --no-ff merge, which a plain git log -p never shows", () => {
    const r = repo();
    r.commit("one", OK, OK, { "a.txt": "base\n" });
    r.run(["checkout", "-q", "-b", "side"]);
    r.commit("side", OK, OK, { "b.txt": "side\n" });
    r.run(["checkout", "-q", "main"]);
    r.run(["merge", "-q", "--no-ff", "--no-commit", "side"]);
    r.write("a.txt", "base\nsecret-word\n");
    r.run(["add", "a.txt"]);
    r.run(["commit", "-q", "-m", "Merge side"]);
    expect(r.run(["log", "-p", "--format=%h"])).not.toContain("secret-word");
    const found = scan(r.dir).findings;
    expect(found.map((f) => [f.code, f.file?.replace(/ \(blob [0-9a-f]+\)$/, ""), f.line, f.detail])).toEqual([["private-identity", "a.txt", 2, "utf8: secret-word"]]);
  });

  it("finds a word in a binary blob (latin-1 and UTF-16), in a path, and in a message", () => {
    const r = repo();
    const latin = Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from("secret-word", "latin1"), Buffer.from([0xff])]);
    const wide = Buffer.concat([Buffer.from([0, 1]), Buffer.from("secret-word", "utf16le")]);
    const commit = r.commit("binary", OK, OK, { "a.bin": latin, "b.bin": wide, "docs/secret-word.md": "x\n" });
    r.commit("tell secret-word", OK, OK, {});
    const found = scan(r.dir).findings.map((f) => `${f.file?.replace(/ \(blob [0-9a-f]+\)$/, "").replace(/^[0-9a-f]{40} /, "<commit> ")}: ${f.detail}`);
    expect(found.sort()).toEqual(["<commit> commit message: secret-word", "a.bin: latin1: secret-word", "b.bin: utf16: secret-word", "docs/secret-word.md: the path matches a deny pattern: secret-word"].sort());
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe("signatures", () => {
  /** An SSH signature blob for a placeholder key: "SSHSIG", version 1, the key, then the rest. */
  const sshSignature = () => {
    const key = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)]);
    const blob = Buffer.concat([Buffer.from("SSHSIG"), Buffer.from([0, 0, 0, 1]), Buffer.from([0, 0, 0, key.length]), key, Buffer.alloc(16)]);
    return { key, armored: `-----BEGIN SSH SIGNATURE-----\n${blob.toString("base64").match(/.{1,70}/g)!.join("\n")}\n-----END SSH SIGNATURE-----` };
  };

  it("notes an SSH-signed commit with its key, without failing", () => {
    const r = repo();
    const base = r.commit("one");
    const tree = r.run(["rev-parse", "HEAD^{tree}"]);
    const { armored } = sshSignature();
    const raw = [`tree ${tree}`, `parent ${base}`, `author ${who(OK)} 1700000000 +0000`, `committer ${who(OK)} 1700000000 +0000`, `gpgsig ${armored.split("\n")[0]}`, ...armored.split("\n").slice(1).map((l) => ` ${l}`), "", "signed", ""].join("\n");
    const signed = r.run(["hash-object", "-t", "commit", "-w", "--stdin"], OK, OK, raw);
    r.run(["update-ref", "refs/heads/main", signed]);
    const report = scan(r.dir);
    expect(report.findings).toEqual([]);
    expect(report.notes).toEqual([{ code: "signature", file: signed, detail: `gpgsig: SSH ${signatureOf(armored)!.key}` }]);
    expect(signatureOf(armored)!.key).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
  });

  it("reads an OpenPGP signature's issuer fingerprint, and an X.509 signature's type", () => {
    const fingerprint = Buffer.alloc(20, 0xab);
    const hashed = Buffer.concat([Buffer.from([22, 33, 4]), fingerprint]);
    const body = Buffer.concat([Buffer.from([4, 0, 1, 8]), Buffer.from([0, hashed.length]), hashed, Buffer.from([0, 0]), Buffer.from([0x12, 0x34])]);
    const packet = Buffer.concat([Buffer.from([0xc2, body.length]), body]);
    const pgp = `-----BEGIN PGP SIGNATURE-----\n\n${packet.toString("base64")}\n=abcd\n-----END PGP SIGNATURE-----`;
    expect(signatureOf(pgp)).toEqual({ type: "OpenPGP", key: fingerprint.toString("hex") });
    expect(signatureOf("-----BEGIN SIGNED MESSAGE-----\nAAAA\n-----END SIGNED MESSAGE-----")).toEqual({ type: "X.509", key: null });
  });
});
