// The release checks run as the tracker runs them: `node scripts/release/cli.ts`,
// with a policy file and pattern files written here from placeholders.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const FIXTURES = fileURLToPath(new URL("./fixtures/", import.meta.url));
let dir = "";
let policy = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "gnx-release-cli-"));
  writeFileSync(join(dir, "deny.txt"), "# placeholders\nPrivate Person\n");
  writeFileSync(join(dir, "deny-cs.txt"), "private\\.example\\.invalid\n");
  policy = join(dir, "policy.json");
  writeFileSync(
    policy,
    JSON.stringify({
      sources: ["https://registry.npmjs.org/", "https://github.com/public-owner/"],
      identities: ["Public Person <public.person@example.com>"],
      denyFiles: [{ path: "deny.txt" }, { path: "deny-cs.txt", caseSensitive: true }],
    }),
  );
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const cli = (...args: string[]) => {
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", timeout: 60_000 });
  return { status: result.status, out: result.stdout, err: result.stderr };
};

describe("sources", () => {
  it("exits 0 on the public fixture and 1 on the private one, printing each finding, with --json", () => {
    expect(cli("sources", join(FIXTURES, "public-candidate"), "--policy", policy, "--tag", "v1.0.0")).toMatchObject({ status: 0, out: "release sources: clean\n" });
    expect(cli("sources", join(FIXTURES, "public-candidate"), "--policy", policy, "--tag", "v1.0.0", "--as", "repo")).toMatchObject({ status: 0, out: "release sources: clean\n" });
    const json = join(dir, "private.json");
    const refused = cli("sources", join(FIXTURES, "private-candidate"), "--policy", policy, "--tag", "v1.0.0", "--json", json);
    expect(refused.status).toBe(1);
    expect(refused.out).toContain("FAIL unapproved-source package.json:7: repository: https://git.private.example.invalid/team/theme.git (not on an approved source)");
    expect(refused.out).toContain("FAIL version-mismatch package.json: version 1.0.1 is not the tag's 1.0.0");
    expect(refused.out.trim().split("\n").at(-1)).toBe("release sources: 12 findings");
    expect(JSON.parse(readFileSync(json, "utf8")).findings).toHaveLength(12);
  });

  it("takes the policy as flags instead of, or on top of, --policy", () => {
    const flags = ["--source", "https://registry.npmjs.org/", "--source", "https://github.com/public-owner/", "--identity", "Public Person <public.person@example.com>"];
    expect(cli("sources", join(FIXTURES, "public-candidate"), ...flags, "--tag", "v1.0.0")).toMatchObject({ status: 0 });
    const denied = cli("sources", join(FIXTURES, "private-candidate"), ...flags, "--deny-file", join(dir, "deny.txt"), "--deny-file-cs", join(dir, "deny-cs.txt"), "--tag", "v1.0.1");
    expect(denied.out).toContain("FAIL private-identity NOTICE:2: utf8: Private Person");
    expect(denied.out).toContain("FAIL private-identity package.json:7: utf8: private.example.invalid");
    const lower = join(dir, "lower.txt");
    writeFileSync(lower, "private person\n");
    expect(cli("sources", join(FIXTURES, "private-candidate"), ...flags, "--deny-file", lower, "--tag", "v1.0.1").out).toContain("FAIL private-identity NOTICE:2: utf8: Private Person");
    expect(cli("sources", join(FIXTURES, "private-candidate"), ...flags, "--deny-file-cs", lower, "--tag", "v1.0.1").out).not.toContain("FAIL private-identity NOTICE");
    const extra = cli("sources", join(FIXTURES, "public-candidate"), "--policy", policy, "--allow-path", "README.md:/x", "--identity", "Other Person <other@example.com>", "--json", join(dir, "extra.json"));
    expect(extra.status).toBe(0);
  });

  it("prints each packaged asset with its digest, size and README licence", () => {
    const candidate = join(dir, "with-assets");
    mkdirSync(join(candidate, "assets"), { recursive: true });
    writeFileSync(join(candidate, "package.json"), JSON.stringify({ name: "p", version: "1.0.0" }));
    writeFileSync(join(candidate, "assets", "clip.webm"), "clip");
    writeFileSync(join(candidate, "README.md"), "| `assets/clip.webm` | a clip | CC0-1.0 | Original work |\n");
    const result = cli("sources", candidate, "--policy", policy);
    expect(result.out).toContain("asset assets/clip.webm 4 bytes sha256:67905ad3cc2dd52b1f5f6a6d2814de0396618b29b4238b9af5207aeb69936e6d licence CC0-1.0\n");
  });

  it("exits 2 on a usage error, an unreadable policy or candidate, and never prints clean", () => {
    for (const args of [
      ["sources", join(FIXTURES, "public-candidate")],
      ["sources", join(FIXTURES, "public-candidate"), "--source", "http://registry.example.invalid/"],
      ["sources", join(FIXTURES, "public-candidate"), "--deny-file", join(dir, "none.txt")],
      ["sources", join(FIXTURES, "public-candidate"), "--policy", policy, "--allow-path", "README.md"],
      ["sources", join(FIXTURES, "public-candidate"), "--policy", join(dir, "none.json")],
      ["sources", join(dir, "none"), "--policy", policy],
      ["sources", join(FIXTURES, "public-candidate"), "--policy", policy, "--as", "other"],
      ["sources", join(FIXTURES, "public-candidate"), "--policy", policy, "--nope"],
      ["publish"],
    ]) {
      const result = cli(...args);
      expect(result.status, args.join(" ")).toBe(2);
      expect(result.out).not.toContain("clean");
      expect(result.err).toMatch(/^release: /);
    }
  });
});

