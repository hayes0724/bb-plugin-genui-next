// What the built plugin may contain. Reads dist/ as `npm run build` (bb's own
// `bb plugin build .`) left it, so run it through `npm run build:scan`, which
// builds first; `npm test` skips it.
//
// - dist/chunks holds exactly the allowlisted chunks: the baseline build of
//   main before the OpenUI packages emitted none; lang-core's ci-info is
//   split out (`ci-info-*`), referenced by no script and not an entry chunk
//   in the build manifest, so it is never loaded; and esbuild's
//   shared runtime helper (`chunk-*`) is imported by app.js and that chunk.
// - No emitted JS contains `import(`.
// - No browser file contains the telemetry or network markers below. The
//   server bundle is held to the OpenUI-specific ones: undici's fetch, a
//   server dependency since before the OpenUI packages, carries `keepalive`.
// - The sizes go to the test output for the bundle budget.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const CHUNKS = [/^chunk-[A-Z0-9]{8}\.js$/, /^ci-info-[A-Z0-9]{8}\.js$/];
const BROWSER_MARKERS = ["phc_", "posthog", "cloudfront.net", "jsdelivr", "keepalive", "sendBeacon", "getBuiltinModule"];
const SERVER_MARKERS = ["phc_", "posthog", "cloudfront.net", "jsdelivr", "sendBeacon", "getBuiltinModule", "@openuidev"];

const files = (dir = DIST): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)).map((f) => `${entry.name}/${f}`) : [entry.name],
  );
const read = (file: string) => readFileSync(join(DIST, file), "utf8");
const isServer = (file: string) => file.startsWith("server.");

describe.skipIf(process.env.GNX_BUILD_SCAN !== "1")("the built plugin", () => {
  it("exists", () => {
    expect(existsSync(join(DIST, "app.js"))).toBe(true);
  });

  it("emits only the allowlisted chunks, and nothing references the ci-info chunk", () => {
    const chunks = files().filter((f) => f.startsWith("chunks/")).map((f) => f.slice("chunks/".length));
    for (const chunk of chunks) expect(CHUNKS.some((pattern) => pattern.test(chunk)), chunk).toBe(true);
    const ciInfo = chunks.filter((c) => c.startsWith("ci-info-"));
    expect(ciInfo.length).toBeLessThanOrEqual(1);
    // The build manifest lists every chunk; only entry chunks are loaded with the app.
    const manifest = JSON.parse(read("app.meta.json")) as { entryChunks: string[] };
    for (const chunk of ciInfo) {
      const referencing = files().filter((f) => f.endsWith(".js") && f !== `chunks/${chunk}` && read(f).includes(chunk));
      expect(referencing).toEqual([]);
      expect(manifest.entryChunks).not.toContain(`chunks/${chunk}`);
    }
  });

  it("has no dynamic import in any emitted script", () => {
    expect(files().filter((f) => f.endsWith(".js") && read(f).includes("import("))).toEqual([]);
  });

  it("carries no telemetry or network markers", () => {
    const found = files().flatMap((f) =>
      (isServer(f) ? SERVER_MARKERS : BROWSER_MARKERS).filter((marker) => read(f).includes(marker)).map((marker) => `${f}: ${marker}`),
    );
    expect(found).toEqual([]);
  });

  it("records the sizes", () => {
    const sizes = Object.fromEntries(files().filter((f) => !f.endsWith(".map")).map((f) => [f, statSync(join(DIST, f)).size]));
    console.info(`built sizes: ${JSON.stringify(sizes)}`);
    expect(sizes["app.js"]).toBeGreaterThan(0);
  });
});
