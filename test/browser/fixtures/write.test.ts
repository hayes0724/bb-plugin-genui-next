// The fixture writer: a capture's raw regions in, normalised fixtures and their index entries out.
// Every machine value below is made up for the test.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeFixtures } from "./write.ts";

const CONTEXT = {
  runRoot: "/tmp/runs/r-17",
  home: "/tmp/runs/r-17/home",
  hostHome: "/tmp/home/dev",
  hostName: "box7",
  userName: "dev",
  origin: "http://127.0.0.1:41234",
  capturedAt: "2026-12-08T19:30:00.000Z",
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(raws: Array<Record<string, unknown>>, regions: Record<string, Record<string, unknown>>, files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "bb-dom-write-"));
  dirs.push(root);
  const raw = join(root, "raw");
  const fixtures = join(root, "fixtures");
  mkdirSync(raw);
  mkdirSync(fixtures);
  writeFileSync(join(raw, "context.json"), JSON.stringify(CONTEXT));
  for (const entry of raws) writeFileSync(join(raw, `${entry.region}.json`), JSON.stringify(entry));
  writeFileSync(join(fixtures, "index.json"), `${JSON.stringify({ bb: "0.51.0", regions }, null, 2)}\n`);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(fixtures, name), text);
  return { raw, fixtures, index: () => JSON.parse(readFileSync(join(fixtures, "index.json"), "utf8")) };
}

const capture = (region: string, html: string | null, url: string, more: Record<string, unknown> = {}) => ({
  region,
  root: { css: "nav" },
  state: `${region}'s state`,
  found: html !== null,
  html,
  htmlAttributes: { class: "light", lang: "en" },
  url,
  viewport: { width: 1400, height: 900 },
  ...more,
});

