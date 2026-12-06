// The fonts feature over a fake host, through the root server entry: the
// /fonts/file route is registered for GET and HEAD with the default (local)
// auth, and serves a library file's exact bytes by content address.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../../server";
import { assetIdentity } from "../contract/digest";
import { addFontBytes } from "./library";
import { woff2 } from "./test-helpers";

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

async function load() {
  const host = createFakePluginHost({ pluginId: "genui-next" });
  hosts.push(host);
  await plugin(host.bb);
  return host;
}

describe("fonts server", () => {
  it("registers GET and HEAD /fonts/file with the local auth", async () => {
    const host = await load();
    const routes = host.harness.registrations.httpRoutes.filter((route) => route.path === "/fonts/file");
    expect(routes.map((route) => `${route.method} ${route.auth}`).sort()).toEqual(["GET local", "HEAD local"]);
  });

  it("serves a library file's exact bytes, a 304 on its tag, and a 404 for an unknown address", async () => {
    const host = await load();
    const bytes = woff2(1200, 7);
    addFontBytes(host.bb.storage.database() as unknown as Database.Database, {
      family: "Inter",
      weight: 400,
      style: "normal",
      bytes,
      source: "url",
      sourceUrl: null,
    });
    const content = assetIdentity(bytes);
    const path = `/fonts/file?content=${content}`;

    const got = await host.harness.behavior.fetchHttp("GET", path, { method: "GET" });
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("font/woff2");
    expect(Buffer.from(await got.arrayBuffer()).equals(bytes)).toBe(true);

    // HEAD is not fetched here: the fake host serves one route per request on
    // a fresh Hono app, and Hono answers HEAD from a GET route, so a HEAD
    // fetch finds none. route.test.ts covers HEAD; the first test, its route.

    const cached = await host.harness.behavior.fetchHttp("GET", path, { method: "GET", headers: { "If-None-Match": `W/"${content}"` } });
    expect(cached.status).toBe(304);

    const unknown = await host.harness.behavior.fetchHttp("GET", `/fonts/file?content=sha256:${"0".repeat(64)}`, { method: "GET" });
    expect(unknown.status).toBe(404);
  });
});
