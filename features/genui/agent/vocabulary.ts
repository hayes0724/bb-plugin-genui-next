// The fence's vocabulary on the server: the same names, prop schemas and
// stand-ins as the app's library (../fence/vocabulary.ts), built with
// lang-core's own createLibrary, so the server carries no React or
// react-lang. The checker runs the fence's pre-pass on it.
import { createLibrary, defineComponent } from "@openuidev/lang-core";
import type { ActiveSetAnswer } from "../active-answer";
import { GENUI_ENGINE } from "../engine";
import { vocabularyOf, type FenceVocabulary } from "../fence/vocabulary";

/** The engine's renderers are the app's views (pinned by vocabulary.test.ts). */
const engineHasView = (rendererKey: string) => GENUI_ENGINE.nativeRenderers.has(rendererKey);

export function serverVocabulary(answer: ActiveSetAnswer, hasView: (rendererKey: string) => boolean = engineHasView): FenceVocabulary {
  const { entries, callable, unavailable, slots, recipes, shapes } = vocabularyOf(answer, hasView);
  const library = createLibrary({
    components: entries.map((entry) => defineComponent({ name: entry.alias, props: entry.props, description: entry.description, component: null })),
  });
  return { schema: library.toJSONSchema(), callable, unavailable, slots, recipes, shapes };
}
