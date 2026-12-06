// A host-driving file outside the integration project whose only opt-ins
// are comments. Membership must still flag it.
import { expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";

/* useIntegrationTimeouts(); */
// vi.setConfig({ testTimeout: 30_000 });

it("drives a fake host", async () => {
  const host = createFakePluginHost({ pluginId: "genui-next" });
  expect(host).toBeDefined();
  await host.harness.lifecycle.dispose();
});
