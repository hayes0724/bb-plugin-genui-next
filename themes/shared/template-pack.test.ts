// A theme repository made from the template publishes with `npm pack`. A
// built copy holds dist/, whose source map carries the build's absolute path,
// so the template's .gitignore (written by vendorInto) keeps dist/ and
// node_modules/ out of the package. This packs a copy of each vendored package
// with a fake build in it and lists what npm would publish.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

/** What `npm pack` would put in the package, with the host's npm configuration shut out. */
function packed(dir: string): string[] {
  const config = mkdtempSync(join(tmpdir(), "gnx-pack-config-"));
  dirs.push(config);
  writeFileSync(join(config, "user"), "");
  writeFileSync(join(config, "global"), "");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_/i.test(key)));
  const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts", "--cache", join(config, "cache")], {
    cwd: dir,
    encoding: "utf8",
    env: { ...env, NPM_CONFIG_USERCONFIG: join(config, "user"), NPM_CONFIG_GLOBALCONFIG: join(config, "global") },
  });
  return (JSON.parse(out) as { files: { path: string }[] }[])[0]!.files.map((f) => f.path).sort();
}

describe.each(["theme-default", "fixtures/theme-fixture-dawn"])("npm pack of a built themes/%s", (name) => {
  it("leaves out dist/ and node_modules/", () => {
    const copy = mkdtempSync(join(tmpdir(), "gnx-pack-"));
    dirs.push(copy);
    cpSync(join(root, "themes", name), copy, { recursive: true, filter: (path) => !path.includes(`${name}/node_modules`) && !path.includes(`${name}/dist`) });
    mkdirSync(join(copy, "dist"));
    writeFileSync(join(copy, "dist", "server.js.map"), JSON.stringify({ sources: ["/build/server.ts"] }));
    mkdirSync(join(copy, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(copy, "node_modules", "dep", "index.js"), "");
    const files = packed(copy);
    expect(files).toContain("package.json");
    expect(files).toContain("server.ts");
    expect(files.filter((path) => path.startsWith("dist/") || path.startsWith("node_modules/"))).toEqual([]);
  });
});
