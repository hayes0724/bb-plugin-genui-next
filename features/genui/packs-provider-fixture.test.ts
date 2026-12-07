// The fixture providers the live check path-installs (test/fixtures/packs-provider*):
// each registers packs.get discoverably, so Settings lists it, and answers
// what GenUI Next reads: one importable pack, or none.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { readPacksAnswer } from "../contract/packs";
import okManifest from "../../test/fixtures/packs-provider/package.json" with { type: "json" };
import okServer from "../../test/fixtures/packs-provider/server";
import noneManifest from "../../test/fixtures/packs-provider-none/package.json" with { type: "json" };
import noneServer from "../../test/fixtures/packs-provider-none/server";
import okSample from "../../contract/fixtures/packs-ok.json" with { type: "json" };

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

async function load(pluginId: string, server: (bb: never) => void | Promise<void>): Promise<Host> {
  const host = createFakePluginHost({ pluginId });
  hosts.push(host);
  await server(host.bb as never);
  return host;
}

describe("the fixture providers", () => {
  it("packs-provider answers the contract's ok sample for format 1, and unsupported_format otherwise", async () => {
    const host = await load("packs-provider", okServer);
    const answer = await host.harness.behavior.callRpc("packs.get", { format: 1 });
    expect(answer).toEqual(okSample);
    expect(readPacksAnswer(answer)).toMatchObject({ status: "ok", packs: [expect.objectContaining({ id: "acme.reports" })] });
    expect(readPacksAnswer(await host.harness.behavior.callRpc("packs.get", { format: 2 }))).toMatchObject({ status: "unavailable", reason: "provider", providerReason: "unsupported_format" });
  });

  it.each([
    ["packs-provider", okServer],
    ["packs-provider-none", noneServer],
  ])("%s publishes packs.get discoverably, so Settings lists it", async (pluginId, server) => {
    const host = await load(pluginId, server);
    expect(host.harness.registrations.experimental_publishedRpcMethods.map((m) => m.method)).toEqual(["packs.get"]);
  });

  it("packs-provider-none answers none", async () => {
    const host = await load("packs-provider-none", noneServer);
    expect(readPacksAnswer(await host.harness.behavior.callRpc("packs.get", { format: 1 }))).toEqual({ status: "none" });
  });

  it.each([
    ["packs-provider", okManifest],
    ["packs-provider-none", noneManifest],
  ])("%s is a test plugin with a server and nothing else", (_, manifest) => {
    expect(manifest.bb).toEqual({ name: expect.stringMatching(/\[Test\]$/), description: expect.any(String), branding: { icon: "Package" }, server: "./server.ts", skills: [] });
  });
});
