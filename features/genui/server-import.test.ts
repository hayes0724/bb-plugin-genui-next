// The catalog writer through the whole plugin on a fake host: the
// `genui library import` command reading files against the CLI's working
// directory or calling a provider's packs.get, and the genui.import.* and
// genui.custom.* RPCs.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../../server";
import { packsOkSample } from "../contract/packs";
import { MAX_FILE_TEXT_BYTES } from "./import";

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

function workdir(): string {
  const dir = mkdtempSync(join(tmpdir(), "genui-import-"));
  dirs.push(dir);
  return dir;
}

const summary = (packsOkSample().packs as Array<Record<string, unknown>>)[0]!;
const second = {
  ...summary,
  id: "acme.extra",
  name: "Acme extra",
  components: [{ ...(summary.components as Array<Record<string, unknown>>)[0]!, id: "acme.extra/note@1", alias: "AcmeNote" }],
};
const cli = (host: Host, argv: string[], cwd?: string) => host.harness.behavior.runCli(["genui", "library", "import", ...argv], cwd === undefined ? {} : { cwd });
const catalogRev = async (host: Host) => ((await host.harness.behavior.callRpc("appearance.get", null)) as { catalogRev: number }).catalogRev;

describe("genui library import from files", () => {
  it("previews then commits files named relative to the CLI's directory, as one revision", async () => {
    const host = await load();
    const dir = workdir();
    mkdirSync(join(dir, "packs"));
    writeFileSync(join(dir, "packs", "summary.json"), JSON.stringify(summary, null, 2));
    writeFileSync(join(dir, "extra.json"), JSON.stringify(second));
    const before = await catalogRev(host);
    const result = await cli(host, ["packs/summary.json", "extra.json"], dir);
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(result.stdout).toContain("Pack acme.extra: none → 1");
    expect(result.stdout).toContain("Added (2): acme.extra/note@1, acme.reports/summary@1");
    expect(result.stdout).toContain(`Imported: catalog revision ${before + 1}.`);
    expect(await catalogRev(host)).toBe(before + 1);
  });

  it.each([["--preview"], ["--dry-run"]])("writes nothing on %s and answers JSON on --json", async (flag) => {
    const host = await load();
    const dir = workdir();
    writeFileSync(join(dir, "summary.json"), JSON.stringify(summary));
    const before = await catalogRev(host);
    const result = await cli(host, ["summary.json", flag, "--json"], dir);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ preview: { ok: true, changed: false, preview: { added: ["acme.reports/summary@1"] }, expected: { "acme.reports": null } } });
    expect(await catalogRev(host)).toBe(before);
  });

  it("refuses a broken file on stderr, exits non-zero and leaves the head", async () => {
    const host = await load();
    const dir = workdir();
    writeFileSync(join(dir, "loop.json"), JSON.stringify({ ...summary, components: [{ ...(summary.components as object[])[0], dependencies: ["nowhere/x@1"] }] }));
    const before = await catalogRev(host);
    const result = await cli(host, ["loop.json"], dir);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/Not imported:\n- /);
    expect(await catalogRev(host)).toBe(before);
    const json = await cli(host, ["loop.json", "--json"], dir);
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: false, error: { code: "import_invalid", message: expect.stringMatching(/^Not imported:/) } });
  });

  it("reads only inside the CLI's directory: no directory, a folder, a missing file, an escape, a symlink out and one over the guard", async () => {
    const host = await load();
    const dir = workdir();
    const outside = workdir();
    mkdirSync(join(dir, "folder"));
    writeFileSync(join(dir, "huge.json"), " ".repeat(MAX_FILE_TEXT_BYTES + 1));
    writeFileSync(join(outside, "summary.json"), JSON.stringify(summary));
    symlinkSync(join(outside, "summary.json"), join(dir, "link.json"));
    const refused = async (argv: string[], cwd: string | undefined, message: RegExp) =>
      expect(await cli(host, argv, cwd)).toMatchObject({ exitCode: 1, stderr: expect.stringMatching(message) });
    await refused(["summary.json"], undefined, /no working directory/);
    await refused(["folder"], dir, /folder is not a regular file/);
    await refused(["missing.json"], dir, /missing\.json is not in the working directory/);
    await refused(["../x.json"], dir, /resolves outside the working directory|is not in the working directory/);
    await refused([join(outside, "summary.json")], dir, /resolves outside the working directory/);
    await refused(["link.json"], dir, /link\.json resolves outside the working directory/);
    await refused(["huge.json"], dir, /too-large at huge\.json: huge\.json is larger than the 4 MB limit/);
  });

  it("accepts an absolute path inside the directory", async () => {
    const host = await load();
    const dir = workdir();
    writeFileSync(join(dir, "summary.json"), JSON.stringify(summary));
    expect(await cli(host, [join(dir, "summary.json")], dir)).toMatchObject({ exitCode: 0 });
  });

  it("needs files or --provider, not both: a usage error, exit 2", async () => {
    const host = await load();
    expect(await cli(host, [])).toMatchObject({ exitCode: 2, stderr: expect.stringMatching(/not both and not neither/) });
    expect((await cli(host, ["a.json", "--provider", "acme"], workdir())).exitCode).toBe(2);
  });
});

