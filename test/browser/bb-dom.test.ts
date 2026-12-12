// @vitest-environment jsdom
// The browser probes against BB's real DOM, 0.51's and 0.52's.
//
// - I rows: the fixture index, its files and the registry (bb-dom.js) agree.
// - S rows: every registry entry matches each captured region it names, the declared number of times.
// - R rows, scanners over code only (bb-dom-scan.ts):
//   R0 every probe compiles with the registry first, as the runner loads it;
//   R1 no probe names BB's DOM outside the registry;
//   R2 no test or probe builds BB markup by hand (PENDING lists today's, and only shrinks);
//   R3 no evaluate callback names BB, which does not exist in the page.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { callbackLeaks, type Entry, handMarkup, HOOKS, hookFindings, regionMismatch, styleReads, unreadRegions } from "./bb-dom-scan";
import { fixtureFile } from "./fixtures/files";
import { loadProbe } from "./probe-harness";

const HERE = __dirname;
const ROOT = join(HERE, "../..");
const FIXTURES = join(HERE, "fixtures/bb-0.51.0");
/** BB 0.52's capture: the same regions, each captured or a gap with its reason (its terminal did not open). */
const FIXTURES_052 = join(HERE, "fixtures/bb-0.52.0");
const read = (path: string) => readFileSync(path, "utf8");
const PROBES = readdirSync(HERE).filter((f) => f.endsWith(".js") && f !== "bb-dom.js").sort();
const TESTS = readdirSync(HERE).filter((f) => /\.test\.tsx?$/.test(f) && f !== "bb-dom.test.ts").sort();

const BB = new Function(`${read(join(HERE, "bb-dom.js"))}\nreturn BB;`)() as Record<string, Entry>;
const COMPUTED = new Function(`${read(join(HERE, "bb-dom.js"))}\nreturn COMPUTED;`)() as Record<string, { inherited?: true; initial?: string; only?: string }>;
type Region = { status: "capture" | "gap"; reason?: string; what: string; root?: string; context?: string; pending?: string };
type Index = { bb: string; regions: Record<string, Region> };
const INDEX = JSON.parse(read(join(FIXTURES, "index.json"))) as Index;
const INDEX_052 = JSON.parse(read(join(FIXTURES_052, "index.json"))) as Index;
/** Each captured version: its directory and its index. */
const VERSIONS = [
  { bb: "0.51.0", fixtures: FIXTURES, index: INDEX },
  { bb: "0.52.0", fixtures: FIXTURES_052, index: INDEX_052 },
] as const;

/** genui-next's own labels, exactly as probes select them, each with the source that renders it. */
const OWN_LABELS: ReadonlyArray<{ values: string[]; file: string; fragment: string }> = [
  { values: ["Add from"], file: "features/genui/components-section.tsx", fragment: 'label="Add from"' },
  { values: ["CoreTableV1 implementation"], file: "features/genui/components-section.tsx", fragment: "aria-label={`${row.alias} implementation`}" },
  { values: ["Density"], file: "features/genui/manager-model.ts", fragment: 'density: "Density"' },
  { values: ["Add a library"], file: "features/genui/components-section.tsx", fragment: '<Panel title="Add a library"' },
  { values: ["Reset Code font"], file: "features/fonts/editor.tsx", fragment: "aria-label={`Reset ${leaf.label}`}" },
  { values: ["Edit Glass in Background"], file: "features/theme-view/view.tsx", fragment: "aria-label={`Edit ${row.label} in ${editor.label}`}" },
  { values: ["Glass:", "Glass: reset to the default, 0%"], file: "features/theme-view/rows.ts", fragment: "`${info.label}: reset to the default, ${text}`" },
  { values: ["Settings section"], file: "features/shell/shell.tsx", fragment: 'aria-label="Settings section"' },
  { values: ["Use ${}"], file: "features/background/editor.tsx", fragment: "aria-label={`Use ${entry.name}`}" },
  { values: ["Add a font"], file: "features/fonts/editor.tsx", fragment: '<form aria-label="Add a font"' },
  { values: ["Remove "], file: "features/fonts/editor.tsx", fragment: "aria-label={`Remove ${faceLabel(face)}`}" },
];
const ownLabels = OWN_LABELS.flatMap((own) => own.values);
const texts = Object.values(BB).flatMap((entry) => (entry.text === undefined ? [] : [entry.text]));

