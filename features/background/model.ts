// Shared by the server and the app bundle: no Node or SDK runtime imports.
import { z } from "zod";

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

const settingsShape = {
  enabled: z.boolean(),
  scope: z.enum(["all", "new-thread"]),
  halfOnNewThread: z.boolean(),
  opacity: z.number().min(0.1).max(1),
  glass: z.number().min(0).max(1),
  fit: z.enum(["cover", "contain"]),
  pauseOnBlur: z.boolean(),
};

export const settingsSchema = z.strictObject(settingsShape);
export type Settings = z.infer<typeof settingsSchema>;

/** Any subset of the settings; used by `updateSettings`. */
export const settingsPatchSchema = z.strictObject(settingsShape).partial();
export type SettingsPatch = z.infer<typeof settingsPatchSchema>;

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  scope: "all",
  halfOnNewThread: false,
  opacity: 1,
  glass: 0,
  fit: "cover",
  pauseOnBlur: true,
};

export const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS) as Array<
  keyof Settings
>;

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

/** Returned by every RPC. Media bytes never travel over RPC. */
export const snapshotSchema = z.object({
  settings: settingsSchema,
  activeId: z.string().nullable(),
  library: z.array(mediaInfoSchema),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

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
