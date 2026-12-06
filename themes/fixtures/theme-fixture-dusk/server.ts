// The package's whole server: the shared preset server over its manifest,
// its presets and the vendored GenUI Next contract. dusk-malformed's preset
// is invalid on purpose (glass written as text): it answers unavailable while
// the package, both palettes' CSS and dusk's preset still load.
import presetSchema from "../../../contract/preset.schema.json" with { type: "json" };
import envelopeSchema from "../../../contract/preset-envelope.schema.json" with { type: "json" };
import { presetServer } from "../../shared/preset-server";
import manifest from "./package.json" with { type: "json" };
import dusk from "./presets/dusk.json" with { type: "json" };
import duskMalformed from "./presets/dusk-malformed.json" with { type: "json" };

export default presetServer({
  manifest,
  presets: { dusk, "dusk-malformed": duskMalformed },
  contract: { preset: presetSchema, envelope: envelopeSchema },
});
