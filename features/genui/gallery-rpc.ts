// The example gallery's methods. Server only. Both read one genui service
// view and write nothing (gallery.ts).
//
// - `genui.gallery`: one index page. The first page takes no stamp; later
//   pages pass the first page's stamp and the offset it gave, and a stamp
//   that is no longer current is refused as `stale`, to restart from 0. The
//   index is projected once per stamp and the pages are cut from it.
// - `genui.gallery.examples`: one component's examples with their sources.
//   With a stamp, an answer for an older revision is refused as `stale`.
import { createGalleryIndex, galleryExamples } from "./gallery";
import {
  GALLERY_PAGE_MAX,
  galleryExamplesAnswerSchema,
  galleryExamplesInputSchema,
  galleryIndexAnswerSchema,
  galleryIndexInputSchema,
  type GalleryExamplesInput,
  type GalleryIndexInput,
} from "./gallery-model";
import type { GenuiService } from "./service";

export const galleryRpcMethods = {
  "genui.gallery": { input: galleryIndexInputSchema, output: galleryIndexAnswerSchema },
  "genui.gallery.examples": { input: galleryExamplesInputSchema, output: galleryExamplesAnswerSchema },
};

/** `hasView` is the engine's views unless a test stands in for them. */
export function galleryHandlers(genui: GenuiService, builtins: ReadonlySet<string>, hasView?: (rendererKey: string) => boolean) {
  const options = { builtins, ...(hasView === undefined ? {} : { hasView }) };
  const index = createGalleryIndex(options);
  return {
    "genui.gallery": (input: GalleryIndexInput) =>
      index(genui.read(), {
        offset: "offset" in input ? input.offset : 0,
        limit: input.limit ?? GALLERY_PAGE_MAX,
        ...("stamp" in input ? { stamp: input.stamp } : {}),
      }),
    "genui.gallery.examples": ({ id, stamp }: GalleryExamplesInput) => galleryExamples(genui.read(), id, options, stamp),
  };
}
