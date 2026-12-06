// Test-only: the chat settings round-trip fixture and its surface table.
import { act, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { defineSettingsFixture, realtimeBridge, type SettingsHost, type SurfaceMount } from "../contract/round-trip";
import { chatSettings, type ChatSnapshot } from "./model";

const call = (host: SettingsHost, method: string, input?: unknown) => host.harness.behavior.callRpc(`chat.${method}`, input);

/**
 * A message as BB 0.51 renders it (inline code in a paragraph, and a code
 * block), and the same snippet in a plan-review card and a file preview,
 * which BB draws with the same markdown renderer outside any message.
 */
export const MESSAGE_MARKUP = `
  <div data-timeline-row-id="row-1">
    <div data-message-column>
      <div data-markdown-preview>
        <p>Run <code class="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-xs">npm test</code> first.</p>
        <pre class="bb-code-highlight"><code class="font-mono text-xs language-ts">const a = 1;</code></pre>
      </div>
    </div>
  </div>
  <div data-timeline-row-id="row-2">
    <div data-testid="plan-review-request" class="overflow-hidden rounded-lg border border-border bg-card">
      <div class="overflow-auto px-3 py-2"><div data-markdown-preview class="text-xs"><p>Run <code>npm test</code> first.</p></div></div>
    </div>
  </div>
  <div class="file-preview"><div data-markdown-preview><p>Run <code>npm test</code> first.</p></div></div>`;

/** A theme's variables, as BB's theme CSS defines them on the root. */
export const THEME_CSS = ":root { --radius: 0.5rem; --muted: ivory; --border: gray; }";

export const INLINE_CODE = "[data-message-column] [data-markdown-preview] p > code";
export const BLOCK_CODE = "[data-message-column] [data-markdown-preview] pre > code";
export const PLAN_CODE = '[data-testid="plan-review-request"] p > code';
export const FILE_CODE = ".file-preview p > code";
export const CHAT_ROOT = ":root[data-gnx-chat]";

/** The code chip's inset hairline, as the rule draws it with the theme above. */
const RING = "inset 0 0 0 1px gray";
/** jsdom's reading of a property no rule sets. */
const UNSET = "";

/**
 * The real overlay (ChatSync and its marker controller) over the host's RPC,
 * with a theme's variables and a message as BB renders it.
 */
export async function renderChat(host: SettingsHost): Promise<SurfaceMount> {
  const theme = document.createElement("style");
  theme.textContent = THEME_CSS;
  document.head.append(theme);
  const page = document.createElement("div");
  page.innerHTML = MESSAGE_MARKUP;
  document.body.append(page);

  const app = await loadPluginApp(() => import("../../app"));
  const sync = app.appOverlays.find((registration) => registration.id === "chat-sync")!;
  const rpc = Object.fromEntries(
    host.harness.registrations.rpcMethods.map((method) => [method, (input: unknown) => host.harness.behavior.callRpc(method, input)]),
  );
  const slot = renderSlot(sync, {}, { rpc: rpc as never });
  const settings = ((await call(host, "get")) as ChatSnapshot).settings;
  await waitFor(() => {
    if (document.documentElement.hasAttribute("data-gnx-chat") !== settings.enabled) {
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
  samples: { enabled: false, codeChips: false },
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
        { consumer: INLINE_CODE, read: { css: "box-shadow" }, atDefault: RING, atSample: UNSET },
      ],
      // inline code in messages
      codeChips: [
        { consumer: INLINE_CODE, read: { css: "box-shadow" }, atDefault: RING, atSample: UNSET },
        { consumer: BLOCK_CODE, read: { css: "box-shadow" }, atDefault: UNSET, atSample: UNSET },
        { consumer: PLAN_CODE, read: { css: "box-shadow" }, atDefault: UNSET, atSample: UNSET },
        { consumer: FILE_CODE, read: { css: "box-shadow" }, atDefault: UNSET, atSample: UNSET },
      ],
    },
  },
});
