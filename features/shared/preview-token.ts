// The preview token a checked CLI write prints and `--expect TOKEN` names
// (features/genui/commands.ts, and the root `reset`): the basis the preview
// was made at and a digest of the change and its effect. A token names one
// preview and grants nothing: the write re-checks the basis and the effect in
// its own transaction either way. Server only (node:crypto).
import { createHash } from "node:crypto";
import { PluginCliError } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** The exit code for a usage error these commands raise themselves. */
export const USAGE_EXIT = 2;
/** The longest token the runner's CLI form admits. */
export const MAX_TOKEN_LENGTH = 1024;

const basisSchema = z.strictObject({ epoch: z.string().min(1).max(128), revision: z.number().int().min(0) });
const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const revisionSchema = z.number().int().min(1).nullable();
const tokenSchema = z.discriminatedUnion("kind", [
  z.strictObject({ v: z.literal(1), kind: z.literal("selection"), basis: basisSchema, digest: digestSchema }),
  z.strictObject({
    v: z.literal(1),
    kind: z.literal("catalog"),
    basis: z.strictObject({ packs: z.record(z.string().max(96), revisionSchema) }),
    digest: digestSchema,
  }),
  // The full appearance reset (features/appearance/reset.ts).
  z.strictObject({ v: z.literal(1), kind: z.literal("reset"), basis: basisSchema, digest: digestSchema }),
]);
export type Token = z.infer<typeof tokenSchema>;

export const encodeToken = (token: Token): string => Buffer.from(JSON.stringify(token)).toString("base64url");

const usage = (message: string, hint: string): never => {
  throw new PluginCliError(message, { code: "usage", exitCode: USAGE_EXIT, hint });
};

/**
 * The token `--expect` names, for a write of `kind`; a malformed or foreign
 * one is a usage error. `howToGet` is the hint: how this command prints one.
 */
export function decodeToken<K extends Token["kind"]>(
  text: string,
  kind: K,
  howToGet = "Run the command with --preview to get one.",
): Extract<Token, { kind: K }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    parsed = undefined;
  }
  const token = tokenSchema.safeParse(parsed);
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length > MAX_TOKEN_LENGTH || !token.success) {
    return usage("--expect names no token this command printed.", howToGet);
  }
  if (token.data.kind !== kind) {
    return usage(
      `--expect names a token for a ${token.data.kind} change, not this one.`,
      howToGet === "Run the command with --preview to get one." ? "Run this command with --preview to get its token." : howToGet,
    );
  }
  return token.data as Extract<Token, { kind: K }>;
}

/** JSON with object keys sorted at every level, so equal values give equal text. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner,
  );
}
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A value's digest, the same for equal values whatever their key order. */
export const canonicalDigest = (value: unknown): string => sha256(canonical(value));

/** One change and its effect: the same change with the same effect gives the same digest, whatever the order of its lists. */
export function effectDigest(change: unknown, effect: unknown): string {
  const sortLists = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      const items = value.map(sortLists);
      return items.every((item) => typeof item === "string") ? [...(items as string[])].sort() : items;
    }
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sortLists(v)]));
    return value;
  };
  return sha256(canonical(sortLists({ change, effect })));
}
