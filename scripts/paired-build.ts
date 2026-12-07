// The paired-build gate for GenUI's bundle cost. Run it with
// `npm run paired-build` on a BB host; rerun it for every pack addition.
//
// Procedure (paired-build.run.test.ts does each step):
// 1. Take one committed revision (the checkout must be clean) as two trees,
//    `git archive` of the same commit, with dependencies from one `npm ci`.
// 2. The shell tree omits GenUI: omitGenui() drops its app feature from
//    features/app.ts, and shellGitignore() keeps GenUI's sources out of the
//    Tailwind scan that makes app.css. Everything else is the same.
// 3. Build both with the host's `bb plugin build .`; both builds must report
//    the same BB and SDK (buildMismatches()).
// 4. Measure each dist/ (measureDist()): raw and gzip bytes of app.js and
//    app.css, every chunk, the build metadata. Size each built-in pack's
//    descriptor (packSizes()); packs delivered apart from the bundle are
//    listed separately (none yet).
// 5. The raw dist/app.js delta must be at most BUDGET_BYTES (budget()); the
//    run writes result.json and summary.md and fails over budget.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { PackInput } from "../features/genui/schema";

/** The most GenUI may add to the shell's raw dist/app.js (spec, bundle gate). */
export const BUDGET_BYTES = 400_000;

const GENUI_IMPORT = 'import { registerGenuiApp } from "./genui/app";\n';
const GENUI_FEATURE = "registerGenuiApp, ";

const count = (text: string, part: string) => text.split(part).length - 1;

/** features/app.ts without GenUI's app feature. Throws if the registry no longer has the shape this expects. */
export function omitGenui(registry: string): string {
  if (count(registry, GENUI_IMPORT) !== 1) throw new Error("features/app.ts: expected GenUI's import exactly once");
  if (count(registry, "registerGenuiApp") !== 2 || count(registry, GENUI_FEATURE) !== 1 || !/appFeatures[^\n]*registerGenuiApp, /.test(registry)) {
    throw new Error("features/app.ts: expected registerGenuiApp exactly once in appFeatures");
  }
  return registry.replace(GENUI_IMPORT, "").replace(GENUI_FEATURE, "");
}

/**
 * The shell tree's .gitignore. BB's builder scans the whole plugin directory
 * for Tailwind classes and skips what .gitignore names, so without this line
 * the shell's app.css would carry GenUI's classes. The JS build ignores it.
 */
export function shellGitignore(committed: string): string {
  return `${committed}${committed === "" || committed.endsWith("\n") ? "" : "\n"}features/genui/\n`;
}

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
    `Raw app.js delta ${n(b.deltaBytes)} of ${n(BUDGET_BYTES)}: headroom ${n(b.headroomBytes)}. ${b.pass ? "PASS" : "FAIL"}.`,
    `Raw app.css delta ${shell.appCss === null || genui.appCss === null ? "unknown" : n(genui.appCss.bytes - shell.appCss.bytes)} (recorded, not budgeted).`,
    "",
    "Built-in packs (in app.js): " + (result.packs.map((p) => `${p.id} ${p.version}, ${p.contracts} contracts, ${n(p.descriptorBytes)} descriptor bytes`).join("; ") || "none") + ".",
    `Separately delivered packs: ${result.separatePacks.map((p) => `${p.id} ${n(p.descriptorBytes)} bytes`).join("; ") || "none"}.`,
    "",
  ].join("\n");
}
