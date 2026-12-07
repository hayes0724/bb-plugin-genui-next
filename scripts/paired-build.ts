// The paired-build gate for GenUI's bundle cost. Run it with
// `npm run paired-build` on a BB host (Node 22.18 or later, which runs the
// step-1 script's TypeScript directly); rerun it for every pack addition.
//
// Procedure (paired-build.run.ts does steps 1-3, paired-build.gate.test.ts
// steps 4-5):
// 1. Take one committed revision (the checkout must be clean) as two trees,
//    `git archive` of the same commit, with dependencies from one `npm ci`.
// 2. The shell tree omits GenUI through SHELL_EDITS: omitGenui() drops its app
//    feature from features/app.ts, omitGenuiSettings() its preset section from
//    features/settings.ts, and shellGitignore() keeps GenUI's sources out of
//    the Tailwind scan that makes app.css. Everything else is the same.
// 3. Build both with the host's `bb plugin build .`; both builds must report
//    the same BB and SDK (buildMismatches()).
// 4. Measure each dist/ (measureDist()): raw and gzip bytes of app.js and
//    app.css, every chunk, the build metadata. Size each built-in pack's
//    descriptor (packSizes()); packs delivered apart from the bundle are
//    listed separately (none yet).
// 5. The raw JS delta, app.js plus every chunk (jsBytes()), must be at most
//    BUDGET_BYTES (budget()); the gate writes result.json and summary.md and
//    fails over budget.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { PackInput } from "../features/genui/schema";

/** The most GenUI may add to the shell's raw JS: dist/app.js (spec, bundle gate), and every chunk. */
export const BUDGET_BYTES = 400_000;

const GENUI_IMPORT = 'import { genuiView, registerGenuiApp } from "./genui/app";\n';
const GENUI_FEATURE = "registerGenuiApp, ";
const GENUI_VIEW = ", genuiView]";

const count = (text: string, part: string) => text.split(part).length - 1;

/** features/app.ts without GenUI's app feature and its Settings view. Throws if the registry no longer has the shape this expects. */
export function omitGenui(registry: string): string {
  if (count(registry, GENUI_IMPORT) !== 1) throw new Error("features/app.ts: expected GenUI's import exactly once");
  if (count(registry, "registerGenuiApp") !== 2 || count(registry, GENUI_FEATURE) !== 1 || !/appFeatures[^\n]*registerGenuiApp, /.test(registry)) {
    throw new Error("features/app.ts: expected registerGenuiApp exactly once in appFeatures");
  }
  if (count(registry, "genuiView") !== 2 || count(registry, GENUI_VIEW) !== 1 || !/settingsViews[^\n]*, genuiView\]/.test(registry)) {
    throw new Error("features/app.ts: expected genuiView exactly once, last in settingsViews");
  }
  return registry.replace(GENUI_IMPORT, "").replace(GENUI_FEATURE, "").replace(GENUI_VIEW, "]");
}

const SETTINGS_IMPORT = 'import { genuiSection } from "./genui/paths";\n';
const SETTINGS_SECTIONS = "presetSections: readonly PresetSection[] = [genuiSection];";

/**
 * features/settings.ts without GenUI's preset section, so the shell's app.js
 * leaves out GenUI's paths, schema and built-in pack descriptors. Throws if
 * the file no longer has the shape this expects.
 */
export function omitGenuiSettings(settings: string): string {
  if (count(settings, SETTINGS_IMPORT) !== 1) throw new Error("features/settings.ts: expected GenUI's import exactly once");
  if (count(settings, "genuiSection") !== 2 || count(settings, SETTINGS_SECTIONS) !== 1) {
    throw new Error("features/settings.ts: expected genuiSection exactly once, as all of presetSections");
  }
  return settings.replace(SETTINGS_IMPORT, "").replace(SETTINGS_SECTIONS, "presetSections: readonly PresetSection[] = [];");
}

/**
 * The shell tree's .gitignore. BB's builder scans the whole plugin directory
 * for Tailwind classes and skips what .gitignore names, so without this line
 * the shell's app.css would carry GenUI's classes. The JS build ignores it.
 */
export function shellGitignore(committed: string): string {
  return `${committed}${committed === "" || committed.endsWith("\n") ? "" : "\n"}features/genui/\n`;
}

/** How the shell tree differs from the committed one, by file. */
export const SHELL_EDITS: Readonly<Record<string, (committed: string) => string>> = Object.freeze({
  "features/app.ts": omitGenui,
  "features/settings.ts": omitGenuiSettings,
  ".gitignore": shellGitignore,
});

export interface Budget {
  shellBytes: number;
  genuiBytes: number;
  deltaBytes: number;
  /** BUDGET_BYTES minus the delta; negative over budget. */
  headroomBytes: number;
  pass: boolean;
}

export function budget(shellBytes: number, genuiBytes: number, limit = BUDGET_BYTES): Budget {
  for (const bytes of [shellBytes, genuiBytes]) if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error(`not a byte count: ${bytes}`);
  const deltaBytes = genuiBytes - shellBytes;
  return { shellBytes, genuiBytes, deltaBytes, headroomBytes: limit - deltaBytes, pass: deltaBytes <= limit };
}

export interface BuildMeta {
  bbVersion: string;
  pluginSdkVersion: string;
  sdkVersion: string;
  artifactFormatVersion: number;
}

