// What a theme's preset layer holds for the background's media: the content
// address of the clip's bytes, a failure marker when the import failed before
// there were bytes, or null. A preset never names a library id; the person's
// own layers do. Shared by the server and the app bundle: no Node imports.
import { z } from "zod";

/** `assetIdentity` of a clip's bytes (features/contract/digest.ts). */
export const CONTENT_ADDRESS = /^sha256:[0-9a-f]{64}$/;
export const contentAddressSchema = z.string().regex(CONTENT_ADDRESS);
export type ContentAddress = `sha256:${string}`;

/** Why an import produced no bytes. */
export const FAILURE_CODES = [
  "escape",
  "not_found",
  "not_a_file",
  "too_large",
  "unsupported_type",
  "invalid_url",
  "blocked",
  "unavailable",
  "stage_full",
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

/** Where a clip comes from: exactly the clip's `file` or `url`. */
export const stageSourceSchema = z.union([
  z.strictObject({ file: z.string().min(1) }),
  z.strictObject({ url: z.string().min(1) }),
]);
export type StageSource = z.infer<typeof stageSourceSchema>;

/** A clip whose import failed: it resolves to the plain backdrop, with its source requested. */
export const failureMarkerSchema = z.strictObject({ failed: z.enum(FAILURE_CODES), source: stageSourceSchema });
export type FailureMarker = z.infer<typeof failureMarkerSchema>;

/** The preset layer's value for `background.media`. */
export const presetMediaSchema = z.union([contentAddressSchema, failureMarkerSchema, z.null()]);

export const isContentAddress = (value: unknown): value is ContentAddress =>
  typeof value === "string" && CONTENT_ADDRESS.test(value);

export const isFailureMarker = (value: unknown): value is FailureMarker => failureMarkerSchema.safeParse(value).success;
