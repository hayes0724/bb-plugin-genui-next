// The background's preset asset: a top-level `clip` naming the media a theme
// selects. Null clears the active media; omitted, the selection inherits. A
// clip has a name and exactly one of `file` (inside the theme package) or `url`.
//
// Shared by the server and the app bundle: no Node or SDK runtime imports.
import { z } from "zod";
import type { AssetReference, PresetAsset } from "../contract/contract";
import { MAX_NAME_LENGTH } from "./model";

/** `./` then one or more segments; none empty, `.` or `..`, and no backslashes. */
const PACKAGE_FILE = /^\.\/(?!\.\.?(?:\/|$))[^/\\]+(?:\/(?!\.\.?(?:\/|$))[^/\\]+)*$/;
/** http(s), a host, no whitespace. */
const MEDIA_URL = /^https?:\/\/[^\s/?#]+\S*$/;
const MAX_URL_LENGTH = 2048;
const NON_BLANK = /\S/;

const name = z.string().min(1).max(MAX_NAME_LENGTH).regex(NON_BLANK);
const fileClip = z.strictObject({ name, file: z.string().regex(PACKAGE_FILE) });
const urlClip = z.strictObject({ name, url: z.string().max(MAX_URL_LENGTH).regex(MEDIA_URL) });

export type PresetClip = z.infer<typeof fileClip> | z.infer<typeof urlClip>;

const nameJson = { type: "string", minLength: 1, maxLength: MAX_NAME_LENGTH, pattern: NON_BLANK.source };

export const backgroundClip: PresetAsset = {
  key: "clip",
  owner: "background",
  title: "Background clip",
  description:
    "The image or video to show: a name and exactly one of file (./-relative, inside the theme package) or url (http or https). Null clears the active media; omitted, it inherits.",
  schema: z.union([z.null(), fileClip, urlClip]),
  jsonSchema: {
    oneOf: [
      { type: "null" },
      {
        type: "object",
        additionalProperties: false,
        required: ["name", "file"],
        properties: { name: nameJson, file: { type: "string", pattern: PACKAGE_FILE.source } },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["name", "url"],
        properties: { name: nameJson, url: { type: "string", maxLength: MAX_URL_LENGTH, pattern: MEDIA_URL.source } },
      },
    ],
  },
  objectKeys: ["name", "file", "url"],
  references(value): AssetReference[] {
    if (value === null || typeof value !== "object") return [];
    const clip = value as Partial<Record<"file" | "url", string>>;
    if (typeof clip.file === "string") return [{ id: "clip", kind: "file", location: clip.file }];
    if (typeof clip.url === "string") return [{ id: "clip", kind: "url", location: clip.url }];
    return [];
  },
  example: { name: "Round trip", file: "./assets/round-trip.mp4" },
  invalid: [
    { name: "No source" },
    { name: "Both", file: "./a.mp4", url: "https://example.com/a.mp4" },
    { name: "", file: "./a.mp4" },
    { name: "Outside", file: "./../a.mp4" },
    { name: "Absolute", file: "/a.mp4" },
    { name: "Scheme", url: "ftp://example.com/a.mp4" },
    "./a.mp4",
  ],
  v1NullMeansOmitted: true,
};