describe("genui library import --provider", () => {
  it("calls packs.get on the named plugin with the pack format and imports its answer", async () => {
    const host = await load();
    host.harness.sdk.stub("plugins.callRpc", async () => packsOkSample());
    const result = await cli(host, ["--provider", "acme"]);
    expect(result).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("Imported:") });
    const calls = host.harness.sdk.callsTo("plugins.callRpc") as Array<[{ pluginId: string; method: string; input: unknown }]>;
    expect(calls.map(([args]) => [args.pluginId, args.method, args.input])).toEqual([
      ["acme", "packs.get", { format: 1 }],
      ["acme", "packs.get", { format: 1 }],
    ]);
  });

  it("exits non-zero with the fresh preview when the provider's answer changes before the commit", async () => {
    const host = await load();
    let calls = 0;
    host.harness.sdk.stub("plugins.callRpc", async () => {
      calls++;
      const answer = packsOkSample();
      // Each run's preview gets one answer and its commit another.
      return calls % 2 === 1 ? answer : { ...answer, packs: [...(answer.packs as object[]), second] };
    });
    const before = await catalogRev(host);
    const result = await cli(host, ["--provider", "acme"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/Not imported: a source changed since the preview \(0\)\. Run it again to review the new preview:\nPack acme\.extra: none → 1/);
    const json = await cli(host, ["--provider", "acme", "--json"]);
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: false, error: { code: "import_conflict" } });
    expect(await catalogRev(host)).toBe(before);
  });

  it("reports a provider without packs.get", async () => {
    const host = await load();
    host.harness.sdk.stub("plugins.callRpc", async () => {
      throw Object.assign(new Error("no such method"), { code: "unknown_method" });
    });
    expect(await cli(host, ["--provider", "acme"])).toMatchObject({ exitCode: 1, stderr: expect.stringMatching(/no-provider-method/) });
  });
});

