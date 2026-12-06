// A unit-project file with one plain test and one that drives a fake host,
// as features/background/docs.test.ts once was. Membership must flag it.
import { expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";

it("plain check", () => {
  expect(1 + 1).toBe(2);
});

it("drives a fake host", async () => {
  const host = createFakePluginHost({ pluginId: "genui-next" });
  await host.harness.lifecycle.dispose();
});
