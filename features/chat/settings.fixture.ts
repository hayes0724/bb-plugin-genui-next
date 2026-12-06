// Test-only: the chat settings round-trip fixture and its surface table.
import { act, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { defineSettingsFixture, realtimeBridge, type SettingsHost, type SurfaceMount } from "../contract/round-trip";
import { activeParts, chatSettings, type ChatSnapshot } from "./model";
import { unreadDivider, WORK_IDS, WORK_MARKUP } from "./work.fixture";

const call = (host: SettingsHost, method: string, input?: unknown) => host.harness.behavior.callRpc(`chat.${method}`, input);

/**
 * A message as BB 0.51 renders it (inline code in a paragraph, and a code
 * block), the same snippet in a plan-review card and a file preview, which
 * BB draws with the same markdown renderer outside any message, a user's
 * message, the prompt box under its banner stack holding two banners and
 * an approval card, an assistant message's action row, and the selection pill
 * BB opens over selected text.
 */
export const MESSAGE_MARKUP = `
  <div data-timeline-row-id="row-1">
    <div data-message-column>
      <div data-markdown-preview>
        <p>Run <code class="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-xs">npm test</code> first.</p>
        <pre class="bb-code-highlight"><code class="font-mono text-xs language-ts">const a = 1;</code></pre>
      </div>
      <div class="relative w-full h-5"><div class="absolute top-0 flex w-max items-center gap-2 left-0 -ml-1">
        <div class="flex max-w-full items-center gap-2 overflow-hidden">
          <button type="button" aria-label="Copy message" class="inline-flex size-5"></button>
          <button type="button" aria-label="Message actions" aria-haspopup="menu" class="inline-flex size-5"></button>
        </div>
      </div></div>
    </div>
  </div>
  <div data-timeline-row-id="row-2">
    <div data-testid="plan-review-request" class="overflow-hidden rounded-lg border border-border bg-card">
      <div class="overflow-auto px-3 py-2"><div data-markdown-preview class="text-xs"><p>Run <code>npm test</code> first.</p></div></div>
    </div>
  </div>
  <div data-timeline-row-id="row-3">
    <div class="w-full" data-message-column>
      <div class="group/message ml-auto flex w-fit max-w-[70%] flex-col items-end">
        <div class="flex w-fit max-w-full flex-col items-end">
          <div class="max-w-full rounded-xl border border-border-seam bg-surface-recessed px-4 py-2.5 text-sm leading-relaxed text-foreground">
            <div data-markdown-preview><p>Please check it.</p></div>
          </div>
        </div>
      </div>
    </div>
  </div>
  <div class="file-preview"><div data-markdown-preview><p>Run <code>npm test</code> first.</p></div></div>
  <div data-app-composer data-app-composer-role="primary" class="space-y-2">
    <div class="grid gap-2 grid-cols-[minmax(0,1fr)]">
      <section aria-label="Child threads" class="rounded-lg border border-border bg-surface-raised-solid overflow-hidden">children</section>
      <section aria-label="Background commands" class="rounded-lg border border-border bg-surface-raised-solid overflow-hidden">commands</section>
      <section aria-label="Approval needed" data-testid="approval-banner" class="@container mb-2 flex min-h-0 min-w-0 max-w-full flex-col overflow-hidden rounded-lg border border-border bg-surface-recessed text-xs text-muted-foreground">
        <div class="flex min-h-9 shrink-0 items-center gap-2 pl-3 pr-1.5 border-b border-border-hairline py-1.5">
          <button type="button" aria-expanded="true" aria-label="Approval needed">Approval needed</button>
          <button type="button" aria-expanded="true" aria-label="Hide details">v</button>
        </div>
        <div class="px-3 pb-3 pt-2.5">
          <h3 class="min-w-0 text-xs font-medium text-foreground">Run npm test</h3>
          <div class="mt-3 flex flex-wrap items-center gap-2">
            <button type="button">Deny</button><button type="button">Allow for session</button><button type="button">Allow once</button>
          </div>
        </div>
      </section>
    </div>
    <div data-follow-up-composer-anchor>
      <div data-follow-up-composer data-follow-up-composer-expanded class="relative z-20">
        <div data-composer-box class="w-full">
          <form data-promptbox class="group/promptbox relative w-full rounded-xl border border-border bg-background shadow-lift">
            <div contenteditable="true" role="textbox" aria-label="Ask for a follow-up" tabindex="0"></div>
          </form>
        </div>
      </div>
    </div>
  </div>
  <div data-radix-popper-content-wrapper>
    <div role="group" aria-label="Selection actions" data-touch-selection-passthrough class="rounded-md border bg-popover p-0.5 shadow-md">
      <div class="flex items-center"><button type="button" class="rounded px-1.5 py-0.5 text-xs">Add to chat</button></div>
    </div>
  </div>`;

/** A theme's variables, as BB's theme CSS defines them on the root. */
export const THEME_CSS = `:root {
  --radius: 0.5rem; --muted: ivory; --border: gray; --card: white; --secondary: whitesmoke;
  --input: darkgray; --ring: black; --shadow-xs: 0 2px 0 0 silver; --shadow-lift: 0 4px 12px silver;
  --shadow-md: 0 2px 4px silver; --popover: white; --state-hover: whitesmoke;
  --border-seam: silver; --font-mono: monospace; --muted-foreground: dimgray;
}`;
/** BB's utility classes on the markup above, so a part that is off reads as BB draws it. */
export const BB_UTILITIES_CSS = `
  .mb-2 { margin-bottom: 0.5rem; }
  .border { border-width: 1px; border-style: solid; }
  .border-border { border-color: gray; }
  .border-border-seam { border-color: silver; }
  .bg-background { background-color: white; }
  .bg-surface-recessed { background-color: lavender; }
  .shadow-lift { box-shadow: 0 4px 12px silver; }
  .rounded-lg { border-radius: 0.5rem; }
  .rounded-xl { border-radius: 0.75rem; }
  .px-4 { padding-left: 1rem; padding-right: 1rem; }
  .rounded-md { border-radius: 0.375rem; }
  .rounded { border-radius: 0.25rem; }
  .shadow-md { box-shadow: 0 1px 3px silver; }
  .px-0 { padding-left: 0px; padding-right: 0px; }
  .px-2 { padding-left: 0.5rem; padding-right: 0.5rem; }
  .opacity-40 { opacity: 0.4; }
  .opacity-70 { opacity: 0.7; }
  svg { display: block; }
`;

export const INLINE_CODE = "[data-message-column] [data-markdown-preview] p > code";
export const BLOCK_CODE = "[data-message-column] [data-markdown-preview] pre > code";
export const PLAN_CODE = '[data-testid="plan-review-request"] p > code';
export const FILE_CODE = ".file-preview p > code";
export const CHAT_ROOT = ":root[data-gnx-chat]";
export const BANNER_STACK = "[data-app-composer] > div.grid";
export const SECOND_BANNER = `${BANNER_STACK} > section + section`;
export const APPROVAL_CARD = `${BANNER_STACK} > section[data-testid="approval-banner"]`;
export const PROMPT_BOX = "[data-app-composer] form[data-promptbox]";
export const USER_BUBBLE = '[data-timeline-row-id="row-3"] .rounded-xl';
export const MESSAGE_ACTION = '[data-timeline-row-id="row-1"] button[aria-label="Copy message"]';
export const SELECTION_PILL = '[role="group"][aria-label="Selection actions"]';
export const SELECTION_BUTTON = `${SELECTION_PILL} button`;
const row = (id: string) => `[data-timeline-row-id="${id}"]`;
/** A step's own header, past any nested rows in its body. */
const header = (id: string) => `${row(id)} > div > div:first-child > button`;
export const COMMAND_STEP = header(WORK_IDS.c1);
export const READ_STEP = `${row(WORK_IDS.read)} > div > div`;
export const COMMAND_LABEL = `${header(WORK_IDS.c1)} span[title] > span + span`;
export const AGENT_LABEL = `${header(WORK_IDS.task)} span[title] > span + span`;
/** What BB dims on a finished step: a button's content, a line step's box. */
export const COMMAND_FADE = `${header(WORK_IDS.c1)} > span > span`;
export const READ_FADE = `${row(WORK_IDS.read)} > div`;
export const AGENT_READ_FADE = `${row(WORK_IDS.k2)} > div`;
/** Inside the agent: BB's "Listed files in features" (a description) and "Read styles.ts" (a file). */
export const AGENT_LIST_LABEL = `${row(WORK_IDS.k1)} span[title] > span + span`;
export const AGENT_READ_LABEL = `${row(WORK_IDS.k2)} span[title] > span + span`;
export const RUNNING_ELAPSED = `${header(WORK_IDS.c2)} span[title] > span:last-child`;
export const SUMMARY_STEPS = `${row(WORK_IDS.summary)} > div > div.grid > div > div > [data-timeline-row-list="bundle"]`;
/** A summary inside a delegated agent: its list sits in a scroll box. */
export const AGENT_SUMMARY_STEPS = '[data-detail-scroll="summary"] [data-timeline-row-list="bundle"]';
export const RUNNING_ICON = `${header(WORK_IDS.c2)} > span > span > [data-icon]`;
export const DONE_ICON = `${header(WORK_IDS.c1)} > span > span > [data-icon]`;
export const UNREAD_DIVIDER = '[data-timeline-window-key="divider:unread"]';
export const UNREAD_HEADER = `${row(WORK_IDS.summary)} > div > div:first-child`;
export const AGENT_STEPS = '[data-timeline-row-list="nested"]';

/** The code chip's inset hairline, as the rule draws it with the theme above. */
const RING = "inset 0 0 0 1px gray";
/** The merged banner card's ring and corner. */
const CARD_RING = "0 0 0 1px gray";
const CARD_CORNER = "calc(0.5rem + 2px)";
/** The prompt box: BB's lift with a ledge under it, and BB's lift alone. */
const PROMPT_SHADOW = "0 4px 12px silver, 0 2px 0 0 silver";
const BB_PROMPT_SHADOW = "0 4px 12px silver";
/** BB's recessed fill and seam on the utilities above, as jsdom reads a plain colour. */
const BB_RECESSED = "rgb(230, 230, 250)";
const BB_SEAM = "rgb(192, 192, 192)";
/** Our rule's transparent edge, as jsdom reads it. */
const CLEAR = "rgba(0, 0, 0, 0)";
/** An approval card on its own: a hairline ring with the same ledge. */
const APPROVAL_RING = "0 0 0 1px gray, 0 2px 0 0 silver";
/** The selection pill's ring and shadow, and BB's shadow on it. */
const PILL_SHADOW = "0 0 0 1px gray, 0 2px 4px silver";
const BB_PILL_SHADOW = "0 1px 3px silver";
/** A message action's hover corner. */
const ACTION_CORNER = "calc(0.5rem - 2px)";
/** A tool chip's inset hairline, a step's inner room and BB's (its `px-0`), and a summary's tree line. */
const CHIP_RING = "inset 0 0 0 1px gray";
const STEP_ROOM = "0.1875rem";
const BB_STEP_ROOM = "0px";
const TREE_LINE = "inset 1px 0 0 silver";
/** BB's icon: Tailwind's preflight, which BB ships, makes every svg a block. */
const BB_ICON_DISPLAY = "block";
/** jsdom's reading of a property no rule sets. */
const UNSET = "";
/** BB's dimming of a finished step, and the lift the header parts give it. */
const BB_FADE = "0.4";
const BB_DETAIL_FADE = "0.7";
const LIFTED = "1";

/**
 * The real overlay (ChatSync and its marker controller) over the host's RPC,
 * with a theme's variables and a message as BB renders it.
 */
export async function renderChat(host: SettingsHost): Promise<SurfaceMount> {
  const theme = document.createElement("style");
  theme.textContent = `${THEME_CSS}\n${BB_UTILITIES_CSS}`;
  document.head.append(theme);
  const page = document.createElement("div");
  page.innerHTML = `${MESSAGE_MARKUP}${unreadDivider("unread")}${WORK_MARKUP}`;
  document.body.append(page);

  const app = await loadPluginApp(() => import("../../app"));
  const sync = app.appOverlays.find((registration) => registration.id === "chat-sync")!;
  const rpc = Object.fromEntries(
    host.harness.registrations.rpcMethods.map((method) => [method, (input: unknown) => host.harness.behavior.callRpc(method, input)]),
  );
  const slot = renderSlot(sync, {}, { rpc: rpc as never });
  const settings = ((await call(host, "get")) as ChatSnapshot).settings;
  await waitFor(() => {
    if (document.documentElement.hasAttribute("data-gnx-chat") !== activeParts(settings).length > 0) {
      throw new Error("the chat overlay has not applied the settings");
    }
  });

  return {
    update: realtimeBridge(host, slot),
    dispose: async () => {
      await act(async () => slot.lifecycle.unmount());
      page.remove();
      theme.remove();
    },
  };
}

export const chatFixture = defineSettingsFixture({
  group: chatSettings,
  samples: {
    enabled: false,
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
  },
  read: async (host) => ((await call(host, "get")) as ChatSnapshot).settings,
  readCli: async (host) => {
    const result = await host.harness.behavior.runCli(["chat", "status", "--json"]);
    return (JSON.parse(result.stdout) as { settings: ChatSnapshot["settings"] }).settings;
  },
  apply: async (host, patch) => {
    await call(host, "updateSettings", patch);
  },
  surface: {
    render: renderChat,
    readings: {
      // chat parts in threads
      enabled: [
        { consumer: CHAT_ROOT, read: { present: true }, atDefault: true, atSample: false },
        { consumer: PROMPT_BOX, read: { css: "box-shadow" }, atDefault: PROMPT_SHADOW, atSample: BB_PROMPT_SHADOW },
        { consumer: BANNER_STACK, read: { css: "box-shadow" }, atDefault: CARD_RING, atSample: UNSET },
        { consumer: APPROVAL_CARD, read: { css: "background-color" }, atDefault: "white", atSample: BB_RECESSED },
        { consumer: USER_BUBBLE, read: { css: "background-color" }, atDefault: "whitesmoke", atSample: BB_RECESSED },
        { consumer: INLINE_CODE, read: { css: "box-shadow" }, atDefault: RING, atSample: UNSET },
        { consumer: MESSAGE_ACTION, read: { css: "border-radius" }, atDefault: ACTION_CORNER, atSample: UNSET },
        { consumer: SELECTION_PILL, read: { css: "box-shadow" }, atDefault: PILL_SHADOW, atSample: BB_PILL_SHADOW },
        { consumer: COMMAND_STEP, read: { css: "padding-left" }, atDefault: STEP_ROOM, atSample: BB_STEP_ROOM },
        { consumer: SUMMARY_STEPS, read: { css: "box-shadow" }, atDefault: TREE_LINE, atSample: UNSET },
        { consumer: COMMAND_LABEL, read: { css: "box-shadow" }, atDefault: CHIP_RING, atSample: UNSET },
        { consumer: COMMAND_FADE, read: { css: "opacity" }, atDefault: LIFTED, atSample: BB_FADE },
        { consumer: READ_FADE, read: { css: "opacity" }, atDefault: LIFTED, atSample: BB_FADE },
        { consumer: COMMAND_LABEL, read: { css: "opacity" }, atDefault: LIFTED, atSample: BB_DETAIL_FADE },
        { consumer: RUNNING_ICON, read: { css: "display" }, atDefault: "none", atSample: BB_ICON_DISPLAY },
        { consumer: UNREAD_DIVIDER, read: { css: "overflow" }, atDefault: "hidden", atSample: UNSET },
      ],
      // prompt box
      promptBar: [
        { consumer: PROMPT_BOX, read: { css: "box-shadow" }, atDefault: PROMPT_SHADOW, atSample: BB_PROMPT_SHADOW },
        { consumer: USER_BUBBLE, read: { css: "background-color" }, atDefault: "whitesmoke", atSample: "whitesmoke" },
      ],
      // banner stack above the message box
      mergedBanners: [
        { consumer: BANNER_STACK, read: { css: "box-shadow" }, atDefault: CARD_RING, atSample: UNSET },
        { consumer: BANNER_STACK, read: { css: "border-radius" }, atDefault: CARD_CORNER, atSample: UNSET },
        // BB spaces an approval card below with a margin; in the card it would show as a strip.
        { consumer: APPROVAL_CARD, read: { css: "margin-bottom" }, atDefault: "0px", atSample: "0.5rem" },
        // Out of the merged card, the approval card draws its own ring and corner.
        { consumer: APPROVAL_CARD, read: { css: "box-shadow" }, atDefault: "none", atSample: APPROVAL_RING },
        { consumer: APPROVAL_CARD, read: { css: "border-radius" }, atDefault: "0px", atSample: CARD_CORNER },
        { consumer: INLINE_CODE, read: { css: "box-shadow" }, atDefault: RING, atSample: RING },
      ],
      // approval and question cards
      approvalCard: [
        { consumer: APPROVAL_CARD, read: { css: "background-color" }, atDefault: "white", atSample: BB_RECESSED },
        { consumer: BANNER_STACK, read: { css: "box-shadow" }, atDefault: CARD_RING, atSample: CARD_RING },
      ],
      // user messages
      userBubbles: [
        { consumer: USER_BUBBLE, read: { css: "background-color" }, atDefault: "whitesmoke", atSample: BB_RECESSED },
        { consumer: USER_BUBBLE, read: { css: "border-top-color" }, atDefault: CLEAR, atSample: BB_SEAM },
        { consumer: USER_BUBBLE, read: { css: "padding-left" }, atDefault: "0.875rem", atSample: "1rem" },
        { consumer: PROMPT_BOX, read: { css: "box-shadow" }, atDefault: PROMPT_SHADOW, atSample: PROMPT_SHADOW },
      ],
      // inline code in messages
      codeChips: [
        { consumer: INLINE_CODE, read: { css: "box-shadow" }, atDefault: RING, atSample: UNSET },
        { consumer: BLOCK_CODE, read: { css: "box-shadow" }, atDefault: UNSET, atSample: UNSET },
        { consumer: PLAN_CODE, read: { css: "box-shadow" }, atDefault: UNSET, atSample: UNSET },
        { consumer: FILE_CODE, read: { css: "box-shadow" }, atDefault: UNSET, atSample: UNSET },
      ],
      // message actions
      messageActions: [
        { consumer: MESSAGE_ACTION, read: { css: "border-radius" }, atDefault: ACTION_CORNER, atSample: UNSET },
        { consumer: SELECTION_PILL, read: { css: "box-shadow" }, atDefault: PILL_SHADOW, atSample: PILL_SHADOW },
      ],
      // text selection menu
      selectionPill: [
        { consumer: SELECTION_PILL, read: { css: "box-shadow" }, atDefault: PILL_SHADOW, atSample: BB_PILL_SHADOW },
        { consumer: SELECTION_PILL, read: { css: "border-radius" }, atDefault: "9999px", atSample: "0.375rem" },
        { consumer: SELECTION_BUTTON, read: { css: "border-radius" }, atDefault: "9999px", atSample: "0.25rem" },
        { consumer: MESSAGE_ACTION, read: { css: "border-radius" }, atDefault: ACTION_CORNER, atSample: ACTION_CORNER },
      ],
      // work steps
      workRows: [
        { consumer: COMMAND_STEP, read: { css: "padding-left" }, atDefault: STEP_ROOM, atSample: BB_STEP_ROOM },
        // A file read has no button, but its line is a step too.
        { consumer: READ_STEP, read: { css: "padding-left" }, atDefault: STEP_ROOM, atSample: BB_STEP_ROOM },
        { consumer: COMMAND_STEP, read: { css: "padding-right" }, atDefault: STEP_ROOM, atSample: BB_STEP_ROOM },
        { consumer: COMMAND_LABEL, read: { css: "box-shadow" }, atDefault: CHIP_RING, atSample: CHIP_RING },
        // Step labels and the chips lift BB's fade too, so it stays lifted.
        { consumer: COMMAND_FADE, read: { css: "opacity" }, atDefault: LIFTED, atSample: LIFTED },
      ],
      // nested connectors
      treeLines: [
        { consumer: SUMMARY_STEPS, read: { css: "box-shadow" }, atDefault: TREE_LINE, atSample: UNSET },
        { consumer: AGENT_SUMMARY_STEPS, read: { css: "box-shadow" }, atDefault: TREE_LINE, atSample: UNSET },
        // A delegated agent's steps keep BB's own line, and get no second one.
        { consumer: AGENT_STEPS, read: { css: "box-shadow" }, atDefault: UNSET, atSample: UNSET },
        { consumer: COMMAND_STEP, read: { css: "padding-left" }, atDefault: STEP_ROOM, atSample: STEP_ROOM },
        // A connector does not restyle a header, so it does not lift the fade (./app.test.tsx turns the others off).
        { consumer: COMMAND_FADE, read: { css: "opacity" }, atDefault: LIFTED, atSample: LIFTED },
      ],
      // step labels: jsdom computes no inherited font, so this reads the
      // part's token; ./app.test.tsx and the live check read the font itself.
      monoLabels: [
        { consumer: `${CHAT_ROOT}[data-gnx-chat~="monoLabels"]`, read: { present: true }, atDefault: true, atSample: false },
        { consumer: COMMAND_LABEL, read: { css: "box-shadow" }, atDefault: CHIP_RING, atSample: CHIP_RING },
        { consumer: READ_FADE, read: { css: "opacity" }, atDefault: LIFTED, atSample: LIFTED },
      ],
      // tool call row: the sample is plain, BB's own text
      toolChips: [
        { consumer: COMMAND_LABEL, read: { css: "box-shadow" }, atDefault: CHIP_RING, atSample: UNSET },
        { consumer: AGENT_LABEL, read: { css: "box-shadow" }, atDefault: CHIP_RING, atSample: UNSET },
        // Only the detail is a chip: never the verb or a running step's elapsed time.
        { consumer: RUNNING_ELAPSED, read: { css: "box-shadow" }, atDefault: UNSET, atSample: UNSET },
        { consumer: SUMMARY_STEPS, read: { css: "box-shadow" }, atDefault: TREE_LINE, atSample: TREE_LINE },
        { consumer: COMMAND_FADE, read: { css: "opacity" }, atDefault: LIFTED, atSample: LIFTED },
      ],
      // running step icon: the sample is BB's own icon. jsdom computes no
      // pseudo-element, so the loader itself is read by ./styles.test.ts and
      // the live check; here, BB's icon goes only on a running step.
      loader: [
        { consumer: RUNNING_ICON, read: { css: "display" }, atDefault: "none", atSample: BB_ICON_DISPLAY },
        { consumer: DONE_ICON, read: { css: "display" }, atDefault: BB_ICON_DISPLAY, atSample: BB_ICON_DISPLAY },
        { consumer: `${CHAT_ROOT}[data-gnx-chat-loader="drive"]`, read: { present: true }, atDefault: true, atSample: false },
      ],
      // running step text: the band runs only without reduced motion, which
      // jsdom does not match, so this reads the part's token; ./styles.test.ts
      // reads the rule and the live check the motion.
      shimmer: [
        { consumer: `${CHAT_ROOT}[data-gnx-chat~="shimmer"]`, read: { present: true }, atDefault: true, atSample: false },
        { consumer: RUNNING_ICON, read: { css: "display" }, atDefault: "none", atSample: "none" },
      ],
      // unread divider before a step: jsdom computes its own size, margin
      // and display when no rule sets them, so these read the fold's overflow
      // and the header's gap; ./styles.test.ts reads the rest of the rules.
      unreadMarker: [
        { consumer: UNREAD_DIVIDER, read: { css: "overflow" }, atDefault: "hidden", atSample: UNSET },
        { consumer: UNREAD_HEADER, read: { css: "gap" }, atDefault: "0.375rem", atSample: UNSET },
        { consumer: RUNNING_ICON, read: { css: "display" }, atDefault: "none", atSample: "none" },
      ],
    },
  },
});
