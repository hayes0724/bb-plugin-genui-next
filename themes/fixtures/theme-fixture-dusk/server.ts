// The package's whole server: the shared theme server over its manifest,
// its presets and the GenUI Next contract. dusk-malformed's preset
// is invalid on purpose (glass written as text): it answers unavailable while
// the package, every palette's CSS and the other presets still load.
// dusk-type is fonts only (a packaged face and a family no device has), and
// dusk-type-plain has no preset: the fonts evidence switches between them.
import presetSchema from "./contract/preset.schema.json" with { type: "json" };
import envelopeSchema from "./contract/preset-envelope.schema.json" with { type: "json" };
import { themeServer } from "./shared/theme-server";
import manifest from "./package.json" with { type: "json" };
import dusk from "./presets/dusk.json" with { type: "json" };
import duskMalformed from "./presets/dusk-malformed.json" with { type: "json" };
import duskType from "./presets/dusk-type.json" with { type: "json" };

export default themeServer({
  manifest,
  presets: { dusk, "dusk-malformed": duskMalformed, "dusk-type": duskType },
  contract: { preset: presetSchema, envelope: envelopeSchema },
});
