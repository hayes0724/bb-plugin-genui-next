// The root commands, `bb genui-next status` and `bb genui-next reset`, through
// the whole plugin on a fake host.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../../server";
import { decodeToken } from "../shared/preview-token";
import { APPEARANCE_CHANGED_CHANNEL, type AppearanceSnapshot } from "./model";
import { appearanceFamilies, appearancePaths } from "./paths";
import type { ResetReply } from "./reset";
import { rootStatus, type RootStatus } from "./root-status";
import { openAppearanceStore } from "./server";

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

async function load(): Promise<Host> {
  const host = createFakePluginHost({ pluginId: "genui-next" });
  hosts.push(host);
  await plugin(host.bb);
  return host;
}

const run = async (host: Host, ...argv: string[]) => {
  const result = await host.harness.behavior.runCli(argv);
  return { exitCode: result.exitCode, stdout: result.stdout };
};
const json = async <T>(host: Host, ...argv: string[]): Promise<T> => {
  const result = await run(host, ...argv, "--json");
  expect(result.exitCode, argv.join(" ")).toBe(0);
  return JSON.parse(result.stdout) as T;
};

describe("bb genui-next status", () => {
  it("holds each feature's own status answer, read at one appearance revision; the text has each feature's own text", async () => {
    const host = await load();
    await run(host, "background", "set", "glass", "0.3");
    const root = await json<RootStatus>(host, "status");
    expect(Object.keys(root.features)).toEqual(["background", "chat", "fonts", "genui", "theme"]);
    for (const feature of ["background", "chat", "fonts"]) {
      expect(root.features[feature], feature).toEqual(await json(host, feature, "status"));
    }
    // genui and theme carry service memory (timestamps, the last run), so their stable parts are compared.
    expect(root.features.theme).toMatchObject({ revision: root.revision, epoch: root.epoch });
    expect(root.features.genui).toBeTypeOf("object");
    expect(root).toMatchObject({ coherent: true, revision: expect.any(Number), seq: expect.any(Number), epoch: expect.any(String) });

    const text = (await run(host, "status")).stdout;
    expect(text).toMatch(/^GenUI Next: appearance revision \d+, seq \d+/);
    expect(text).toContain(`background:\n  ${(await run(host, "background", "status")).stdout.split("\n")[0]}`);
    expect(text).toContain("theme:\n  Theme: ");
  });
});

describe("rootStatus's one-revision rule", () => {
  /** A head whose seq moves while b's status is read, during the first `times` rounds. */
  function scene(times: number) {
    let seq = 1;
    let reads = 0;
    const store = { read: () => ({ epoch: "e", seq, revision: seq }) } as never;
    const commands = {
      "a status": { summary: "", run: async () => ({ exitCode: 0, stdout: JSON.stringify({ read: (reads += 1) }) }) },
      "b status": {
        summary: "",
        run: async () => {
          if (reads <= times) seq += 1;
          return { exitCode: 0, stdout: "{}" };
        },
      },
      "b set": { summary: "", run: async () => ({ exitCode: 0, stdout: "not a status" }) },
    } as never;
    return { store, commands };
  }

  it("reads every part again when a commit lands in between, up to three times; then says it is not coherent", async () => {
    const twice = scene(2);
    const settled = await rootStatus(twice.store, twice.commands, true, {} as never);
    expect(settled.status).toMatchObject({ coherent: true, seq: 3, features: { a: { read: 3 }, b: {} } });
    const always = scene(99);
    const moving = await rootStatus(always.store, always.commands, true, {} as never);
    expect(moving.status).toMatchObject({ coherent: false, features: { a: { read: 3 } } });
    expect(moving.text).toContain("(it changed while this was read)");
  });

  it("keeps a feature whose status refuses as { error }, and still answers", async () => {
    const commands = {
      "a status": { summary: "", run: async () => { throw Object.assign(new Error("not ready"), { code: "unavailable" }); } },
    } as never;
    const result = await rootStatus({ read: () => ({ epoch: "e", seq: 1, revision: 1 }) } as never, commands, true, {} as never);
    expect(result.status.features).toEqual({ a: { error: { code: "unavailable", message: "not ready" } } });
  });
});

