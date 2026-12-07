// The paired-build gate's logic (scripts/paired-build.ts): the shell variant,
// what a build measures, the check that both builds are the same build, and
// the 400,000-byte budget for GenUI's raw JS delta (dist/app.js and every
// chunk). The builds themselves run in paired-build.run.ts and are checked in
// paired-build.gate.test.ts (npm run paired-build).
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { BUILTIN_PACKS } from "../features/genui/engine";
import { BUDGET_BYTES, SHELL_EDITS, budget, buildMismatches, jsBytes, measureDist, omitGenui, omitGenuiSettings, packSizes, shellGitignore, summarize, type BuildMeta } from "./paired-build";

const REGISTRY = readFileSync(join(__dirname, "../features/app.ts"), "utf8");
const SETTINGS = readFileSync(join(__dirname, "../features/settings.ts"), "utf8");
/** The lines of `before` that `after` no longer has. */
const removedLines = (before: string, after: string) => before.split("\n").filter((line) => !after.split("\n").includes(line));

describe("the shell variant", () => {
  it("is the app registry with GenUI's feature, its Settings view and its import removed, and nothing else", () => {
    const shell = omitGenui(REGISTRY);
    expect(shell).not.toMatch(/genui/i);
    const removed = REGISTRY.split("\n").filter((line) => !shell.split("\n").includes(line));
    expect(removed).toEqual([
      'import { genuiView, registerGenuiApp } from "./genui/app";',
      expect.stringContaining(", genuiView]"),
      expect.stringContaining("registerGenuiApp, registerSettingsShell"),
    ]);
    const views = (source: string) => /settingsViews[^=]*=\s*\[(.*)\];/.exec(source)![1]!.split(", ");
    expect(views(shell)).toEqual(views(REGISTRY).filter((view) => view !== "genuiView"));
    // Every other entry stays, in order, whatever features are added later.
    const entries = (source: string) => /appFeatures[^=]*=\s*\[(.*)\];/.exec(source)![1]!.split(", ");
    expect(entries(REGISTRY)).toContain("registerGenuiApp");
    expect(entries(shell)).toEqual(entries(REGISTRY).filter((entry) => entry !== "registerGenuiApp"));
  });

  it("refuses a registry whose GenUI registration it cannot find exactly once", () => {
    expect(() => omitGenui(REGISTRY.replace('import { genuiView, registerGenuiApp } from "./genui/app";\n', ""))).toThrow(/import/);
    expect(() => omitGenui(REGISTRY.replace(", genuiView]", "]"))).toThrow(/settingsViews/);
    expect(() => omitGenui(REGISTRY.replace("registerGenuiApp, ", ""))).toThrow(/appFeatures/);
    expect(() => omitGenui(`${REGISTRY}\nexport const again = [registerGenuiApp, registerGenuiApp];\n`)).toThrow();
    expect(() => omitGenui(`${REGISTRY}\nexport const again = registerGenuiApp;\n`)).toThrow(/appFeatures/);
  });

  // The settings contract imports GenUI's preset section (its paths, schema and
  // built-in pack descriptors), which would otherwise stay in the shell's app.js.
  it("is the settings file with GenUI's preset section and its import removed, and nothing else", () => {
    const shell = omitGenuiSettings(SETTINGS);
    expect(shell).not.toMatch(/genui/i);
    expect(removedLines(SETTINGS, shell)).toEqual(['import { genuiSection } from "./genui/paths";', "export const presetSections: readonly PresetSection[] = [genuiSection];"]);
    expect(shell).toContain("export const presetSections: readonly PresetSection[] = [];");
  });

  it("refuses a settings file whose GenUI section it cannot find exactly once", () => {
    expect(() => omitGenuiSettings(SETTINGS.replace('import { genuiSection } from "./genui/paths";\n', ""))).toThrow(/import/);
    expect(() => omitGenuiSettings(SETTINGS.replace("[genuiSection]", "[]"))).toThrow(/presetSections/);
    // GenUI's section still referenced twice, but no longer all of presetSections.
    expect(() => omitGenuiSettings(SETTINGS.replace("[genuiSection]", "[genuiSection, otherSection]"))).toThrow(/presetSections/);
    expect(() => omitGenuiSettings(`${SETTINGS}\nexport const again = genuiSection;\n`)).toThrow(/presetSections/);
  });

  it("applies every edit to the committed files, and leaves no GenUI import in the app's shared modules", () => {
    expect(Object.keys(SHELL_EDITS).sort()).toEqual([".gitignore", "features/app.ts", "features/settings.ts"]);
    for (const [file, edit] of Object.entries(SHELL_EDITS)) {
      const committed = readFileSync(join(__dirname, "..", file), "utf8");
      const shell = edit(committed);
      expect(shell, file).not.toBe(committed);
      if (file.endsWith(".ts")) expect(shell, file).not.toMatch(/genui/i);
    }
  });
});

