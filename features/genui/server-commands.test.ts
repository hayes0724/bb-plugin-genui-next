// The library and component commands through the whole plugin on a fake host:
// what only the CLI's parser decides (the `library add` alias, usage errors
// exiting 2 in every feature, --preview with --expect) and the refusal
// envelope, plus one swap and one binding end to end, and the show, preview,
// filter and style commands as a person types them.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../../server";
import { packsOkSample } from "../contract/packs";

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function load(): Promise<Host> {
  const host = createFakePluginHost({ pluginId: "genui-next" });
  hosts.push(host);
  await plugin(host.bb);
  return host;
}

/** A working directory holding the sample pack (acme.reports) as summary.json. */
function withSample(): string {
  const dir = mkdtempSync(join(tmpdir(), "genui-commands-"));
  dirs.push(dir);
  writeFileSync(join(dir, "summary.json"), JSON.stringify((packsOkSample().packs as unknown[])[0]));
  return dir;
}

const cli = (host: Host, argv: string[], cwd?: string) => host.harness.behavior.runCli(argv, cwd === undefined ? {} : { cwd });
const genui = (host: Host, ...argv: string[]) => cli(host, ["genui", ...argv]);

describe("library add", () => {
  it("is library import under the spec's name, and help lists import only", async () => {
    const dir = withSample();
    const viaAdd = await cli(await load(), ["genui", "library", "add", "summary.json", "--preview", "--json"], dir);
    const viaImport = await cli(await load(), ["genui", "library", "import", "summary.json", "--preview", "--json"], dir);
    expect(viaAdd.exitCode).toBe(0);
    expect(viaAdd).toEqual(viaImport);
    const help = await cli(await load(), ["--help"]);
    expect(help.stdout).toContain("genui library import");
    expect(help.stdout).not.toContain("genui library add");
  });
});

describe("usage errors exit 2 in every feature; refusals exit 1", () => {
  it("a missing argument, in genui and in fonts", async () => {
    const host = await load();
    expect((await genui(host, "library", "swap", "core")).exitCode).toBe(2);
    expect((await genui(host, "component", "bind", "core/table@1")).exitCode).toBe(2);
    expect((await cli(host, ["fonts", "set", "sans"])).exitCode).toBe(2);
  });

  it("--preview with --expect, refused by the parser even with a good token", async () => {
    const host = await load();
    expect((await cli(host, ["genui", "library", "import", "summary.json"], withSample())).exitCode).toBe(0);
    const { token } = JSON.parse((await genui(host, "library", "enable", "acme.reports", "--preview", "--json")).stdout);
    const both = await genui(host, "library", "enable", "acme.reports", "--preview", "--expect", token);
    expect(both.exitCode).toBe(2);
    expect(both.stdout).not.toContain("Preview at revision");
  });

  it("a refusal is exit 1 with the CLI's error envelope", async () => {
    const host = await load();
    const result = await genui(host, "library", "swap", "nope", "core", "--json");
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code: "unknown_pack", hint: expect.stringContaining("core") } });
  });
});

