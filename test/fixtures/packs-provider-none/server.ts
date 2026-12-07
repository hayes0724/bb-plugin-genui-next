// A test provider: packs.get, registered discoverably so GenUI Next's
// Settings lists it, answers that it offers no packs now.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const contract = defineRpcContract({
  "packs.get": { input: z.strictObject({ format: z.number().int().min(1) }), output: z.record(z.string(), z.json()) },
});

export default function server(bb: BbPluginApi): void {
  bb.rpc.register(
    contract,
    { "packs.get": () => ({ envelopeVersion: 1, status: "none" }) },
    { experimental_discoverable: true, experimental_description: "Component libraries for GenUI Next (a test fixture that offers none)." },
  );
}
