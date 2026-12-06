// The package's whole server: the shared preset server over its manifest,
// its presets and the vendored GenUI Next contract. dawn-plain has no preset.
import presetSchema from "../../../contract/preset.schema.json" with { type: "json" };
import envelopeSchema from "../../../contract/preset-envelope.schema.json" with { type: "json" };
import { presetServer } from "../../shared/preset-server";
import manifest from "./package.json" with { type: "json" };
import dawn from "./presets/dawn.json" with { type: "json" };

export default presetServer({
  manifest,
  presets: { dawn },
  contract: { preset: presetSchema, envelope: envelopeSchema },
});