describe("writeFixtures", () => {
  it("W1: writes each found region normalised, and its index entry: root, route, state and <html> attributes, ids shared", () => {
    const t = setup(
      [
        capture("sidebar.threads", '<nav><a data-sidebar-thread-id="thr_k3m9x2pq7d42">One</a></nav>', "http://127.0.0.1:41234/projects/proj_4h7k2m9q3x88/threads/thr_k3m9x2pq7d42", {
          htmlAttributes: { class: "light", lang: "en", "data-thread": "thr_k3m9x2pq7d42" },
        }),
        capture("terminal.open", '<div><span>/tmp/home/dev/x</span></div>', "http://127.0.0.1:41234/projects/proj_4h7k2m9q3x88", { root: { around: ["a", "b"] }, htmlComputed: { color: "rgb(0, 0, 0)", "--font-mono": "/tmp/home/dev/fonts" } }),
      ],
      { "sidebar.threads": { status: "gap", reason: "not captured yet", what: "the thread list" }, "terminal.open": { status: "gap", reason: "not captured yet", what: "the terminal" } },
    );
    expect(writeFixtures({ raw: t.raw, fixtures: t.fixtures })).toEqual({ captured: ["sidebar.threads", "terminal.open"], gaps: [] });
    expect(readFileSync(join(t.fixtures, "sidebar.threads.html.snap"), "utf8")).toBe('<nav><a data-sidebar-thread-id="thr_0001">One</a></nav>');
    expect(readFileSync(join(t.fixtures, "terminal.open.html.snap"), "utf8")).toBe("<div><span>&lt;host-home&gt;/x</span></div>");
    expect(t.index().regions).toEqual({
      "sidebar.threads": { status: "capture", what: "the thread list", root: "nav", route: "/projects/proj_0001/threads/thr_0001", state: "sidebar.threads's state", html: { class: "light", lang: "en", "data-thread": "thr_0001" }, viewport: { width: 1400, height: 900 } },
      "terminal.open": { status: "capture", what: "the terminal", root: "around a, b", route: "/projects/proj_0001", state: "terminal.open's state", html: { class: "light", lang: "en" }, htmlComputed: { color: "rgb(0, 0, 0)", "--font-mono": "<host-home>/fonts" }, viewport: { width: 1400, height: 900 } },
    });
  });

  it("W2: a region whose root wasn't found becomes a gap naming its route, its old file gone; regions not captured stay as they were", () => {
    const t = setup(
      [capture("banner.child", null, "http://127.0.0.1:41234/projects/proj_4h7k2m9q3x88")],
      { "banner.child": { status: "capture", root: "x", what: "a child's banner" }, newThread: { status: "gap", reason: "not captured yet", what: "New thread" } },
      { "banner.child.html.snap": "<div></div>" },
    );
    expect(writeFixtures({ raw: t.raw, fixtures: t.fixtures })).toEqual({ captured: [], gaps: ["banner.child"] });
    expect(existsSync(join(t.fixtures, "banner.child.html.snap"))).toBe(false);
    expect(t.index().regions).toEqual({
      "banner.child": { status: "gap", what: "a child's banner", reason: "its root (nav) was not found at /projects/proj_0001" },
      newThread: { status: "gap", reason: "not captured yet", what: "New thread" },
    });
  });

  it("W4: a region the index marks context keeps the mark through a write; I3 doesn't ask an entry to read it", () => {
    const t = setup([capture("settings.view", "<nav>x</nav>", "http://127.0.0.1:41234/settings/plugins/genui-next")], {
      "settings.view": { status: "capture", root: "x", what: "the settings page", context: "only genui-next's own markup is read there" },
    });
    expect(writeFixtures({ raw: t.raw, fixtures: t.fixtures })).toEqual({ captured: ["settings.view"], gaps: [] });
    expect(t.index().regions["settings.view"]).toMatchObject({ status: "capture", context: "only genui-next's own markup is read there", route: "/settings/plugins/genui-next" });
  });

  it("W5: a region the index marks pending stays a gap with its reason and no file, though the capture found it", () => {
    const t = setup(
      [capture("timeline.running.open", "<nav>x</nav>", "http://127.0.0.1:41234/projects/proj_4h7k2m9q3x88")],
      { "timeline.running.open": { status: "gap", what: "the turn, opened", pending: "the open click picked a message's menu, not a step" } },
      { "timeline.running.open.html.snap": "<div></div>" },
    );
    expect(writeFixtures({ raw: t.raw, fixtures: t.fixtures })).toEqual({ captured: [], gaps: ["timeline.running.open"] });
    expect(existsSync(join(t.fixtures, "timeline.running.open.html.snap"))).toBe(false);
    expect(t.index().regions["timeline.running.open"]).toEqual({
      status: "gap",
      what: "the turn, opened",
      pending: "the open click picked a message's menu, not a step",
      reason: "pending a recapture: the open click picked a message's menu, not a step",
    });
  });

  it("W3: a region the index doesn't name, or anything the normaliser refuses, writes nothing at all", () => {
    const unknown = setup([capture("nowhere", "<nav></nav>", "http://127.0.0.1:41234/")], { newThread: { status: "gap", reason: "not captured yet" } });
    expect(() => writeFixtures({ raw: unknown.raw, fixtures: unknown.fixtures })).toThrow("writeFixtures: nowhere is not in the fixture index");
    const before = readFileSync(join(unknown.fixtures, "index.json"), "utf8");
    const refused = setup(
      [capture("newThread", "<nav>fine</nav>", "http://127.0.0.1:41234/"), capture("sidebar.threads", "<nav>made on box7</nav>", "http://127.0.0.1:41234/")],
      { newThread: { status: "gap", reason: "not captured yet" }, "sidebar.threads": { status: "gap", reason: "not captured yet" } },
    );
    expect(() => writeFixtures({ raw: refused.raw, fixtures: refused.fixtures })).toThrow("normaliseRegions: sidebar.threads nav (text): the host name");
    expect(existsSync(join(refused.fixtures, "newThread.html.snap"))).toBe(false);
    expect(readFileSync(join(unknown.fixtures, "index.json"), "utf8")).toBe(before);
    expect(refused.index().regions.newThread).toEqual({ status: "gap", reason: "not captured yet" });
  });
});