describe("the shell's stylesheet", () => {
  // BB's builder scans the whole plugin directory for Tailwind classes, skipping
  // what .gitignore names. Without this the shell's app.css carries GenUI's classes.
  it("leaves GenUI's sources out of the Tailwind scan and keeps every existing ignore", () => {
    const committed = readFileSync(join(__dirname, "../.gitignore"), "utf8");
    const shell = shellGitignore(committed);
    expect(shell.startsWith(committed)).toBe(true);
    expect(shell.split("\n")).toContain("features/genui/");
    expect(shellGitignore("dist/")).toBe("dist/\nfeatures/genui/\n");
  });
});

describe("the budget", () => {
  it("is 400,000 raw bytes of dist/app.js", () => {
    expect(BUDGET_BYTES).toBe(400_000);
  });

  it("passes at exactly the budget with no headroom, and fails one byte over", () => {
    expect(budget(238_269, 638_269)).toEqual({ shellBytes: 238_269, genuiBytes: 638_269, deltaBytes: 400_000, headroomBytes: 0, pass: true });
    expect(budget(238_269, 638_270)).toEqual({ shellBytes: 238_269, genuiBytes: 638_270, deltaBytes: 400_001, headroomBytes: -1, pass: false });
  });

  it("reports the prototype's measurement as the research recorded it", () => {
    expect(budget(238_269, 531_314)).toMatchObject({ deltaBytes: 293_045, headroomBytes: 106_955, pass: true });
  });

  it("refuses sizes that are not whole non-negative byte counts", () => {
    expect(() => budget(-1, 10)).toThrow();
    expect(() => budget(10, Number.NaN)).toThrow();
    expect(() => budget(1.5, 10)).toThrow();
  });
});

describe("the same build", () => {
  const meta: BuildMeta = { bbVersion: "0.51.0", pluginSdkVersion: "0.6.216", sdkVersion: "0.6.216", artifactFormatVersion: 2 };

  it("needs the same BB and SDK on both sides", () => {
    expect(buildMismatches(meta, { ...meta })).toEqual([]);
    expect(buildMismatches(meta, { ...meta, bbVersion: "0.50.1", pluginSdkVersion: "0.6.157" })).toEqual(["bbVersion: 0.51.0 vs 0.50.1", "pluginSdkVersion: 0.6.216 vs 0.6.157"]);
    expect(buildMismatches(meta, { ...meta, sdkVersion: "0.6.215" })).toEqual(["sdkVersion: 0.6.216 vs 0.6.215"]);
  });

  it("does not compare the artifact format, which follows the output: the builder writes 2 when it emits chunks and 1 when it emits none", () => {
    expect(buildMismatches({ ...meta, artifactFormatVersion: 1 }, meta)).toEqual([]);
  });
});

