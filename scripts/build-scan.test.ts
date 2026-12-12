// What the built plugin may contain. Reads dist/ as `npm run build` (bb's own
// `bb plugin build .`) left it, so run it through `npm run build:scan`, which
// builds first and sets GNX_BUILD_SCAN=1. `npm test` skips it; CI runs it
// (ci.yml, "Build scan"), and on a BB host it goes through the load gate.
//
// - dist/chunks holds one file, lang-core's ci-info chunk, and it is empty. BB names it: 0.51's
//   builder ci-info-<id>.js, 0.52's chunk-<id>.js, so the rule pins what it holds, not its name.
//   lang-core imports ci-info dynamically on its telemetry path; esbuild
//   gives every dynamic-import target its own chunk before it tree-shakes
//   the code that imports it, and bb's builder takes no esbuild options. The
//   root package.json maps ci-info to false (its `browser` field), so the
//   chunk that remains is empty. BB fetches every chunk app.meta.json lists,
//   so this one costs an empty request per load; nothing else is fetched.
// - No emitted JS contains `import(`.
// - No browser file contains the telemetry or network markers below. The
//   server bundle is held to the OpenUI-specific ones: undici's fetch, a
//   server dependency since before the OpenUI packages, carries `keepalive`.
//   `@openuidev` is looked for in executable files (.js) only: the server
//   bundles lang-core for the agent checker, so its source map names
//   lang-core's source paths, which are not shipped code. Every other marker
//   is looked for in maps too. The rule itself runs in `npm test` on fixtures.
// - The server bundle carries no React and no react-lang: the agent checker
//   builds its schema with lang-core alone. The markers are React as the BB
//   builder links it into a browser bundle, React's own element symbol (were
//   it bundled), and react-lang's own strings. The control: the app bundle
//   has the linked React and react-lang, and React's source has the symbol.
// - The sizes go to the test output for the bundle budget.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
/** ci-info's code: a vendor from its CI list, and its export. */
const CI_INFO = ["Agola", "isCI"];
/** lang-core's telemetry (its PostHog host, key, capture path and switches) and ci-info's CI list. */
const TELEMETRY = ["phc_", "posthog", "cloudfront.net", "/capture/", "OPENUI_POSTHOG", "OPENUI_TELEMETRY", "OPENUI_RUNTIME_TELEMETRY", "DO_NOT_TRACK", ...CI_INFO];
const BROWSER_MARKERS = [...TELEMETRY, "jsdelivr", "keepalive", "sendBeacon", "getBuiltinModule"];
const SERVER_MARKERS = ["phc_", "posthog", "cloudfront.net", "jsdelivr", "sendBeacon", "getBuiltinModule", "@openuidev"];
/** Markers that name a package rather than its code: looked for in executable files only. */
const EXECUTABLE_ONLY = new Set(["@openuidev"]);

/** Each `file: marker` found, by the rules above. */
export function markersFound(files: ReadonlyArray<{ name: string; text: string }>): string[] {
  return files.flatMap(({ name, text }) =>
    (name.startsWith("server.") ? SERVER_MARKERS : BROWSER_MARKERS)
      .filter((marker) => (name.endsWith(".js") || !EXECUTABLE_ONLY.has(marker)) && text.includes(marker))
      .map((marker) => `${name}: ${marker}`),
  );
}

describe("the marker rule", () => {
  it("ignores lang-core's package name in the server's source map, and finds it in the server bundle", () => {
    expect(markersFound([{ name: "server.js.map", text: '"sources":["../node_modules/@openuidev/lang-core/dist/index.js"]' }])).toEqual([]);
    expect(markersFound([{ name: "server.js", text: 'var x = "@openuidev/lang-core";' }])).toEqual(["server.js: @openuidev"]);
  });

  it("finds every other marker in maps too", () => {
    expect(markersFound([{ name: "server.js.map", text: "posthog" }])).toEqual(["server.js.map: posthog"]);
    expect(markersFound([{ name: "app.js.map", text: "keepalive" }])).toEqual(["app.js.map: keepalive"]);
  });
});
type File = { name: string; text: string };

