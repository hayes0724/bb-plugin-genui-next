// The package's whole server: the shared theme server over its manifest,
// its presets and the GenUI Next contract. dawn-plain has no preset.
import presetSchema from "../../../contract/preset.schema.json" with { type: "json" };
import envelopeSchema from "../../../contract/preset-envelope.schema.json" with { type: "json" };
import { themeServer } from "../../shared/theme-server";
import manifest from "./package.json" with { type: "json" };
import dawn from "./presets/dawn.json" with { type: "json" };

export default themeServer({
  manifest,
  presets: { dawn },
  contract: { preset: presetSchema, envelope: envelopeSchema },
});
