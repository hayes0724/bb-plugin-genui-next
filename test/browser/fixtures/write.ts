// Writes BB DOM fixtures from a capture's raw files: `npm run bb-dom-fixtures -- <raw dir> [<fixtures dir>]`,
// into fixtures/bb-0.51.0 unless another version's directory (holding its index.json) is named.
//
// The raw directory is what the runner's DOM capture writes (never committed): context.json, the
// machine's paths and names and when the capture ran, and one <region>.json per region captured, as
// test/browser/dom-capture.js returns it. Each region is normalised (normalise.ts) and written as
// <region>.html.snap (files.ts) beside index.json, its index entry updated; a region whose root
// wasn't found becomes a gap naming its route. An index entry's `context` (a region no registry entry
// needs to read, I3) is kept; one marked `pending` (its capture known wrong until a recapture) stays a
// gap with that reason and no file, whatever was captured. All of it is normalised first, so a
// refusal writes nothing.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { FIXTURES, fixtureFile } from "./files.ts";
import { createNormaliser, type CaptureContext } from "./normalise.ts";

export { FIXTURES };

interface Raw {
  region: string;
  root: { css: string } | { around: string[] };
  state: string;
  found: boolean;
  html: string | null;
  htmlAttributes: Record<string, string>;
  /** <html>'s inherited computed styles (the registry's COMPUTED). */
  htmlComputed?: Record<string, string>;
  url: string;
  viewport: { width: number; height: number } | null;
}

type Entry = Record<string, unknown> & { status: "capture" | "gap"; what?: string; context?: string; pending?: string };

export function writeFixtures({ raw, fixtures = FIXTURES }: { raw: string; fixtures?: string }): { captured: string[]; gaps: string[] } {
  const ctx = JSON.parse(readFileSync(join(raw, "context.json"), "utf8")) as CaptureContext;
  const indexPath = join(fixtures, "index.json");
  const index = JSON.parse(readFileSync(indexPath, "utf8")) as { regions: Record<string, Entry> };
  const raws = new Map<string, Raw>();
  for (const name of readdirSync(raw).filter((file) => file.endsWith(".json") && file !== "context.json").sort()) {
    const entry = JSON.parse(readFileSync(join(raw, name), "utf8")) as Raw;
    if (index.regions[entry.region] === undefined) throw new Error(`writeFixtures: ${entry.region} is not in the fixture index`);
    raws.set(entry.region, entry);
  }

  // Everything normalised first, in the index's order, so ids number the same way every time.
  const normaliser = createNormaliser(ctx);
  const files = new Map<string, string | null>();
  const captured: string[] = [];
  const gaps: string[] = [];
  for (const [name, before] of Object.entries(index.regions)) {
    const capture = raws.get(name);
    if (capture === undefined) continue;
    const root = "css" in capture.root ? capture.root.css : `around ${capture.root.around.join(", ")}`;
    const route = normaliser.value(`${name} (its route)`, new URL(capture.url).pathname, "href");
    const what = before.what === undefined ? {} : { what: before.what };
    if (before.pending !== undefined) {
      files.set(name, null);
      index.regions[name] = { status: "gap", ...what, pending: before.pending, reason: `pending a recapture: ${before.pending}` };
      gaps.push(name);
    } else if (capture.found && capture.html !== null) {
      files.set(name, normaliser.region(name, capture.html));
      const html = Object.fromEntries(Object.entries(capture.htmlAttributes).map(([key, value]) => [key, normaliser.value(`${name} (<html ${key}>)`, value, key)]));
      const computed = capture.htmlComputed === undefined ? {} : { htmlComputed: Object.fromEntries(Object.entries(capture.htmlComputed).map(([key, value]) => [key, normaliser.value(`${name} (<html> ${key})`, value, "data-computed")])) };
      const context = before.context === undefined ? {} : { context: before.context };
      index.regions[name] = { status: "capture", ...what, ...context, root, route, state: capture.state, html, ...computed, viewport: capture.viewport };
      captured.push(name);
    } else {
      files.set(name, null);
      index.regions[name] = { status: "gap", ...what, reason: `its root (${root}) was not found at ${route}` };
      gaps.push(name);
    }
  }

  for (const [name, html] of files) {
    const file = join(fixtures, fixtureFile(name));
    if (html !== null) writeFileSync(file, html);
    else if (existsSync(file)) rmSync(file);
  }
  writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);
  return { captured, gaps };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const raw = process.argv[2];
  if (raw === undefined) {
    console.error("usage: npm run bb-dom-fixtures -- <the capture's raw directory> [<the fixtures directory, default bb-0.51.0>]");
    process.exit(2);
  }
  const { captured, gaps } = writeFixtures({ raw, fixtures: process.argv[3] ?? FIXTURES });
  console.log(`captured: ${captured.join(", ") || "none"}`);
  console.log(`gaps: ${gaps.join(", ") || "none"}`);
}
