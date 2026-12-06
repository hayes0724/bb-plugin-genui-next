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

interface LockEntry {
  version?: string;
  hasInstallScript?: boolean;
}
const lock = () => JSON.parse(read("package-lock.json")) as { packages: Record<string, LockEntry> };
const manifest = () => JSON.parse(read("package.json")) as { scripts: Record<string, string> };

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
