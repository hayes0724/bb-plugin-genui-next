// Chat feature, server side: RPC and the `bb genui-next chat` CLI. The settings
// live in the appearance store (their paths come from the registry), so every
// write is one revision and every reader sees the same one.
import {
  PluginCliError,
  cliCommand,
  defineRpcContract,
  experimental_PluginRpcRefusal,
  type BbPluginApi,
  type PluginCliCommand,
  type PluginCliResult,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { ServerFeatureRegistration } from "../server";
import { APPEARANCE_CHANGED_CHANNEL } from "../appearance/model";
import { signalFeature } from "../appearance/signal";
import { openAppearanceStore } from "../appearance/server";
import type { AppearanceView, Tx, WriteOutcome } from "../appearance/store";
import {
  CHAT_CHANGED_CHANNEL,
  DEFAULT_CHAT_SETTINGS,
  activeParts,
  chatSettings,
  chatSnapshotSchema,
  chatUpdateInputSchema,
  chatUpdateReplySchema,
  type ChatSettings,
  type ChatSnapshot,
  type ChatUpdateReply,
} from "./model";

export const rpcContract = defineRpcContract({
  "chat.get": { input: z.null(), output: chatSnapshotSchema },
  "chat.updateSettings": { input: chatUpdateInputSchema, output: chatUpdateReplySchema },
  "chat.reset": { input: z.null(), output: chatSnapshotSchema },
});

const KEYS = chatSettings.keys as readonly string[];
const path = (key: string) => `${chatSettings.owner}.${key}`;
/** Each choice part's values, for the CLI's help: `toolChips: surface, outline, plain`. */
const CHOICES = chatSettings.list
  .flatMap((leaf) => (leaf.kind === "choice" ? [`${leaf.key}: ${leaf.choices.map((choice) => choice.value).join(", ")}`] : []))
  .join("; ");

/** An expected refusal; `code` is the stable machine name, `message` is for people. */
class ChatError extends Error {
  constructor(
    readonly code: "invalid" | "unknown_key",
    message: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

function refused(outcome: Extract<WriteOutcome, { ok: false; code: "invalid" }>): ChatError {
  const issue = outcome.issues[0];
  return new ChatError("invalid", issue === undefined ? "Not accepted." : `${issue.path}: ${issue.message}`);
}

const jsonOption = { json: { type: "boolean" as const, description: "Emit machine-readable JSON" } };

export function registerChatServer(bb: BbPluginApi): ServerFeatureRegistration {
  const store = openAppearanceStore(bb);

  function snapshotOf(view: AppearanceView): ChatSnapshot {
    const settings = Object.fromEntries(KEYS.map((key) => [key, view.values[path(key)]])) as ChatSettings;
    return { settings, revision: view.revision, seq: view.seq, epoch: view.epoch };
  }

  /** One transaction; only a commit that changed something is signalled, after it commits. */
  function change<T>(body: (tx: Tx) => T): { value: T; snapshot: ChatSnapshot } {
    const result = store.transact(body, snapshotOf);
    if (result.changed) {
      const signal = { seq: result.view.seq, epoch: result.view.epoch };
      signalFeature(bb, [CHAT_CHANGED_CHANNEL, APPEARANCE_CHANGED_CHANNEL], signal);
    }
    return { value: result.value, snapshot: result.view };
  }

  function get(): ChatSnapshot {
    return store.read(snapshotOf);
  }

  /** A patch, checked against `expected` when given; a stale basis answers with the conflict. */
  function update(patch: Partial<ChatSettings>, expected?: { epoch: string; revision: number }): ChatUpdateReply {
    const set = Object.fromEntries(
      Object.entries(patch)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => [path(key), value]),
    );
    const { value: outcome, snapshot } = change((tx) => tx.write({ expected: expected ?? null, set, cause: "edit" }));
    if (outcome.ok) return snapshot;
    if (outcome.code === "invalid") throw refused(outcome);
    return { ...snapshot, conflict: { reason: outcome.reason, conflicts: outcome.conflicts } };
  }

  function reset(): ChatSnapshot {
    const set = Object.fromEntries(KEYS.map((key) => [path(key), (DEFAULT_CHAT_SETTINGS as Record<string, unknown>)[key]]));
    return change((tx) => {
      const outcome = tx.write({ expected: null, set, cause: "reset" });
      if (!outcome.ok && outcome.code === "invalid") throw refused(outcome);
    }).snapshot;
  }

  const asRefusals = <T>(body: () => T): T => {
    try {
      return body();
    } catch (error) {
      if (error instanceof ChatError) {
        throw new experimental_PluginRpcRefusal({ code: "invalid", message: error.message, issues: [] });
      }
      throw error;
    }
  };

  bb.rpc.register(rpcContract, {
    "chat.get": () => get(),
    "chat.updateSettings": ({ expected, ...patch }) => asRefusals(() => update(patch, expected)),
    "chat.reset": () => asRefusals(() => reset()),
  });

  // ---- CLI ------------------------------------------------------------------

  const asCliErrors = (body: () => PluginCliResult): PluginCliResult => {
    try {
      return body();
    } catch (error) {
      if (error instanceof ChatError) {
        throw new PluginCliError(error.message, { code: error.code, ...(error.hint === undefined ? {} : { hint: error.hint }) });
      }
      throw error;
    }
  };

  const reply = (json: boolean, settings: ChatSettings, text: string): PluginCliResult => ({
    exitCode: 0,
    stdout: json ? JSON.stringify({ settings, parts: activeParts(settings) }) : text,
  });

  const describe = (settings: ChatSettings) =>
    [
      `Chat: ${settings.enabled ? "enabled" : "disabled"}`,
      `Showing: ${activeParts(settings).join(", ") || "none"}`,
      `Settings: ${KEYS.map((key) => `${key}=${String(settings[key as keyof ChatSettings])}`).join(" ")}`,
    ].join("\n");

  const commands: Record<string, PluginCliCommand> = {
    "chat status": cliCommand({
      summary: "Show the chat settings and the parts that show",
      options: { ...jsonOption },
      run: (input) => asCliErrors(() => {
        const { settings } = get();
        return reply(input.options.json, settings, describe(settings));
      }),
    }),

    "chat set": cliCommand({
      summary: "Turn one chat part (or the whole feature, `enabled`) on or off, or pick a part's look",
      description: `Parts: ${KEYS.join(", ")}. Values: on/off, true/false; ${CHOICES}.`,
      positionals: [
        { name: "part", description: "Part name", required: true },
        { name: "value", description: "on or off, or one of a choice part's values", required: true },
      ],
      options: { ...jsonOption },
      run: (input) =>
        asCliErrors(() => {
          const key = input.positionals.part;
          if (!KEYS.includes(key)) {
            throw new ChatError("unknown_key", `Unknown chat part "${key}".`, `Valid parts: ${KEYS.join(", ")}.`);
          }
          const parsed = chatSettings.parseText(key, input.positionals.value);
          if (!parsed.ok) throw new ChatError("invalid", parsed.message);
          const checked = chatSettings.patchSchema.safeParse({ [key]: parsed.value });
          if (!checked.success) throw new ChatError("invalid", `Invalid value for ${key}: ${checked.error.issues[0]?.message ?? "not accepted"}.`);
          const { settings } = update(checked.data);
          return reply(input.options.json, settings, `${key} = ${String(settings[key as keyof ChatSettings])}`);
        }),
    }),

    "chat enable": cliCommand({
      summary: "Turn the chat restyle on; each part keeps its own setting",
      options: { ...jsonOption },
      run: (input) => asCliErrors(() => reply(input.options.json, update({ enabled: true }).settings, "Chat enabled.")),
    }),

    "chat disable": cliCommand({
      summary: "Turn the chat restyle off; BB's own chat shows unchanged",
      options: { ...jsonOption },
      run: (input) => asCliErrors(() => reply(input.options.json, update({ enabled: false }).settings, "Chat disabled.")),
    }),

    "chat reset": cliCommand({
      summary: "Restore every chat setting to its default",
      options: { ...jsonOption },
      run: (input) => asCliErrors(() => reply(input.options.json, reset().settings, "Chat settings reset to defaults.")),
    }),
  };

  return { commands };
}