/** Files that build BB markup by hand today (R2). Step 4 of the design moves each to fixture pages. */
const PENDING: Readonly<Record<string, string>> = {
  "chat.js": "approvalSample inserts its own copy of BB's approval card (moves to banner.approval once test files are out of the build's Tailwind scan: its classes make CSS in dist today)",
};

describe("the fixture index and the registry", () => {
  it.each(VERSIONS)("I1: BB $bb's index names each region once, with a status, and a file for each captured one and none else", ({ bb, fixtures, index }) => {
    expect(index.bb).toBe(bb);
    const files = existsSync(fixtures) ? readdirSync(fixtures).filter((f) => f !== "index.json") : [];
    const captured = Object.entries(index.regions).filter(([, r]) => r.status === "capture").map(([name]) => fixtureFile(name));
    expect(files.sort()).toEqual(captured.sort());
    for (const [name, region] of Object.entries(index.regions)) {
      expect(["capture", "gap"], name).toContain(region.status);
      if (region.status === "gap") expect(region.reason, name).toMatch(/\S/);
      else expect(region.root, name).toMatch(/\S/);
    }
  });

  it("I5: BB 0.52's index names the regions 0.51's does, each with what it shows, so one registry reads both", () => {
    expect(Object.keys(INDEX_052.regions)).toEqual(Object.keys(INDEX.regions));
    for (const [name, region] of Object.entries(INDEX.regions)) {
      expect(INDEX_052.regions[name]!.what, name).toMatch(/\S/);
      expect(INDEX_052.regions[name]!.context, name).toBe(region.context);
    }
  });

  it("I2: every registry entry names only regions the index has, with a count", () => {
    for (const [name, entry] of Object.entries(BB)) {
      for (const [region, count] of Object.entries(entry.in)) {
        expect(Object.keys(INDEX.regions), `${name} → ${region}`).toContain(region);
        expect(count === "some" || (Number.isInteger(count) && count >= 0), `${name} → ${region}`).toBe(true);
      }
      if (typeof entry.css === "function") expect(entry.sample, name).toMatch(/\S/);
    }
  });

  it("I3: every captured region is read by some entry, except one the index marks context", () => {
    expect(unreadRegions(INDEX.regions, BB)).toEqual([]);
  });

  it("I4: every entry must match somewhere, since jsdom reads a selector it half-parses as no match", () => {
    // jsdom takes an unterminated "a[x" or an unknown pseudo-class as a selector matching nothing, so a
    // count of 0 alone can't tell a typo from an absence: each entry needs a region where it must match.
    const zeroOnly = Object.entries(BB).filter(([, entry]) => !Object.values(entry.in).some((count) => count === "some" || count > 0)).map(([name]) => name);
    expect(zeroOnly).toEqual([]);
  });
});

describe.each(VERSIONS)("S: each registry entry against BB $bb's captured DOM", ({ fixtures, index }) => {
  const cases = Object.entries(BB).flatMap(([name, entry]) => Object.entries(entry.in).map(([region, count]) => ({ name, entry, region, count })));
  const captured = cases.filter(({ region }) => index.regions[region]?.status === "capture");
  const unpinned = cases.filter(({ region }) => index.regions[region]?.status !== "capture").map(({ name, region }) => `${name} in ${region}`);
  it("lists the entries whose regions are not captured yet (unpinned)", () => {
    expect(Array.isArray(unpinned)).toBe(true);
  });
  it.skipIf(captured.length === 0).each(captured.map((c) => [`${c.name} in ${c.region}`, c] as const))("%s", (_label, { entry, region, count }) => {
    expect(regionMismatch(read(join(fixtures, fixtureFile(region))), entry, count)).toBeNull();
  });
});