/**
 * What is wrong with the build's leftover chunk (the header's first rule): there must be exactly one,
 * empty (whitespace aside), so with none of ci-info's code; app.meta.json must list only it and load
 * none with the app; and no script may name it. Its name is BB's and is not checked.
 */
export function leftoverChunkFindings({ chunks, manifest, scripts }: { chunks: File[]; manifest: { chunks: string[]; entryChunks: string[] }; scripts: File[] }): string[] {
  if (chunks.length !== 1) return [`expected one leftover chunk, found ${chunks.length}${chunks.length === 0 ? "" : `: ${chunks.map((chunk) => chunk.name).join(", ")}`}`];
  const [{ name, text }] = chunks as [File];
  const path = `chunks/${name}`;
  const findings: string[] = [];
  if (text.trim() !== "") findings.push(`${path} is not empty (${text.length} bytes)`);
  const ciInfo = CI_INFO.filter((marker) => text.includes(marker));
  if (ciInfo.length > 0) findings.push(`${path} carries ci-info's code: ${ciInfo.join(", ")}`);
  if (JSON.stringify(manifest.chunks) !== JSON.stringify([path])) findings.push(`app.meta.json lists ${JSON.stringify(manifest.chunks)}, not ${JSON.stringify([path])}`);
  if (manifest.entryChunks.length > 0) findings.push(`app.meta.json loads ${JSON.stringify(manifest.entryChunks)} with the app`);
  for (const script of scripts) if (script.text.includes(name)) findings.push(`${script.name} names ${path}`);
  return findings;
}

describe("the leftover chunk rule", () => {
  const dist = (chunks: Array<[string, string]>, manifest = { chunks: chunks.map(([name]) => `chunks/${name}`), entryChunks: [] as string[] }, scripts: Array<[string, string]> = [["app.js", "export {};"]]) => ({
    chunks: chunks.map(([name, text]) => ({ name, text })),
    manifest,
    scripts: scripts.map(([name, text]) => ({ name, text })),
  });

  it("passes the one empty chunk whatever BB names it: BB 0.51's ci-info-<id>.js and 0.52's chunk-<id>.js", () => {
    expect(leftoverChunkFindings(dist([["ci-info-AB12CD34.js", ""]]))).toEqual([]);
    expect(leftoverChunkFindings(dist([["chunk-PVI4MR4D.js", "\n"]]))).toEqual([]);
    expect(leftoverChunkFindings(dist([["chunk-PVI4MR4D.js", "  \n"]]))).toEqual([]);
  });

  it("fails a chunk with code in it, naming ci-info's when it is there", () => {
    expect(leftoverChunkFindings(dist([["chunk-PVI4MR4D.js", "var a = 1;"]]))).toEqual(["chunks/chunk-PVI4MR4D.js is not empty (10 bytes)"]);
    expect(leftoverChunkFindings(dist([["chunk-PVI4MR4D.js", "export const isCI = false; // Agola"]]))).toEqual([
      "chunks/chunk-PVI4MR4D.js is not empty (35 bytes)",
      "chunks/chunk-PVI4MR4D.js carries ci-info's code: Agola, isCI",
    ]);
  });

  it("fails no chunk, or more than one", () => {
    expect(leftoverChunkFindings(dist([]))).toEqual(["expected one leftover chunk, found 0"]);
    expect(leftoverChunkFindings(dist([["chunk-A1B2C3D4.js", ""], ["chunk-E5F6G7H8.js", ""]]))).toEqual(["expected one leftover chunk, found 2: chunk-A1B2C3D4.js, chunk-E5F6G7H8.js"]);
  });

  it("fails a manifest that lists another chunk or loads one with the app, and a script that names the chunk", () => {
    expect(leftoverChunkFindings(dist([["chunk-PVI4MR4D.js", ""]], { chunks: ["chunks/chunk-OTHER000.js"], entryChunks: [] }))).toEqual([
      'app.meta.json lists ["chunks/chunk-OTHER000.js"], not ["chunks/chunk-PVI4MR4D.js"]',
    ]);
    expect(leftoverChunkFindings(dist([["chunk-PVI4MR4D.js", ""]], { chunks: ["chunks/chunk-PVI4MR4D.js", "chunks/chunk-OTHER000.js"], entryChunks: [] }))).toEqual([
      'app.meta.json lists ["chunks/chunk-PVI4MR4D.js","chunks/chunk-OTHER000.js"], not ["chunks/chunk-PVI4MR4D.js"]',
    ]);
    expect(leftoverChunkFindings(dist([["chunk-PVI4MR4D.js", ""]], { chunks: ["chunks/chunk-PVI4MR4D.js"], entryChunks: ["chunks/chunk-PVI4MR4D.js"] }))).toEqual([
      'app.meta.json loads ["chunks/chunk-PVI4MR4D.js"] with the app',
    ]);
    expect(leftoverChunkFindings(dist([["chunk-PVI4MR4D.js", ""]], undefined, [["app.js", 'import("./chunks/chunk-PVI4MR4D.js")']]))).toEqual(["app.js names chunks/chunk-PVI4MR4D.js"]);
    // By its name alone, as a loader that joins the directory on would.
    expect(leftoverChunkFindings(dist([["chunk-PVI4MR4D.js", ""]], undefined, [["app.js", 'load("chunk-PVI4MR4D.js")']]))).toEqual(["app.js names chunks/chunk-PVI4MR4D.js"]);
  });
});