describe("show, preview, the list's filters and style, through the parser", () => {
  it("component list takes --library and its old spelling --pack alike; an unknown --status or --type is a usage error", async () => {
    const host = await load();
    const viaLibrary = await genui(host, "component", "list", "--library", "core", "--json");
    const viaPack = await genui(host, "component", "list", "--pack", "core", "--json");
    expect(viaLibrary.exitCode).toBe(0);
    expect(viaPack).toEqual(viaLibrary);
    const rows = JSON.parse(viaLibrary.stdout).components as Array<{ packId: string }>;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.packId === "core")).toBe(true);
    const recipes = JSON.parse((await genui(host, "component", "list", "--type", "recipe", "--status", "active", "--json")).stdout);
    expect(recipes.components).toEqual([]);
    expect(recipes.totals).toEqual(JSON.parse((await genui(host, "component", "list", "--json")).stdout).totals);
    expect((await genui(host, "component", "list", "--status", "off")).exitCode).toBe(2);
    expect((await genui(host, "component", "list", "--type", "widget")).exitCode).toBe(2);
  });

  it("library show, component show and component preview print what a person reads", async () => {
    const host = await load();
    const library = await genui(host, "library", "show", "core");
    expect(library.exitCode).toBe(0);
    expect(library.stdout).toContain("Built in: it cannot be removed; `bb genui-next genui library disable core` turns it off.");
    expect(library.stdout).toMatch(/CoreTableV1 \(core\/table@1\) {2}Native {2}Active/);
    const shown = await genui(host, "component", "show", "core/table@1");
    expect(shown.exitCode).toBe(0);
    expect(shown.stdout).toMatch(/^Implementations: core\.table \S+ \(canonical\), core\.table-stacked \S+\.$/m);
    expect(shown.stdout).toContain("\nSource:\n{");
    const preview = await genui(host, "component", "preview", "core/card@1");
    expect(preview.exitCode).toBe(0);
    expect(preview.stdout).toMatch(/^```openui-lang\nroot = CoreCardV1\(/m);
    expect((await genui(host, "component", "show", "core/nope@1", "--json")).exitCode).toBe(1);
    const help = await cli(host, ["--help"]);
    for (const path of ["genui library show", "genui component show", "genui component preview", "genui style set", "genui style inherit"]) expect(help.stdout).toContain(path);
  });

  it("style set and style inherit write and give back one setting, shared or for a component", async () => {
    const host = await load();
    const set = await genui(host, "style", "set", "density", "compact", "--json");
    expect(set.exitCode).toBe(0);
    expect(JSON.parse(set.stdout)).toMatchObject({ changed: true, change: { set: { "genui.style.density": "compact" } } });
    expect((await genui(host, "style", "set", "density", "compact")).stdout).toMatch(/^Nothing to change: Shared density is already compact\./);
    const own = await genui(host, "style", "set", "radius", "small", "--component", "core/card@1");
    expect(own.exitCode).toBe(0);
    expect(own.stdout).toMatch(/^radius for core\/card@1: \S.* → small, your own\.$/m);
    expect((await genui(host, "style", "inherit", "radius", "--component", "core/card@1", "--json")).exitCode).toBe(0);
    expect(JSON.parse((await genui(host, "style", "inherit", "density", "--json")).stdout)).toMatchObject({ changed: true });
    expect((await genui(host, "style", "set", "density")).exitCode).toBe(2);
    expect((await genui(host, "style", "set", "density", "huge")).exitCode).toBe(1);
  });
});

describe("end to end", () => {
  it("imports a pack, turns it on against a preview's token, lists the result and refuses a binding it does not list", async () => {
    const host = await load();
    expect((await cli(host, ["genui", "library", "import", "summary.json"], withSample())).exitCode).toBe(0);
    const listed = JSON.parse((await genui(host, "library", "list", "--json")).stdout);
    expect(listed.libraries.map((row: { id: string; on: boolean }) => [row.id, row.on])).toEqual([["acme.reports", false], ["core", true], ["interactive", true]]);

    const shown = JSON.parse((await genui(host, "library", "enable", "acme.reports", "--preview", "--json")).stdout);
    expect(shown.preview).toEqual({ gained: ["acme.reports/summary@1"], lost: [], broken: [], rebound: [] });
    const done = await genui(host, "library", "enable", "acme.reports", "--expect", shown.token);
    expect(done.exitCode).toBe(0);
    expect(done.stdout).toMatch(/^Gained \(1\): acme\.reports\/summary@1\nLost \(0\): none\n/);
    expect(done.stdout).toContain("Your library list is now your own");
    expect(done.stdout).toMatch(/Revision (\d+) → (\d+) \(catalog \d+\)\.$/);

    const components = JSON.parse((await genui(host, "component", "list", "--pack", "acme.reports", "--json")).stdout);
    expect(components.components.map((row: { id: string; callable: boolean }) => [row.id, row.callable])).toEqual([["acme.reports/summary@1", true]]);
    const bind = await genui(host, "component", "bind", "acme.reports/summary@1", "acme.other", "--json");
    expect(bind.exitCode).toBe(1);
    expect(JSON.parse(bind.stdout).error.code).toBe("unknown_implementation");
  });
});
