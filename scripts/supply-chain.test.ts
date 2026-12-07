// Install scripts never run unless this file names them. A committed .npmrc
// turns npm's lifecycle scripts off for every command in the repository, and
// `npm run setup` rebuilds the one dependency the tests need. Any other
// package that declares an install script fails here until someone decides
// which list it belongs on.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (file: string) => readFileSync(`${ROOT}${file}`, "utf8");

/** Packages whose install script `npm run setup` runs. */
export const REBUILT = ["better-sqlite3"] as const;
/** Packages whose install script is known and never runs. */
export const BLOCKED = ["@openuidev/lang-core", "fsevents"] as const;

/**
 * The OpenUI packages and what they pull in, each read before it was first
 * installed: the version and the lockfile's integrity hash. An upgrade is a
 * new audit and a change here (README, "Installing dependencies").
 */
export const AUDITED: Readonly<Record<string, { version: string; integrity: string }>> = {
  "@openuidev/react-lang": {
    version: "1.2.1",
    integrity: "sha512-AtOJZXRDSzd3Wn6wXQYaxOC+LnfYXUS+NZJXtkXOAR7BMjhiT7FlID4f0x1UehQb+V6D6REubAfexW1Mq22PLw==",
  },
  "@openuidev/lang-core": {
    version: "1.2.1",
    integrity: "sha512-9rLIVYMBoGBUuF0NbehpFDwm5K6OLlERyhN5d2lH0HK+FZ/hIfEIlMhMlEoBkYtGDgY8TVVzOlB27amfgx7YlA==",
  },
  "@openuidev/observability": {
    version: "0.0.4",
    integrity: "sha512-4fjIrWu3TqTlfDE/m7cG10CH1vV7wQk5GPwMOmXeF9vJtkg92dg4Bdk3AjKgud7H7Xypwwjgt52VcLGZCE2CJQ==",
  },
  "@openuidev/devtools": {
    version: "0.3.2",
    integrity: "sha512-ToTW6bDbCrz5pmPmtZ7tXddTBcE5R4D+pRyuyuF1cT3T2XhbwYfwMWF+Fpq+Fl9USNwUxWkMSSeiajtNbRbkOQ==",
  },
  "ci-info": {
    version: "4.5.0",
    integrity: "sha512-d1uM8k5UZEyPza1n/MG3ko8nKupKN0KJpFsipgPcgaCCvV+IqIfJ+NzTjetlLM+UcXZx3+cLrNr76+eAO7G1Mw==",
  },
};

interface LockEntry {
  version?: string;
  integrity?: string;
  resolved?: string;
  hasInstallScript?: boolean;
}
const lock = () => JSON.parse(read("package-lock.json")) as { packages: Record<string, LockEntry> };
const manifest = () =>
  JSON.parse(read("package.json")) as {
    scripts: Record<string, string>;
    dependencies: Record<string, string>;
    overrides?: Record<string, string>;
  };

/** The package name of a lockfile key such as `node_modules/a/node_modules/@b/c`. */
const packageName = (key: string) => key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);

/** The `name=value` settings of an npmrc file, comments and blank lines dropped. */
function npmrc(text: string): Map<string, string> {
  const settings = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const eq = line.indexOf("=");
    if (eq > 0) settings.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  return settings;
}

describe("install scripts", () => {
  it("turns npm's lifecycle scripts off in the committed .npmrc", () => {
    expect(npmrc(read(".npmrc")).get("ignore-scripts")).toBe("true");
  });

  it("puts every lockfile entry with an install script on the rebuilt or the blocked list", () => {
    const known = new Set<string>([...REBUILT, ...BLOCKED]);
    const unlisted = Object.entries(lock().packages)
      .filter(([key, entry]) => key !== "" && entry.hasInstallScript === true)
      .map(([key]) => packageName(key))
      .filter((name) => !known.has(name));
    expect(unlisted).toEqual([]);
  });

  it("rebuilds exactly the rebuilt list in npm run setup", () => {
    expect(manifest().scripts.setup).toBe(`npm ci && npm rebuild ${REBUILT.join(" ")} --ignore-scripts=false`);
  });

  it("has no pre or post script, which ignore-scripts would skip silently", () => {
    expect(Object.keys(manifest().scripts).filter((name) => /^(pre|post)/.test(name))).toEqual([]);
  });

  it("is what npm itself reads in the repository", () => {
    const value = execFileSync("npm", ["config", "get", "ignore-scripts"], { cwd: ROOT, encoding: "utf8" });
    expect(value.trim()).toBe("true");
  });
});

