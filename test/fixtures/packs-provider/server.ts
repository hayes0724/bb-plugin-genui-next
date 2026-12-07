// A test provider: packs.get, registered discoverably so GenUI Next's
// Settings lists it, answers the pack contract's ok sample (answer.json, a
// copy of contract/fixtures/packs-ok.json) for format 1. Self-contained:
// BB's server build refuses imports from outside the plugin directory.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import answer from "./answer.json" with { type: "json" };

const contract = defineRpcContract({
  "packs.get": { input: z.strictObject({ format: z.number().int().min(1) }), output: z.record(z.string(), z.json()) },
});

export default function server(bb: BbPluginApi): void {
  bb.rpc.register(
    contract,
    {
      "packs.get": ({ format }) =>
        format === 1 ? answer : { envelopeVersion: 1, status: "unavailable", reason: "unsupported_format", message: `Only pack format 1 is served, not ${format}.` },
    },
    { experimental_discoverable: true, experimental_description: "Component libraries for GenUI Next (a test fixture)." },
  );
}