describe("measuring a build", () => {
  it("reads dist/app.js, app.css, every chunk and the build metadata", () => {
    const dist = mkdtempSync(join(tmpdir(), "gnx-paired-"));
    mkdirSync(join(dist, "chunks"));
    writeFileSync(join(dist, "app.js"), "console.log('app');");
    writeFileSync(join(dist, "app.css"), ".a{color:red}");
    writeFileSync(join(dist, "chunks/ci-info-V6PAPRVH.js"), "");
    writeFileSync(join(dist, "chunks/ci-info-V6PAPRVH.js.map"), "{}");
    writeFileSync(
      join(dist, "app.meta.json"),
      JSON.stringify({ sdkVersion: "0.6.216", artifactFormatVersion: 2, builtWith: { bbVersion: "0.51.0", pluginSdkVersion: "0.6.216" }, chunks: ["chunks/ci-info-V6PAPRVH.js"] }),
    );
    const measured = measureDist(dist);
    expect(measured.meta).toEqual({ bbVersion: "0.51.0", pluginSdkVersion: "0.6.216", sdkVersion: "0.6.216", artifactFormatVersion: 2 });
    expect(measured.appJs).toMatchObject({ bytes: 19, gzipBytes: gzipSync("console.log('app');", { level: 9 }).length });
    expect(measured.appJs.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(measured.appCss).toMatchObject({ bytes: 13 });
    expect(measured.chunks).toEqual([{ file: "chunks/ci-info-V6PAPRVH.js", bytes: 0 }]);
  });
});

describe("the JS a build ships", () => {
  it("is app.js and every chunk", () => {
    const meta: BuildMeta = { bbVersion: "0.51.0", pluginSdkVersion: "0.6.216", sdkVersion: "0.6.216", artifactFormatVersion: 2 };
    const measured = { meta, appJs: { bytes: 1_000, gzipBytes: 400, sha256: "a".repeat(64) }, appCss: null, chunks: [{ file: "chunks/a.js", bytes: 30 }, { file: "chunks/b.js", bytes: 7 }] };
    expect(jsBytes(measured)).toBe(1_037);
    expect(jsBytes({ ...measured, chunks: [] })).toBe(1_000);
  });
});

describe("gzip sizes", () => {
  it("are at level 9", () => {
    // Text whose level-6 and level-9 sizes differ, so the level is pinned.
    const text = Array.from({ length: 4_000 }, (_, i) => `const v${i} = ${(i * 7919) % 1009} + "${(i * 31) % 97}";`).join("\n");
    expect(gzipSync(text, { level: 6 }).length).not.toBe(gzipSync(text, { level: 9 }).length);
    const dist = mkdtempSync(join(tmpdir(), "gnx-paired-"));
    writeFileSync(join(dist, "app.js"), text);
    writeFileSync(join(dist, "app.meta.json"), JSON.stringify({ sdkVersion: "0.6.216", artifactFormatVersion: 1, builtWith: { bbVersion: "0.51.0", pluginSdkVersion: "0.6.216" } }));
    expect(measureDist(dist).appJs.gzipBytes).toBe(gzipSync(text, { level: 9 }).length);
    expect(measureDist(dist).appCss).toBeNull();
    expect(measureDist(dist).chunks).toEqual([]);
    writeFileSync(join(dist, "app.css"), text);
    expect(measureDist(dist).appCss).toEqual({ bytes: Buffer.byteLength(text), gzipBytes: gzipSync(text, { level: 9 }).length });
  });
});

describe("pack sizes", () => {
  it("lists each built-in pack with its contracts and descriptor bytes", () => {
    const sizes = packSizes(BUILTIN_PACKS);
    expect(sizes.map((pack) => pack.id)).toEqual(BUILTIN_PACKS.map((pack) => pack.id));
    for (const [i, pack] of BUILTIN_PACKS.entries()) {
      expect(sizes[i]).toEqual({ id: pack.id, version: pack.version, contracts: (pack.components ?? []).length, descriptorBytes: Buffer.byteLength(JSON.stringify(pack)) });
    }
  });
});

describe("the summary", () => {
  it("states the delta, the headroom and the verdict", () => {
    const text = summarize({
      revision: "0123456789abcdef0123456789abcdef01234567",
      budget: budget(240_000, 650_000),
      shell: { meta: { bbVersion: "0.51.0", pluginSdkVersion: "0.6.216", sdkVersion: "0.6.216", artifactFormatVersion: 2 }, appJs: { bytes: 240_000, gzipBytes: 70_000, sha256: "a".repeat(64) }, appCss: { bytes: 80_000, gzipBytes: 12_000 }, chunks: [] },
      genui: { meta: { bbVersion: "0.51.0", pluginSdkVersion: "0.6.216", sdkVersion: "0.6.216", artifactFormatVersion: 2 }, appJs: { bytes: 650_000, gzipBytes: 190_000, sha256: "b".repeat(64) }, appCss: { bytes: 83_000, gzipBytes: 12_500 }, chunks: [{ file: "chunks/ci-info-V6PAPRVH.js", bytes: 0 }] },
      packs: [{ id: "core", version: "1.0.0", contracts: 3, descriptorBytes: 2_000 }],
      separatePacks: [],
    });
    expect(text).toContain("410,000");
    expect(text).toContain("headroom −10,000");
    expect(text).toContain("FAIL");
    expect(text).toContain("0123456789ab");
    expect(text).toContain("Raw app.css delta 3,000 (recorded, not budgeted)");
  });
});