describe("history and compare", () => {
  it("scans a repository's history and prints the push command for exactly the scanned refs", () => {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Public Person", GIT_AUTHOR_EMAIL: "public.person@example.com", GIT_COMMITTER_NAME: "Public Person", GIT_COMMITTER_EMAIL: "public.person@example.com" };
    execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"], { env });
    execFileSync("git", ["-C", repo, "commit", "-q", "--allow-empty", "-m", "one"], { env });
    const result = cli("history", "--repo", repo, "--policy", policy);
    expect(result.status).toBe(0);
    expect(result.out).toMatch(/^scope refs\/heads\/main [0-9a-f]{40}\nrelease history: clean\npush only these refs, by name: git push <remote> refs\/heads\/main\n$/);
    execFileSync("git", ["-C", repo, "commit", "-q", "--allow-empty", "-m", "two"], { env: { ...env, GIT_AUTHOR_NAME: "Private Person" } });
    expect(cli("history", "--repo", repo, "--policy", policy)).toMatchObject({ status: 1 });
  });

  it("compares two builds made at one path, and refuses two made at different paths", () => {
    const a = join(dir, "a");
    const b = join(dir, "b");
    for (const d of [a, b]) {
      mkdirSync(join(d, "dist"), { recursive: true });
      writeFileSync(join(d, "dist", "app.js"), "x");
    }
    expect(cli("compare", "--a", a, "--a-built-at", "/w/build", "--b", b, "--b-built-at", "/w/build")).toMatchObject({ status: 0 });
    writeFileSync(join(b, "dist", "app.js"), "y");
    const differ = cli("compare", "--a", a, "--a-built-at", "/w/build", "--b", b, "--b-built-at", "/w/build");
    expect(differ.status).toBe(1);
    expect(differ.out).toContain("FAIL differ dist/app.js: the builds differ from byte 0");
    const apart = cli("compare", "--a", a, "--a-built-at", "/w/one", "--b", b, "--b-built-at", "/w/two");
    expect(apart.status).toBe(2);
    expect(apart.err).toMatch(/different paths/);
  });
});
