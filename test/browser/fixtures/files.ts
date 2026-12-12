// Where a captured region's markup lives: fixtures/bb-<version>/<region>.html.snap, beside index.json.
//
// The .snap extension keeps the markup out of the plugin's stylesheet. BB's plugin build has Tailwind
// scan every file under the plugin root for class names, skipping only ignored paths and extensions
// such as .snap; a captured region in a .html file brings BB's own classes into dist/app.css.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "bb-0.51.0");
/** BB 0.52.0's capture: the regions it captured cleanly, the rest gaps (its running verb shines another way). */
export const FIXTURES_052 = join(dirname(fileURLToPath(import.meta.url)), "bb-0.52.0");

/** The file name of a captured region's markup. */
export const fixtureFile = (region: string) => `${region}.html.snap`;