describe("what the full reset clears, declared per path (R2)", () => {
  it("names every appearance path's and family's reset class: generative UI's selection is kept, everything else cleared", () => {
    const classes = Object.fromEntries([
      ...appearancePaths.map((spec) => [spec.path, spec.reset ?? "clear"]),
      ...appearanceFamilies.map((family) => [`${family.prefix}<id>`, family.reset ?? "clear"]),
    ]);
    const kept = ["genui.libraries", "genui.components.<id>", "genui.bindings.<id>"];
    expect(Object.entries(classes).filter(([, reset]) => reset === "keep").map(([path]) => path)).toEqual(kept);
    expect(Object.keys(classes).sort()).toEqual(
      [
        ...["enabled", "scope", "halfOnNewThread", "opacity", "glass", "fit", "pauseOnBlur", "media"].map((key) => `background.${key}`),
        ...["enabled", "promptBar", "mergedBanners", "approvalCard", "userBubbles", "codeChips", "messageActions", "selectionPill", "workRows", "treeLines", "monoLabels", "toolChips", "loader", "shimmer", "unreadMarker"].map((key) => `chat.${key}`),
        ...["enabled", "sans", "mono", "terminal", "library"].map((key) => `fonts.${key}`),
        ...["density", "radius", "surface", "border", "accent"].map((key) => `genui.style.${key}`),
        "genui.componentStyle.<id>",
        ...kept,
      ].sort(),
    );
  });
});