describe("S: the registry's helpers", () => {
  it("matches a count, some, none, a function entry at its sample and label text, and reports a selector jsdom refuses", () => {
    const html = '<div id="p"><a data-row="1"></a><a data-row="2"></a><span class="shine">Running</span><button aria-label="Palette"></button></div>';
    expect(regionMismatch(html, { css: "a[data-row]", in: {} }, 2)).toBeNull();
    expect(regionMismatch(html, { css: "a[data-row]", in: {} }, "some")).toBeNull();
    expect(regionMismatch(html, { css: ".shine", in: {} }, 2)).toBe('1 matches of ".shine", expected 2; first <span class="shine">');
    expect(regionMismatch(html, { css: ".missing", in: {} }, "some")).toBe('0 matches of ".missing", expected some');
    expect(regionMismatch(html, { css: ".missing", in: {} }, 0)).toBeNull();
    expect(regionMismatch(html, { css: (id) => `a[data-row="${id}"]`, sample: "2", in: {} }, 1)).toBeNull();
    expect(regionMismatch(html, { css: "button", text: "Palette", in: {} }, 1)).toBeNull();
    expect(regionMismatch(html, { css: "button", text: "Theme", in: {} }, 1)).toBe('0 matches of "button", expected 1');
    // jsdom refuses a[[x]]; it accepts an unterminated "a[x" and unknown pseudo-classes, as no match.
    expect(regionMismatch(html, { css: "a[[x]]", in: {} }, 1)).toMatch(/^jsdom cannot parse "a\[\[x\]\]"/);
  });
});

describe("R: the probes name BB's DOM only through the registry", () => {
  it.each(PROBES)("R0: %s compiles with the registry first", (probe) => {
    const source = read(join(HERE, probe));
    // A drive probe ends with its JSON.stringify(...) result; a manual script (chat.js) only has to parse.
    if (source.includes("\nJSON.stringify(")) expect(() => loadProbe(probe.replace(/\.js$/, ""), { replace: [] })).not.toThrow();
    else expect(() => new Function(`return (async () => {${read(join(HERE, "bb-dom.js"))}\n${source}\n})`)).not.toThrow();
  });

  it.each(PROBES)("R1: %s names BB's DOM only through BB", (probe) => {
    expect(hookFindings(read(join(HERE, probe)), { ownLabels, texts })).toEqual([]);
  });

  it("R1: each of genui-next's own labels is rendered where its entry says", () => {
    for (const own of OWN_LABELS) expect(read(join(ROOT, own.file)), own.values.join(", ")).toContain(own.fragment);
  });

  it("R2: no test or probe builds BB markup by hand, except the pending ones, each of which still does", () => {
    const offenders = [...TESTS, ...PROBES].filter((f) => handMarkup(read(join(HERE, f))).length > 0);
    expect(offenders.sort()).toEqual(Object.keys(PENDING).sort());
  });

  it.each(PROBES)("R3: %s passes BB's selectors, and anything else of its own, into the page as arguments", (probe) => {
    expect(callbackLeaks(read(join(HERE, probe)))).toEqual([]);
  });

  it.each(PROBES)("C: every computed style %s reads by name is one the capture records (COMPUTED)", (probe) => {
    expect(styleReads(read(join(HERE, probe))).filter(({ prop }) => !Object.hasOwn(COMPUTED, prop)).map(({ prop, line }) => `${line}: ${prop}`)).toEqual([]);
  });

  it("C: each COMPUTED property is inherited or has an initial value, not both", () => {
    for (const [prop, rule] of Object.entries(COMPUTED)) {
      expect(rule.inherited === true ? rule.initial === undefined : typeof rule.initial === "string", prop).toBe(true);
      expect([undefined, "::before"], prop).toContain(rule.only);
    }
    // Custom properties inherit.
    for (const prop of Object.keys(COMPUTED).filter((name) => name.startsWith("--"))) expect(COMPUTED[prop].inherited, prop).toBe(true);
  });
});

