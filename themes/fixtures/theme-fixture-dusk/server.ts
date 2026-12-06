// The package's whole server: the shared theme server over its manifest,
// its presets and the GenUI Next contract. dusk-malformed's preset
// is invalid on purpose (glass written as text): it answers unavailable while
// the package, both palettes' CSS and dusk's preset still load.
import presetSchema from "../../../contract/preset.schema.json" with { type: "json" };
import envelopeSchema from "../../../contract/preset-envelope.schema.json" with { type: "json" };
import { themeServer } from "../../shared/theme-server";
import manifest from "./package.json" with { type: "json" };
import dusk from "./presets/dusk.json" with { type: "json" };
import duskMalformed from "./presets/dusk-malformed.json" with { type: "json" };

export default themeServer({
  manifest,
  presets: { dusk, "dusk-malformed": duskMalformed },
  contract: { preset: presetSchema, envelope: envelopeSchema },
});