/**
 * Where two builds' toolchains differ, as "field: a vs b". The artifact format
 * is left out: it follows the output (2 with chunks, 1 without), and only the
 * GenUI build has a chunk, lang-core's empty ci-info orphan.
 */
export function buildMismatches(a: BuildMeta, b: BuildMeta): string[] {
  return (["bbVersion", "pluginSdkVersion", "sdkVersion"] as const).filter((key) => a[key] !== b[key]).map((key) => `${key}: ${a[key]} vs ${b[key]}`);
}

export interface Measured {
  meta: BuildMeta;
  appJs: { bytes: number; gzipBytes: number; sha256: string };
  appCss: { bytes: number; gzipBytes: number } | null;
  chunks: Array<{ file: string; bytes: number }>;
}

/** One build's dist/ directory, measured. */
export function measureDist(dist: string): Measured {
  const manifest = JSON.parse(readFileSync(join(dist, "app.meta.json"), "utf8")) as {
    sdkVersion: string;
    artifactFormatVersion: number;
    builtWith: { bbVersion: string; pluginSdkVersion: string };
  };
  const js = readFileSync(join(dist, "app.js"));
  const cssPath = join(dist, "app.css");
  const css = existsSync(cssPath) ? readFileSync(cssPath) : null;
  const chunkDir = join(dist, "chunks");
  const chunks = existsSync(chunkDir)
    ? readdirSync(chunkDir)
        .filter((file) => !file.endsWith(".map"))
        .sort()
        .map((file) => ({ file: `chunks/${file}`, bytes: statSync(join(chunkDir, file)).size }))
    : [];
  return {
    meta: {
      bbVersion: manifest.builtWith.bbVersion,
      pluginSdkVersion: manifest.builtWith.pluginSdkVersion,
      sdkVersion: manifest.sdkVersion,
      artifactFormatVersion: manifest.artifactFormatVersion,
    },
    appJs: { bytes: js.length, gzipBytes: gzipSync(js, { level: 9 }).length, sha256: createHash("sha256").update(js).digest("hex") },
    appCss: css === null ? null : { bytes: css.length, gzipBytes: gzipSync(css, { level: 9 }).length },
    chunks,
  };
}

/** The JS a build ships: app.js and every chunk, in raw bytes. */
export function jsBytes(measured: Measured): number {
  return measured.chunks.reduce((sum, chunk) => sum + chunk.bytes, measured.appJs.bytes);
}

export interface PackSize {
  id: string;
  version: string;
  contracts: number;
  /** The pack's descriptor as JSON, in bytes. Built-in packs ship inside app.js. */
  descriptorBytes: number;
}

export function packSizes(packs: readonly PackInput[]): PackSize[] {
  return packs.map((pack) => ({ id: pack.id, version: pack.version, contracts: (pack.components ?? []).length, descriptorBytes: Buffer.byteLength(JSON.stringify(pack)) }));
}

export interface PairedResult {
  revision: string;
  budget: Budget;
  shell: Measured;
  genui: Measured;
  /** Built-in packs, compiled into app.js. */
  packs: PackSize[];
  /** Packs delivered apart from the bundle (imported JSON); none yet. */
  separatePacks: PackSize[];
}

const n = (bytes: number) => (bytes < 0 ? `−${Math.abs(bytes).toLocaleString("en-US")}` : bytes.toLocaleString("en-US"));

/** A short markdown summary of a paired build. */
export function summarize(result: PairedResult): string {
  const { budget: b, shell, genui } = result;
  const row = (name: string, m: Measured) =>
    `| ${name} | ${n(m.appJs.bytes)} | ${n(m.appJs.gzipBytes)} | ${m.appCss === null ? "none" : n(m.appCss.bytes)} | ${m.chunks.map((c) => `${c.file} ${n(c.bytes)}`).join(", ") || "none"} |`;
  return [
    `# Paired build at ${result.revision.slice(0, 12)}`,
    "",
    `BB ${genui.meta.bbVersion}, SDK ${genui.meta.pluginSdkVersion}, both builds. Artifact format: shell ${shell.meta.artifactFormatVersion}, shell + GenUI ${genui.meta.artifactFormatVersion}.`,
    "",
    "| Build | app.js raw | app.js gzip | app.css raw | chunks |",
    "|---|---|---|---|---|",
    row("shell", shell),
    row("shell + GenUI", genui),
    "",
    `Raw JS delta (app.js and chunks) ${n(b.deltaBytes)} of ${n(BUDGET_BYTES)}: headroom ${n(b.headroomBytes)}. ${b.pass ? "PASS" : "FAIL"}.`,
    `Raw app.css delta ${shell.appCss === null || genui.appCss === null ? "unknown" : n(genui.appCss.bytes - shell.appCss.bytes)} (recorded, not budgeted).`,
    "",
    "Built-in packs (in app.js): " + (result.packs.map((p) => `${p.id} ${p.version}, ${p.contracts} contracts, ${n(p.descriptorBytes)} descriptor bytes`).join("; ") || "none") + ".",
    `Separately delivered packs: ${result.separatePacks.map((p) => `${p.id} ${n(p.descriptorBytes)} bytes`).join("; ") || "none"}.`,
    "",
  ].join("\n");
}