describe("the catalog writer RPCs", () => {
  it("imports through genui.import.preview and genui.import.commit, and exports what it stored", async () => {
    const host = await load();
    const sources = [{ kind: "file", name: "summary.json", text: JSON.stringify(summary) }];
    const shown = (await host.harness.behavior.callRpc("genui.import.preview", { sources })) as { ok: true; expected: object; preview: object; digests: string[] };
    expect(shown).toMatchObject({ ok: true, digests: [expect.stringMatching(/^[0-9a-f]{64}$/)] });
    const done = await host.harness.behavior.callRpc("genui.import.commit", { sources, expected: shown.expected, preview: shown.preview, digests: shown.digests });
    expect(done).toMatchObject({ ok: true, changed: true });
    const { text } = (await host.harness.behavior.callRpc("genui.pack.export", { packId: "acme.reports" })) as { text: string };
    expect(JSON.parse(text)).toMatchObject({ id: "acme.reports", revision: 1 });
  });

  it("saves and removes a custom definition against the Custom pack revision", async () => {
    const host = await load();
    const definition = {
      name: "status",
      alias: "StatusNote",
      purpose: "Show a status line.",
      props: [{ name: "line", type: { type: "string", maxLength: 200 }, optional: false }],
      template: { use: "CoreTextV1", props: { value: { input: "line" } } },
      examples: [{ title: "Basic", props: { line: "Green." } }],
    };
    const shown = (await host.harness.behavior.callRpc("genui.custom.preview", { definition, expected: null })) as { ok: true; preview: object };
    expect(shown).toMatchObject({ ok: true, contractId: "custom/status@1", definitionRevision: 1 });
    expect(await host.harness.behavior.callRpc("genui.custom.save", { definition, expected: null, preview: shown.preview })).toMatchObject({ ok: true, changed: true });
    expect(await host.harness.behavior.callRpc("genui.custom.save", { definition, expected: null, preview: shown.preview })).toMatchObject({
      ok: false,
      code: "conflict",
      reason: "revision",
    });
    const removal = (await host.harness.behavior.callRpc("genui.custom.previewRemove", { contractId: "custom/status@1", expected: 1 })) as { ok: true; preview: object };
    expect(await host.harness.behavior.callRpc("genui.custom.remove", { contractId: "custom/status@1", expected: 1, preview: removal.preview })).toMatchObject({
      ok: true,
      changed: true,
    });
  });
});

describe("genui.import.providers", () => {
  const published = (pluginId: string, displayName: string, method = "packs.get") => ({
    pluginId,
    displayName,
    method,
    methodDescription: null,
    registrationDescription: null,
    inputSchema: {},
    outputSchema: {},
  });

  it("lists the installed plugins that publish packs.get, by name, without GenUI Next itself, once each", async () => {
    const host = await load();
    host.harness.sdk.stub("plugins.experimental_discoverRpc", async () => [
      published("zeta-packs", "Beta Packs"),
      published("genui-next", "GenUI Next"),
      published("acme-reports", "Acme Reports"),
      published("acme-reports", "Acme Reports"),
      published("other", "Other", "preset.get"),
      published("alpha-packs", "Beta Packs"),
    ]);
    expect(await host.harness.behavior.callRpc("genui.import.providers", null)).toEqual({
      ok: true,
      plugins: [
        { pluginId: "acme-reports", name: "Acme Reports" },
        { pluginId: "alpha-packs", name: "Beta Packs" },
        { pluginId: "zeta-packs", name: "Beta Packs" },
      ],
    });
    const calls = host.harness.sdk.callsTo("plugins.experimental_discoverRpc") as Array<[{ method?: string }]>;
    expect(calls.map(([args]) => args.method)).toEqual(["packs.get"]);
  });

  it("answers an empty list when no plugin publishes packs.get", async () => {
    const host = await load();
    host.harness.sdk.stub("plugins.experimental_discoverRpc", async () => []);
    expect(await host.harness.behavior.callRpc("genui.import.providers", null)).toEqual({ ok: true, plugins: [] });
  });

  it("answers not ok, with the reason, when discovery fails, and writes nothing", async () => {
    const host = await load();
    host.harness.sdk.stub("plugins.experimental_discoverRpc", async () => {
      throw new Error("discovery is off");
    });
    const before = await catalogRev(host);
    expect(await host.harness.behavior.callRpc("genui.import.providers", null)).toEqual({ ok: false, message: "discovery is off" });
    expect(await catalogRev(host)).toBe(before);
  });
});
