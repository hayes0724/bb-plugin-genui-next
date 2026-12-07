// The root commands, `bb genui-next status` and `bb genui-next reset`, through
// the whole plugin on a fake host.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../../server";
import { rootStatus, type RootStatus } from "./root-status";

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

async function load(): Promise<Host> {
  const host = createFakePluginHost({ pluginId: "genui-next" });
  hosts.push(host);
  await plugin(host.bb);
  return host;
}

const run = async (host: Host, ...argv: string[]) => {
  const result = await host.harness.behavior.runCli(argv);
  return { exitCode: result.exitCode, stdout: result.stdout };
};
const json = async <T>(host: Host, ...argv: string[]): Promise<T> => {
  const result = await run(host, ...argv, "--json");
  expect(result.exitCode, argv.join(" ")).toBe(0);
  return JSON.parse(result.stdout) as T;
};

describe("bb genui-next status", () => {
  it("holds each feature's own status answer, read at one appearance revision; the text has each feature's own text", async () => {
    const host = await load();
    await run(host, "background", "set", "glass", "0.3");
    const root = await json<RootStatus>(host, "status");
    expect(Object.keys(root.features)).toEqual(["background", "chat", "fonts", "genui", "theme"]);
    for (const feature of ["background", "chat", "fonts"]) {
      expect(root.features[feature], feature).toEqual(await json(host, feature, "status"));
    }
    // genui and theme carry service memory (timestamps, the last run), so their stable parts are compared.
    expect(root.features.theme).toMatchObject({ revision: root.revision, epoch: root.epoch });
    expect(root.features.genui).toBeTypeOf("object");
    expect(root).toMatchObject({ coherent: true, revision: expect.any(Number), seq: expect.any(Number), epoch: expect.any(String) });

    const text = (await run(host, "status")).stdout;
    expect(text).toMatch(/^GenUI Next: appearance revision \d+, seq \d+/);
    expect(text).toContain(`background:\n  ${(await run(host, "background", "status")).stdout.split("\n")[0]}`);
    expect(text).toContain("theme:\n  Theme: ");
  });
});

describe("rootStatus's one-revision rule", () => {
  /** A head whose seq moves while b's status is read, during the first `times` rounds. */
  function scene(times: number) {
    let seq = 1;
    let reads = 0;
    const store = { read: () => ({ epoch: "e", seq, revision: seq }) } as never;
    const commands = {
      "a status": { summary: "", run: async () => ({ exitCode: 0, stdout: JSON.stringify({ read: (reads += 1) }) }) },
      "b status": {
        summary: "",
        run: async () => {
          if (reads <= times) seq += 1;
          return { exitCode: 0, stdout: "{}" };
        },
      },
      "b set": { summary: "", run: async () => ({ exitCode: 0, stdout: "not a status" }) },
    } as never;
    return { store, commands };
  }

  it("reads every part again when a commit lands in between, up to three times; then says it is not coherent", async () => {
    const twice = scene(2);
    const settled = await rootStatus(twice.store, twice.commands, true, {} as never);
    expect(settled.status).toMatchObject({ coherent: true, seq: 3, features: { a: { read: 3 }, b: {} } });
    const always = scene(99);
    const moving = await rootStatus(always.store, always.commands, true, {} as never);
    expect(moving.status).toMatchObject({ coherent: false, features: { a: { read: 3 } } });
    expect(moving.text).toContain("(it changed while this was read)");
  });

  it("keeps a feature whose status refuses as { error }, and still answers", async () => {
    const commands = {
      "a status": { summary: "", run: async () => { throw Object.assign(new Error("not ready"), { code: "unavailable" }); } },
    } as never;
    const result = await rootStatus({ read: () => ({ epoch: "e", seq: 1, revision: 1 }) } as never, commands, true, {} as never);
    expect(result.status.features).toEqual({ a: { error: { code: "unavailable", message: "not ready" } } });
  });
});
