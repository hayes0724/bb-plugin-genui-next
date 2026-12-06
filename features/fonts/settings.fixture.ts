// Test-only: the fonts settings round-trip fixture and its surface table.
//
// The surface is the real overlay (FontsSync and its controller) over the
// host's RPC, on a page with BB's three font tokens and the utilities that
// use them. Prose and code read their computed font-family. The terminal is
// drawn by xterm, which BB hands the computed --font-terminal of <html>, so
// that token is the terminal's reading.
//
// The overlay changes nothing while every role is BB's, so the switch alone
// would show nothing. As the backdrop's fixture starts with a video, this one
// starts with a code font set (`SEED`), and the switch's reading is the code
// line: the seeded font when on, BB's own when off. The code font's own row
// starts from the same seed.
import { act, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { defineSettingsFixture, realtimeBridge, type SettingsHost, type SurfaceMount } from "../contract/round-trip";
import { fontsSettings, type FontsSnapshot } from "./model";
import { FONTS_ATTRIBUTE } from "./overlay";

const call = (host: SettingsHost, method: string, input: unknown = null) => host.harness.behavior.callRpc(`fonts.${method}`, input);

/** BB's tokens as a palette declares them, and the utilities that use them. */
const THEME_CSS = `
  :root { --font-sans: Inter, sans-serif; --font-mono: ui-monospace, monospace; --font-terminal: Menlo, monospace; }
  .font-sans { font-family: var(--font-sans); }
  .font-mono { font-family: var(--font-mono); }
`;
const PAGE = `<p class="font-sans" data-test-prose>Run the tests.</p><code class="font-mono" data-test-code>npm test</code>`;

export const PROSE = "[data-test-prose]";
export const CODE = "[data-test-code]";
export const ROOT = ":root";

/** The code font the surface starts with. */
const SEED = "Seed Mono";

async function renderFonts(host: SettingsHost): Promise<SurfaceMount> {
  await call(host, "updateSettings", { mono: SEED });
  const theme = document.createElement("style");
  theme.textContent = THEME_CSS;
  document.head.append(theme);
  const page = document.createElement("div");
  page.innerHTML = PAGE;
  document.body.append(page);

  const app = await loadPluginApp(() => import("../../app"));
  const sync = app.appOverlays.find((registration) => registration.id === "fonts-sync")!;
  const rpc = Object.fromEntries(
    host.harness.registrations.rpcMethods.map((method) => [method, (input: unknown) => host.harness.behavior.callRpc(method, input)]),
  );
  const slot = renderSlot(sync, {}, { rpc: rpc as never });
  await waitFor(() => {
    if (document.head.querySelector(`style[${FONTS_ATTRIBUTE}="tokens"]`) === null) throw new Error("the font overlay has not applied a snapshot");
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

// As jsdom computes a custom property: no space after a comma, no priority.
const BB_SANS = "Inter,sans-serif";
const BB_MONO = "ui-monospace,monospace";
const BB_TERMINAL = "Menlo,monospace";
/** A role's family in front of BB's stack, as the overlay's token rule puts it. */
const before = (family: string, stack: string) => `"${family}",${stack}`;

export const fontsFixture = defineSettingsFixture({
  group: fontsSettings,
  samples: { enabled: false, sans: "Georgia", mono: "Courier New", terminal: "Iosevka Term" },
  read: async (host) => ((await call(host, "get")) as FontsSnapshot).settings,
  readCli: async (host) => {
    const result = await host.harness.behavior.runCli(["fonts", "status", "--json"]);
    return (JSON.parse(result.stdout) as FontsSnapshot).settings;
  },
  apply: async (host, patch) => {
    await call(host, "updateSettings", patch);
  },
  surface: {
    render: renderFonts,
    readings: {
      enabled: [{ consumer: CODE, read: { css: "font-family" }, atDefault: before(SEED, BB_MONO), atSample: BB_MONO }],
      sans: [{ consumer: PROSE, read: { css: "font-family" }, atDefault: BB_SANS, atSample: before("Georgia", BB_SANS) }],
      mono: [{ consumer: CODE, read: { css: "font-family" }, atDefault: before(SEED, BB_MONO), atSample: before("Courier New", BB_MONO) }],
      terminal: [{ consumer: ROOT, read: { css: "--font-terminal" }, atDefault: BB_TERMINAL, atSample: before("Iosevka Term", BB_TERMINAL) }],
    },
  },
});