describe("bb genui-next reset", () => {
  const MEDIA = "a".repeat(24);
  /** A person's own settings under BB's Default palette: glass, the loader, a library entry chosen, and Interactive turned off. */
  async function personalised(): Promise<Host> {
    const host = await load();
    host.bb.storage
      .database()
      .prepare(
        `INSERT INTO background_media (id, name, kind, mime, size, bytes, source, source_url, created_at, content_hash)
         VALUES (?, 'mine', 'image', 'image/png', 1, x'00', 'upload', NULL, 1, 'sha256:mine')`,
      )
      .run(MEDIA);
    for (const argv of [
      ["background", "set", "glass", "0.3"],
      ["chat", "set", "loader", "bb"],
      ["background", "use", MEDIA],
      ["genui", "library", "disable", "interactive"],
    ]) {
      expect((await run(host, ...argv)).exitCode, argv.join(" ")).toBe(0);
    }
    return host;
  }
  const head = (host: Host) => host.harness.behavior.callRpc("appearance.get", null) as Promise<AppearanceSnapshot>;

  it("previews by default: each setting now and after, what it keeps, and a token; nothing is written", async () => {
    const host = await personalised();
    const before = await head(host);
    const preview = await json<ResetReply & { token: string }>(host, "reset");
    expect(preview).toMatchObject({ applied: false, changed: false, revision: { before: before.revision, after: before.revision }, kept: ["genui.libraries"], unknown: [] });
    expect(preview.clear).toEqual(["background.glass", "background.media", "chat.loader"]);
    expect(preview.changes).toEqual([
      { path: "background.glass", from: { value: 0.3, source: "base" }, to: { value: 0, source: "default" } },
      { path: "background.media", from: { value: MEDIA, source: "base" }, to: { value: null, source: "default" } },
      { path: "chat.loader", from: { value: "bb", source: "base" }, to: { value: "drive", source: "default" } },
    ]);
    expect(preview.note).toContain("factory default");
    expect(decodeToken(preview.token, "reset")).toMatchObject({ basis: { epoch: before.epoch, revision: before.revision }, digest: preview.digest });
    expect(await head(host)).toEqual(before);

    const text = (await run(host, "reset")).stdout;
    expect(text).toContain("Nothing was changed.");
    expect(text).toContain("  background.glass: 0.3 (base) -> 0 (default)");
    expect(text).toContain("Kept (your generative UI libraries, components and bindings): genui.libraries");
    expect(text).toMatch(/To apply exactly this: --expect [A-Za-z0-9_-]+/);
  });

  it("--expect TOKEN applies exactly that preview: the cleared settings resolve to their defaults, the selection and the library stay, one revision, signalled", async () => {
    const host = await personalised();
    const preview = await json<ResetReply & { token: string }>(host, "reset");
    const signalled = host.harness.inspection.realtimeSignals.filter((signal) => signal.channel === APPEARANCE_CHANGED_CHANNEL).length;
    const applied = await json<ResetReply>(host, "reset", "--expect", preview.token);
    expect(applied).toMatchObject({ applied: true, changed: true, clear: preview.clear, changes: preview.changes, revision: { before: preview.revision.before, after: preview.revision.before + 1 } });
    const after = await head(host);
    expect(after.layers.base).toEqual({ "genui.libraries": ["core"] });
    expect(after.values).toMatchObject({ "background.glass": 0, "chat.loader": "drive", "background.media": null, "genui.libraries": ["core"] });
    // The full reset retires edits like a switch: activation_rev moves to its revision.
    expect(after.activationRev).toBe(after.revision);
    expect(host.bb.storage.database().prepare("SELECT count(*) FROM background_media").pluck().get()).toBe(1);
    expect(host.harness.inspection.realtimeSignals.filter((signal) => signal.channel === APPEARANCE_CHANGED_CHANNEL)).toHaveLength(signalled + 1);
    const cause = host.bb.storage.database().prepare("SELECT cause FROM appearance_revision WHERE id = ?").pluck().get(after.revision);
    expect(cause).toBe("reset-all");

    // Nothing left to clear: a no-op, no revision.
    const again = await json<ResetReply>(host, "reset", "--yes");
    expect(again).toMatchObject({ applied: true, changed: false, clear: [] });
    expect((await head(host)).revision).toBe(after.revision);
  });

  it("refuses a stale token with the genui write codes: conflict_path for a cleared setting changed since, conflict_effect for a kept one; nothing is written", async () => {
    const host = await personalised();
    const leaf = await json<ResetReply & { token: string }>(host, "reset");
    await run(host, "background", "set", "glass", "0.5");
    const refusedLeaf = await run(host, "reset", "--expect", leaf.token, "--json");
    expect(refusedLeaf.exitCode).toBe(1);
    expect(JSON.parse(refusedLeaf.stdout)).toMatchObject({ ok: false, error: { code: "conflict_path", message: expect.stringContaining("background.glass") } });

    const effect = await json<ResetReply & { token: string }>(host, "reset");
    await run(host, "genui", "library", "enable", "interactive");
    const before = await head(host);
    const refusedEffect = await run(host, "reset", "--expect", effect.token, "--json");
    expect(refusedEffect.exitCode).toBe(1);
    const error = (JSON.parse(refusedEffect.stdout) as { error: { code: string; hint: string } }).error;
    expect(error.code).toBe("conflict_effect");
    expect(error.hint).toMatch(/^To apply this effect instead: --expect [A-Za-z0-9_-]+$/);
    expect(await head(host)).toEqual(before);
    // The token the refusal names applies.
    expect((await json<ResetReply>(host, "reset", "--expect", error.hint.split(" ").at(-1)!)).changed).toBe(true);
  });

  it("refuses a token from another epoch with conflict_epoch; --yes with --expect, and a token that is not one, are usage errors", async () => {
    const host = await personalised();
    const preview = await json<ResetReply & { token: string }>(host, "reset");
    const stale = Buffer.from(JSON.stringify({ ...decodeToken(preview.token, "reset"), basis: { epoch: "another", revision: preview.revision.before } })).toString("base64url");
    const refused = await run(host, "reset", "--expect", stale, "--json");
    expect([refused.exitCode, (JSON.parse(refused.stdout) as { error: { code: string } }).error.code]).toEqual([1, "conflict_epoch"]);
    expect((await run(host, "reset", "--yes", "--expect", preview.token)).exitCode).toBe(2);
    expect((await run(host, "reset", "--expect", "not-a-token")).exitCode).toBe(2);
    const foreign = Buffer.from(JSON.stringify({ ...decodeToken(preview.token, "reset"), kind: "selection" })).toString("base64url");
    expect(JSON.parse((await run(host, "reset", "--expect", foreign, "--json")).stdout)).toMatchObject({ error: { code: "usage", hint: "Run `bb genui-next reset` to get one." } });
  });

  it("appearance.resetPreview and appearance.reset answer as the CLI does, and refuse a stale digest as a conflict", async () => {
    const host = await personalised();
    const rpcPreview = (await host.harness.behavior.callRpc("appearance.resetPreview", null)) as ResetReply;
    const { token: _token, ...cliPreview } = await json<ResetReply & { token: string }>(host, "reset");
    expect(rpcPreview).toEqual(cliPreview);
    const expected = { epoch: rpcPreview.epoch, revision: rpcPreview.revision.before };
    await expect(host.harness.behavior.callRpc("appearance.reset", { expected, digest: "0".repeat(64) })).rejects.toThrow(/changed since the preview \(effect\)/);
    const applied = (await host.harness.behavior.callRpc("appearance.reset", { expected, digest: rpcPreview.digest })) as ResetReply;
    expect(applied).toMatchObject({ applied: true, changed: true, clear: rpcPreview.clear });
  });

  it("clears a stored entry no setting knows, without a spec lookup, and lists it", async () => {
    const host = await load();
    const db = host.bb.storage.database();
    const id = db.prepare("SELECT revision_id FROM appearance_head WHERE id = 1").pluck().get() as number;
    db.prepare("UPDATE appearance_revision SET base = json_set(base, '$.\"legacy.removed\"', 1) WHERE id = ?").run(id);
    const preview = await json<ResetReply>(host, "reset");
    expect(preview).toMatchObject({ clear: ["legacy.removed"], unknown: ["legacy.removed"], changes: [] });
    expect((await json<ResetReply>(host, "reset", "--yes")).changed).toBe(true);
    expect(openAppearanceStore(host.bb).read().layers.base).toEqual({});
  });
});