describe("the lockfile", () => {
  it("resolves every package from the public registry", () => {
    const elsewhere = Object.entries(lock().packages)
      .filter(([, entry]) => entry.resolved !== undefined && !entry.resolved.startsWith("https://registry.npmjs.org/"))
      .map(([key]) => key);
    expect(elsewhere).toEqual([]);
  });
});

describe("the OpenUI packages", () => {
  it("are runtime dependencies at exact versions", () => {
    const { dependencies } = manifest();
    expect(dependencies["@openuidev/react-lang"]).toBe("1.2.1");
    expect(dependencies["@openuidev/lang-core"]).toBe("1.2.1");
  });

  it("override every audited package to its audited version", () => {
    const expected = Object.fromEntries(
      Object.entries(AUDITED)
        .filter(([name]) => name !== "@openuidev/react-lang")
        .map(([name, { version }]) => [name, version]),
    );
    expect(manifest().overrides).toEqual(expected);
  });

  it("are locked at exactly the audited version and integrity, each once", () => {
    const watched = (name: string) => name.startsWith("@openuidev/") || name === "ci-info";
    const locked = Object.entries(lock().packages)
      .filter(([key]) => key !== "" && watched(packageName(key)))
      .map(([key, entry]) => ({ name: packageName(key), version: entry.version, integrity: entry.integrity }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const audited = Object.entries(AUDITED)
      .map(([name, entry]) => ({ name, ...entry }))
      .sort((a, b) => a.name.localeCompare(b.name));
    expect(locked).toEqual(audited);
  });
});

/**
 * The bb CLI that CI's build scan runs: its own package root under
 * tools/bb-app, one exact bb-app version (the BB hosts' version), a lockfile
 * from the public registry, installed by `npm ci` with install scripts off.
 */
describe("the CI's bb CLI", () => {
  const TOOL = "tools/bb-app/";
  const toolManifest = () => JSON.parse(read(`${TOOL}package.json`)) as { private?: boolean; dependencies: Record<string, string> };
  const toolLock = () =>
    JSON.parse(read(`${TOOL}package-lock.json`)) as {
      lockfileVersion: number;
      packages: Record<string, LockEntry & { dependencies?: Record<string, string>; inBundle?: boolean }>;
    };

  it("is one exact bb-app version, in the manifest and the lockfile alike", () => {
    const manifest = toolManifest();
    expect(manifest.private).toBe(true);
    expect(Object.keys(manifest.dependencies)).toEqual(["bb-app"]);
    const version = manifest.dependencies["bb-app"]!;
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    const lock = toolLock();
    expect(lock.lockfileVersion).toBe(3);
    expect(lock.packages[""]?.dependencies).toEqual(manifest.dependencies);
    expect(lock.packages["node_modules/bb-app"]?.version).toBe(version);
  });

  it("is locked from the public registry, every package with its integrity (npm's bundled ones ship inside npm)", () => {
    const entries = Object.entries(toolLock().packages).filter(([key]) => key !== "");
    expect(entries.length).toBeGreaterThan(1);
    expect(entries.filter(([, entry]) => entry.resolved !== undefined && !entry.resolved.startsWith("https://registry.npmjs.org/")).map(([key]) => key)).toEqual([]);
    expect(entries.filter(([, entry]) => entry.inBundle !== true && (entry.integrity === undefined || entry.resolved === undefined)).map(([key]) => key)).toEqual([]);
  });

  it("installs with install scripts off: its own .npmrc says so, since the repository's is not read there", () => {
    expect(npmrc(read(`${TOOL}.npmrc`)).get("ignore-scripts")).toBe("true");
    const value = execFileSync("npm", ["config", "get", "ignore-scripts"], { cwd: `${ROOT}${TOOL}`, encoding: "utf8" });
    expect(value.trim()).toBe("true");
  });

  it("is what CI installs: npm ci in the tool directory with scripts off, and no bb-app installed by version", () => {
    const ci = read(".gitea/workflows/ci.yml");
    const step = /- name: Install the bb CLI\n((?: {8}.*\n)+)/.exec(ci)?.[1] ?? "";
    expect(step).toContain("working-directory: tools/bb-app");
    expect(step).toMatch(/^ +npm ci --ignore-scripts$/m);
    expect(ci).not.toMatch(/npm (install|i|add)\b[^\n]*bb-app/);
    expect(ci).not.toContain("bb-app@");
  });

  it("is checked against the pin before the build scan runs", () => {
    const step = /- name: Build scan\n((?: {8}.*\n)+)/.exec(read(".gitea/workflows/ci.yml"))?.[1] ?? "";
    expect(step).toContain(`require("./tools/bb-app/package.json").dependencies["bb-app"]`);
    expect(step).toMatch(/if \[ "\$\{found\}" != "\$\{pinned\}" \]; then .*exit 1; fi\n[^\n]*npm run build:scan/);
  });
});