describe("the scanners", () => {
  it("I3 skips a captured region marked context, and still fails an ordinary one no entry reads and nothing else", () => {
    const entries = { a: { css: "nav", in: { read: 1 } } } as unknown as Record<string, Entry>;
    const regions = {
      read: { status: "capture" },
      settings: { status: "capture", context: "only genui-next's own markup is read there" },
      forgotten: { status: "capture" },
      missing: { status: "gap", reason: "not captured yet" },
    };
    expect(unreadRegions(regions, entries)).toEqual(["forgotten"]);
  });

  it("C reads the computed styles a probe names: by property, by getPropertyValue, directly or through a variable", () => {
    const source = [
      "const style = getComputedStyle(el);",
      "const pseudo = el ? getComputedStyle(el, '::before') : null;",
      "const a = style.backgroundColor + style.getPropertyValue('--font-mono') + pseudo.webkitMaskImage;",
      "const b = getComputedStyle(x).paddingTop + getComputedStyle(x).getPropertyValue(prop) + other.color;",
      "style.setProperty('x', 1);",
    ].join("\n");
    expect(styleReads(source)).toEqual([
      { prop: "background-color", line: 3 },
      { prop: "--font-mono", line: 3 },
      { prop: "-webkit-mask-image", line: 3 },
      { prop: "padding-top", line: 4 },
    ]);
  });

  it("R1 reads code, not comments, and flags hooks, BB's aria-labels and the registry's label texts", () => {
    const source = [
      "// [data-app-composer] in a comment is prose",
      "const a = '[data-app-composer] form';",
      "const b = `${x} [data-timeline-row-id]`;",
      "const c = 'button[aria-label=\"Palette\"]';",
      "const d = 'select[aria-label=\"Density\"]';",
      "const e = label.startsWith('Show right panel');",
      "const f = \"BB's Show right panel button\";",
      "expect(\"xterm draws with BB's stack\", ok, '.xterm canvas', actual);",
    ].join("\n");
    expect(hookFindings(source, { ownLabels: ["Density"], texts: ["Show right panel"] })).toEqual([
      '2: data-app-composer in "[data-app-composer] form"',
      '3: data-timeline- in "${} [data-timeline-row-id]"',
      "4: BB's aria-label \"Palette\"",
      "6: BB's label text \"Show right panel\"",
      '8: xterm in ".xterm canvas"',
    ]);
  });

  it("R2 flags markup carrying a hook, not a selector or markup of genui-next's own", () => {
    expect(handMarkup("const s = '<section data-testid=\"approval-banner\">';")).toEqual(["1: data-testid"]);
    expect(handMarkup("const s = '[data-testid=\"approval-banner\"]';")).toEqual([]);
    expect(handMarkup("const s = '<div data-gnx-chat-work=\"summary\"></div>';")).toEqual([]);
  });

  it("R3 reads literal, named and passed-through callbacks, and fails what it cannot resolve", () => {
    expect(callbackLeaks("await page.evaluate((sel) => document.querySelector(sel), BB.row.css);")).toEqual([]);
    expect(callbackLeaks("await page.evaluate(() => document.querySelector(BB.row.css));")).toEqual(["1 evaluate: the callback names BB"]);
    expect(callbackLeaks("await page.evaluate(() => Object.keys(COMPUTED));")).toEqual(["1 evaluate: the callback names the probe's COMPUTED"]);
    expect(callbackLeaks("const report = () => BB.x;\nawait page.evaluate(report);")).toEqual(["2 evaluate: report, the callback, names BB"]);
    expect(callbackLeaks("function f() { return BB.x; }\nawait page.$$eval('p', f);")).toEqual(["2 $$eval: f, the callback, names BB"]);
    expect(callbackLeaks("const until = async (fn) => page.waitForFunction(fn);\nawait until(() => BB.x);\nawait until(() => 1);")).toEqual(["2 (until's fn): the callback names BB"]);
    expect(callbackLeaks("await page.evaluateHandle(helpers.fn);")).toEqual(["1 evaluateHandle: a callback R3 cannot resolve (helpers.fn)"]);
    expect(callbackLeaks("await page.evaluate(unknownName);")).toEqual(["1 evaluate: unknownName, a callback R3 cannot resolve"]);
    // Source built as text: the "(${fn})" span is code, the rest is data.
    expect(callbackLeaks("const run = (fn, args) => page.evaluateOnNewDocument(`(${fn})(${args.map(String)})`);\nawait run(() => BB.x, []);")).toEqual(["2 (run's fn): the callback names BB"]);
    expect(callbackLeaks("const run = (fn, args) => page.evaluateOnNewDocument(`(${fn})(${args.map(String)})`);\nawait run(() => 1, [BB.x.css]);")).toEqual([]);
    // Any name of the probe's own scope, not only BB; a name the callback declares itself is its own,
    // and a parameter of an unrelated function is out of scope.
    expect(callbackLeaks("const PANEL = '#p';\nawait page.evaluate(() => document.querySelector(PANEL));")).toEqual(["2 evaluate: the callback names the probe's PANEL"]);
    expect(callbackLeaks("const x = 1;\nawait page.evaluate(() => { const x = 2; return x; });")).toEqual([]);
    expect(callbackLeaks("list.map((fetch) => fetch.bytes);\nawait page.evaluate(() => fetch('/x'));")).toEqual([]);
    // A function carried as source in the data part is code: named, or passed through a rest parameter.
    expect(callbackLeaks("const read = () => BB.x;\nawait page.evaluate(`(${sampler})(${read})`);\nfunction sampler(r) { return r(); }")).toEqual(["2 evaluate: read, the callback, names BB"]);
    expect(callbackLeaks("const run = (fn, ...args) => page.evaluateOnNewDocument(`(${fn})(${args.map(String)})`);\nawait run((f) => f(), () => BB.x);")).toEqual(["2 (run's args): the callback names BB"]);
  });

  it("R3 flags a call that passes fewer arguments than its callback needs, which throws only live", () => {
    // The page passes what the call passes: a dropped argument is undefined in the page.
    expect(callbackLeaks("await page.evaluate((root, dom) => dom.panel, x);")).toEqual(["1 evaluate: the callback needs 2 arguments, the call passes 1"]);
    expect(callbackLeaks("const read = (dom) => dom.row;\nawait page.evaluate(read);")).toEqual(["2 evaluate: read, the callback, needs 1 argument, the call passes 0"]);
    expect(callbackLeaks("await page.waitForFunction((sel, dom) => 1, { timeout: 5 }, '#a');")).toEqual(["1 waitForFunction: the callback needs 2 arguments, the call passes 1"]);
    // $eval, $$eval and an element handle's evaluate pass the element(s) first.
    expect(callbackLeaks("await page.$$eval('p', (all, dom) => all.length);")).toEqual(["1 $$eval: the callback needs 2 arguments, the call passes 1"]);
    expect(callbackLeaks("await page.$eval('p', (el) => el.id);\nawait handle.evaluate((el) => el.id);\nawait page.evaluate((a, b = 2, ...rest) => a, 1);")).toEqual([]);
    expect(callbackLeaks("await handle.evaluate((el, dom) => el.id);")).toEqual(["1 evaluate: the callback needs 2 arguments, the call passes 1"]);
    // A spread can't be counted, so it isn't.
    expect(callbackLeaks("await page.evaluate((a, b) => a, ...args);")).toEqual([]);
  });

  it("R1's hooks each name something BB 0.51 or 0.52 renders (animate-shine 0.51 only, data-motion 0.52 only)", () => {
    const html = (fixtures: string, index: Index) => Object.entries(index.regions).filter(([, r]) => r.status === "capture").map(([name]) => read(join(fixtures, fixtureFile(name)))).join("\n");
    const rendered = VERSIONS.map(({ fixtures, index }) => html(fixtures, index));
    const by = (hook: string) => rendered.map((text) => text.includes(hook.replace(/^\./, "")));
    expect(HOOKS.filter((hook) => !by(hook).some(Boolean))).toEqual([]);
    expect(HOOKS).toEqual(expect.arrayContaining(["animate-shine", "data-motion"]));
    expect([by("animate-shine"), by("data-motion")]).toEqual([[true, false], [false, true]]);
  });
});
