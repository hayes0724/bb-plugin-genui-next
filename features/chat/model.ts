// Chat feature, shared by the server and the app bundle: no Node or SDK
// runtime imports.
//
// The chat settings are one switch for the whole feature (`enabled`) plus one
// leaf per chat part: a boolean, or a choice of looks whose value the root
// carries too (./markers.ts). A part is declared only once it changes a
// surface that exists in BB, so the registry never holds a chat setting that
// does nothing. Adding a part is three edits, all keyed by the part's leaf key:
//
// 1. a leaf below (its label, hint and surface feed the editor, the CLI, the
//    contract and the docs);
// 2. a row in CHAT_MARKERS (./markers.ts), when the part needs BB elements
//    marked, and its rule in CHAT_CSS (./styles.ts), gated on the part's token
//    in the root attribute;
// 3. its surface rows in the settings fixture (./settings.fixture.ts).
//
// Storage, RPC, CLI, the editor and the contract pick the leaf up from here.
import { z } from "zod";
import { basisSchema, conflictSchema } from "../appearance/model";
import { booleanLeaf, choiceLeaf, defineSettings, type SettingsValues } from "../contract/descriptor";

/** Realtime channel the server publishes after every committed chat change. */
export const CHAT_CHANGED_CHANNEL = "chat:changed";

export const chatSettings = defineSettings({
  owner: "chat",
  title: "Chat",
  editor: "chat",
  setCommand: (key, value) => ["chat", "set", key, value],
  leaves: {
    enabled: booleanLeaf({
      label: "Restyle chat",
      hint: "Turns every chat part below on or off at once.",
      surface: "chat parts in threads",
      default: true,
    }),
    promptBar: booleanLeaf({
      label: "Prompt bar",
      hint: "The message box has a soft shadow. Its edge becomes more distinct on focus.",
      surface: "prompt box",
      default: true,
    }),
    mergedBanners: booleanLeaf({
      label: "Merged banners",
      hint: "The banners above the message box join into one card.",
      surface: "banner stack above the message box",
      default: true,
    }),
    approvalCard: booleanLeaf({
      label: "Approval cards",
      hint: "Approvals and questions sit on a card surface, with a clear ring on the focused button.",
      surface: "approval and question cards",
      default: true,
    }),
    userBubbles: booleanLeaf({
      label: "User bubbles",
      hint: "Your messages show as a soft filled bubble without an outline.",
      surface: "user messages",
      default: true,
    }),
    codeChips: booleanLeaf({
      label: "Code chips",
      hint: "Inline code in messages gets a hairline edge.",
      surface: "inline code in messages",
      default: true,
    }),
    messageActions: booleanLeaf({
      label: "Message actions",
      hint: "The actions under a message get a soft rounded hover, and a clear ring when focused.",
      surface: "message actions",
      default: true,
    }),
    selectionPill: booleanLeaf({
      label: "Selection pill",
      hint: "The menu over selected text becomes a rounded pill.",
      surface: "text selection menu",
      default: true,
    }),
    workRows: booleanLeaf({
      label: "Work steps",
      hint: "Each command, file read or tool call sits on a taller row, with a soft rounded hover and a clear ring when focused.",
      surface: "work steps",
      default: true,
    }),
    treeLines: booleanLeaf({
      label: "Nested connectors",
      hint: "A line joins a group's steps to the group, as BB already draws for an agent's steps.",
      surface: "nested connectors",
      default: true,
    }),
    monoLabels: booleanLeaf({
      label: "Step labels",
      hint: "Commands, file names, tool names and links in a step use your theme's code font. Descriptions such as Listed files stay in the text font.",
      surface: "step labels",
      default: true,
    }),
    toolChips: choiceLeaf({
      label: "Tool call row",
      hint: "How a step's command, file or name is drawn: on a filled chip, on an outlined chip, or as BB's plain text.",
      surface: "tool call row",
      choices: [
        { value: "surface", label: "Filled" },
        { value: "outline", label: "Outlined" },
        { value: "plain", label: "Plain" },
      ],
      default: "surface",
    }),
    loader: choiceLeaf({
      label: "Running step",
      hint: "What a running step shows in place of its icon: square pixels sweeping, round dots sweeping, a pixel walking a ring, or BB's own icon. With reduced motion it holds still.",
      surface: "running step icon",
      choices: [
        { value: "drive", label: "Pixels" },
        { value: "dots", label: "Dots" },
        { value: "orbit", label: "Orbit" },
        { value: "bb", label: "BB's icon" },
      ],
      default: "drive",
    }),
    shimmer: booleanLeaf({
      label: "Shimmer",
      hint: "A running step's verb carries a brighter band of light. With reduced motion it stays still.",
      surface: "running step text",
      default: true,
    }),
    unreadMarker: booleanLeaf({
      label: "Unread marker",
      hint: "When the first new item is a step, \"New\" follows its label in place of BB's divider line.",
      surface: "unread divider before a step",
      default: true,
    }),
  },
});

export type ChatSettings = SettingsValues<typeof chatSettings>;

/** The parts: every leaf but the feature switch, in display order. */
export type ChatPart = Exclude<keyof ChatSettings, "enabled">;
export const CHAT_PARTS = chatSettings.keys.filter((key): key is ChatPart => key !== "enabled");

export const DEFAULT_CHAT_SETTINGS: ChatSettings = chatSettings.defaults;

/**
 * Each part's value at which it shows nothing: off for a switch, and for a
 * choice of looks the one that keeps BB's own (a plain tool call row).
 */
export const CHAT_PART_OFF: { readonly [K in ChatPart]: ChatSettings[K] } = {
  promptBar: false,
  mergedBanners: false,
  approvalCard: false,
  userBubbles: false,
  codeChips: false,
  messageActions: false,
  selectionPill: false,
  workRows: false,
  treeLines: false,
  monoLabels: false,
  toolChips: "plain",
  loader: "bb",
  shimmer: false,
  unreadMarker: false,
};

/** The parts that show: none while the feature is off. */
export function activeParts(settings: ChatSettings): ChatPart[] {
  return settings.enabled ? CHAT_PARTS.filter((part) => settings[part] !== CHAT_PART_OFF[part]) : [];
}

/** Every chat RPC answers with the settings and where they sit in commit order. */
export const chatSnapshotSchema = z.object({
  settings: chatSettings.schema,
  revision: z.number().int(),
  seq: z.number().int(),
  epoch: z.string(),
});
export type ChatSnapshot = z.infer<typeof chatSnapshotSchema>;

/** `chat.updateSettings`: a patch, checked against `expected` when the caller sends one. */
export const chatUpdateInputSchema = chatSettings.patchSchema.extend({ expected: basisSchema.optional() });
export type ChatUpdateInput = z.infer<typeof chatUpdateInputSchema>;

/** The snapshot after the write, or the current one with the conflict that refused it. */
export const chatUpdateReplySchema = chatSnapshotSchema.extend({ conflict: conflictSchema.optional() });
export type ChatUpdateReply = z.infer<typeof chatUpdateReplySchema>;
