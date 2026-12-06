// Shared by the server and the app bundle: no Node or SDK runtime imports.
import { z } from "zod";
import { basisSchema, conflictSchema } from "../appearance/model";
import { booleanLeaf, choiceLeaf, defineSettings, numberLeaf, type SettingsValues } from "../contract/descriptor";

export const MAX_MEDIA_BYTES = 64 * 1024 * 1024;
export const MAX_LIBRARY_ENTRIES = 32;
export const MAX_CHUNK_BYTES = 2 * 1024 * 1024;
export const MAX_NAME_LENGTH = 120;
export const UPLOAD_EXPIRY_MS = 15 * 60 * 1000;
export const MEDIA_ID_PATTERN = /^[0-9a-f]{24}$/;

/** Realtime channel the server publishes after every mutation. */
export const BACKGROUND_CHANGED_CHANNEL = "background:changed";

/** The editor warns when the active video is larger than this. */
export const WARN_VIDEO_WIDTH = 1920;
export const WARN_VIDEO_HEIGHT = 1080;

export const mediaKindSchema = z.enum(["video", "image"]);
export type MediaKind = z.infer<typeof mediaKindSchema>;

/** The only types the library accepts, decided from magic bytes. */
export const MEDIA_MIME_TYPES = {
  "video/mp4": "video",
  "video/webm": "video",
  "image/png": "image",
  "image/jpeg": "image",
  "image/webp": "image",
} as const satisfies Record<string, MediaKind>;
export type MediaMime = keyof typeof MEDIA_MIME_TYPES;

export const mediaMimeSchema = z.enum(
  Object.keys(MEDIA_MIME_TYPES) as [MediaMime, ...MediaMime[]],
);

export function isMediaMime(value: string): value is MediaMime {
  return Object.hasOwn(MEDIA_MIME_TYPES, value);
}

/**
 * The background's appearance settings. Everything else about them (the
 * storage schema, the defaults, the CLI's parsing, the preset contract and the
 * editor's labels) is derived from these descriptors.
 */
export const backgroundSettings = defineSettings({
  owner: "background",
  title: "Background",
  editor: "background",
  setCommand: (key, value) => ["background", "set", key, value],
  leaves: {
    enabled: booleanLeaf({
      label: "Show the background",
      surface: "backdrop layer",
      default: true,
    }),
    scope: choiceLeaf({
      label: "Where it shows",
      surface: "eligible thread panels",
      choices: [
        { value: "all", label: "All screens" },
        { value: "new-thread", label: "New thread only" },
      ],
      default: "all",
    }),
    halfOnNewThread: booleanLeaf({
      label: "Half wallpaper on New thread",
      hint: "Fade the background out at the middle of the New thread screen.",
      surface: "half-height fade on New thread",
      default: false,
    }),
    opacity: numberLeaf({
      label: "Opacity",
      surface: "media layer",
      min: 0.1,
      max: 1,
      step: 0.05,
      default: 1,
    }),
    glass: numberLeaf({
      label: "Glass",
      hint: "0 keeps the reading column opaque. Higher lets the background show through, blurred.",
      surface: "reading column and footer surface",
      min: 0,
      max: 1,
      step: 0.05,
      default: 0,
    }),
    fit: choiceLeaf({
      label: "Fit",
      surface: "media object fit",
      choices: [
        { value: "cover", label: "Cover" },
        { value: "contain", label: "Contain" },
      ],
      default: "cover",
    }),
    pauseOnBlur: booleanLeaf({
      label: "Pause when BB is not focused",
      hint: "Videos always pause while BB is hidden.",
      surface: "visible, unfocused video playback",
      default: true,
    }),
  },
});

export const settingsSchema = backgroundSettings.schema;
export type Settings = SettingsValues<typeof backgroundSettings>;

/** Any subset of the settings; used by `updateSettings`. */
export const settingsPatchSchema = backgroundSettings.patchSchema;
export type SettingsPatch = z.infer<typeof settingsPatchSchema>;

export const DEFAULT_SETTINGS: Settings = backgroundSettings.defaults;

export const SETTING_KEYS: Array<keyof Settings> = [...backgroundSettings.keys];

export const mediaInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: mediaKindSchema,
  mime: mediaMimeSchema,
  size: z.number().int().nonnegative(),
  source: z.enum(["url", "upload"]),
  sourceUrl: z.string().nullable(),
  createdAt: z.number().int(),
  /** Where the bytes are served; relative to the app origin. */
  url: z.string(),
});
export type MediaInfo = z.infer<typeof mediaInfoSchema>;

/** What the backdrop renders: the resolved settings, the selection and the library. */
export const backgroundStateSchema = z.object({
  settings: settingsSchema,
  /** The resolved selection: null when none is chosen or the chosen entry was removed. */
  activeId: z.string().nullable(),
  library: z.array(mediaInfoSchema),
});
export type BackgroundState = z.infer<typeof backgroundStateSchema>;

/**
 * Returned by every RPC: the state plus where it sits in commit order (see
 * features/appearance/model.ts). Media bytes never travel over RPC.
 */
export const snapshotSchema = backgroundStateSchema.extend({
  revision: z.number().int(),
  seq: z.number().int(),
  epoch: z.string(),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

/**
 * `background.updateSettings`: a patch, checked against `expected` when the
 * caller sends one (the editor does); without it the write is blind.
 */
export const updateSettingsInputSchema = settingsPatchSchema.extend({ expected: basisSchema.optional() });
export type UpdateSettingsInput = z.infer<typeof updateSettingsInputSchema>;

/** The snapshot after the write, or the current one with the conflict that refused it. */
export const updateSettingsReplySchema = snapshotSchema.extend({ conflict: conflictSchema.optional() });
export type UpdateSettingsReply = z.infer<typeof updateSettingsReplySchema>;

export function mediaUrl(pluginId: string, id: string): string {
  return `/api/v1/plugins/${pluginId}/http/background/media?id=${id}`;
}

export function kindOfMime(mime: MediaMime): MediaKind {
  return MEDIA_MIME_TYPES[mime];
}

/** The reasons an add, upload, or lookup can be refused. */
export type BackgroundErrorReason =
  | "invalid"
  | "invalid_url"
  | "blocked_host"
  | "fetch_failed"
  | "timeout"
  | "too_large"
  | "unsupported_type"
  | "library_full"
  | "not_found"
  | "conflict";

/**
 * An expected refusal. `message` is written for people: the editor shows it
 * verbatim and the CLI prints it. `reason` is the stable machine name.
 */
export class BackgroundError extends Error {
  readonly reason: BackgroundErrorReason;
  constructor(reason: BackgroundErrorReason, message: string) {
    super(message);
    this.name = "BackgroundError";
    this.reason = reason;
  }
}

/** The RPC refusal code for a reason: only two reasons are not `invalid`. */
export function refusalCodeFor(
  reason: BackgroundErrorReason,
): "not_found" | "conflict" | "invalid" {
  if (reason === "not_found") return "not_found";
  if (reason === "conflict") return "conflict";
  return "invalid";
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