const LINKED_REACT = ['Cannot load "react"', 'Cannot load "react/jsx-runtime"'];
const REACT_SOURCE = "react.transitional.element";
/** react-lang's stream status, source attribute and artifact label. */
const REACT_LANG = ["OpenUI Lang settled", "data-openui-source", "Untitled artifact"];

const files = (dir = DIST): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)).map((f) => `${entry.name}/${f}`) : [entry.name],
  );
const read = (file: string) => readFileSync(join(DIST, file), "utf8");

describe.skipIf(process.env.GNX_BUILD_SCAN !== "1")("the built plugin (run with npm run build:scan)", () => {
  it("exists", () => {
    expect(existsSync(join(DIST, "app.js"))).toBe(true);
  });

  it("emits one chunk, lang-core's ci-info orphan, whatever BB names it, and it is empty; the manifest lists only it and loads no chunk with the app", () => {
    const chunks = files().filter((f) => f.startsWith("chunks/")).map((f) => ({ name: f.slice("chunks/".length), text: read(f) }));
    const manifest = JSON.parse(read("app.meta.json")) as { chunks: string[]; entryChunks: string[] };
    const scripts = files().filter((f) => f.endsWith(".js") && !f.startsWith("chunks/")).map((name) => ({ name, text: read(name) }));
    expect(leftoverChunkFindings({ chunks, manifest, scripts })).toEqual([]);
  });

  it("has no dynamic import in any emitted script", () => {
    expect(files().filter((f) => f.endsWith(".js") && read(f).includes("import("))).toEqual([]);
  });

  it("carries no telemetry or network markers", () => {
    expect(markersFound(files().map((name) => ({ name, text: read(name) })))).toEqual([]);
  });

  it("keeps React and react-lang out of the server bundle, which the app bundle and React's source show the markers would find", () => {
    const app = read("app.js");
    expect([...LINKED_REACT, ...REACT_LANG].filter((marker) => !app.includes(marker))).toEqual([]);
    const react = readFileSync(fileURLToPath(new URL("../node_modules/react/cjs/react.production.js", import.meta.url)), "utf8");
    expect(react).toContain(REACT_SOURCE);
    const server = read("server.js");
    expect([...LINKED_REACT, REACT_SOURCE, ...REACT_LANG].filter((marker) => server.includes(marker))).toEqual([]);
  });

  it("records the sizes", () => {
    const sizes = Object.fromEntries(files().filter((f) => !f.endsWith(".map")).map((f) => [f, statSync(join(DIST, f)).size]));
    console.info(`built sizes: ${JSON.stringify(sizes)}`);
    expect(sizes["app.js"]).toBeGreaterThan(0);
  });
});
