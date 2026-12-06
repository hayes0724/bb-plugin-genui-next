// The adapters over the appearance store, through the whole plugin on a fake
// host: every entry point writes one revision, every reader agrees on it, and
// clients are told after the commit.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../../server";
import { DEFAULT_SETTINGS, type Snapshot } from "../background/model";
import { mp4, png } from "../background/test-helpers";
import { assetIdentity } from "../contract/digest";
import { APPEARANCE_CHANGED_CHANNEL, type AppearanceSnapshot } from "./model";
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

const background = <T = Snapshot>(host: Host, method: string, input: unknown = null) =>
  host.harness.behavior.callRpc(`background.${method}`, input) as Promise<T>;
const appearance = (host: Host) => host.harness.behavior.callRpc("appearance.get", null) as Promise<AppearanceSnapshot>;
const cli = async (host: Host, ...argv: string[]) => {
  const result = await host.harness.behavior.runCli(argv);
  expect(result.exitCode, `${argv.join(" ")}: ${result.stderr ?? ""}`).toBe(0);
  return result.stdout;
};

/** Adds a media entry through the chunked upload; it becomes the selection. */
async function upload(host: Host, name: string, bytes = mp4(300)): Promise<Snapshot> {
  const { uploadId } = await background<{ uploadId: string }>(host, "beginUpload", { name, mime: "", size: bytes.length });
  await background(host, "appendChunk", { uploadId, index: 0, base64: bytes.toString("base64") });
  return background(host, "finishUpload", { uploadId });
}

const signals = (host: Host, channel: string) =>
  host.harness.inspection.realtimeSignals.filter((signal) => signal.channel === channel).map((signal) => signal.payload);

/** What every reader reports, which must agree. */
async function readers(host: Host) {
  const snapshot = await background(host, "get");
  const view = await appearance(host);
  const status = JSON.parse(await cli(host, "background", "status", "--json"));
  return { snapshot, view, status };
}

function expectAgree({ snapshot, view, status }: Awaited<ReturnType<typeof readers>>): void {
  const settings = Object.fromEntries(
    Object.keys(DEFAULT_SETTINGS).map((key) => [key, view.values[`background.${key}`]]),
  );
  expect(snapshot.settings, "background.get vs appearance.get").toEqual(settings);
  expect(status.settings, "CLI status vs appearance.get").toEqual(settings);
  expect(snapshot.activeId, "background.get media").toBe(view.values["background.media"]);
  expect(status.activeId, "CLI status media").toBe(view.values["background.media"]);
  expect({ revision: snapshot.revision, seq: snapshot.seq, epoch: snapshot.epoch }).toEqual({
    revision: view.revision,
    seq: view.seq,
    epoch: view.epoch,
  });
}

describe("appearance adapters", () => {
  it("answers every read with the revision, seq and epoch it was read at", async () => {
    const host = await load();
    const all = await readers(host);
    expect(all.snapshot).toMatchObject({ revision: 1, seq: 1, settings: DEFAULT_SETTINGS, activeId: null });
    expect(typeof all.snapshot.epoch).toBe("string");
    expect(all.view).toMatchObject({ revision: 1, layers: { base: {}, preset: null, edits: {} }, issues: [] });
    expectAgree(all);
  });

  it("agrees across entry points: whatever wrote it, every reader sees the same revision", async () => {
    const host = await load();
    const first = await upload(host, "first");
    const second = await upload(host, "second", png(200));
    const writes: Array<[string, () => Promise<unknown>]> = [
      ["RPC updateSettings", () => background(host, "updateSettings", { opacity: 0.55 })],
      ["CLI set", () => cli(host, "background", "set", "glass", "0.4")],
      ["CLI disable", () => cli(host, "background", "disable")],
      ["RPC setActive", () => background(host, "setActive", { id: first.activeId })],
      ["CLI use", () => cli(host, "background", "use", "second")],
      ["CLI enable", () => cli(host, "background", "enable")],
      ["RPC reset", () => background(host, "reset")],
      ["RPC setActive null", () => background(host, "setActive", { id: null })],
    ];
    let last = (await appearance(host)).revision;
    for (const [label, write] of writes) {
      await write();
      const all = await readers(host);
      expect(all.view.revision, label).toBe(last + 1);
      last = all.view.revision;
      expectAgree(all);
    }
    expect(second.activeId).not.toBe(first.activeId);
  });

  it("writes reset as factory values in the target layer and keeps the selection", async () => {
    const host = await load();
    const added = await upload(host, "clip");
    await background(host, "updateSettings", { opacity: 0.5, fit: "contain" });
    const after = await background(host, "reset");
    expect(after).toMatchObject({ settings: DEFAULT_SETTINGS, activeId: added.activeId });
    const view = await appearance(host);
    expect(view.layers.base).toMatchObject({ "background.opacity": 1, "background.fit": "cover", "background.media": added.activeId });
    expect(view.sources["background.opacity"]).toBe("base");
  });

  describe("checked settings writes", () => {
    it("applies a change based on the current revision and replies with the new one", async () => {
      const host = await load();
      const { epoch, revision } = await background(host, "get");
      const reply = await background(host, "updateSettings", { glass: 0.3, expected: { epoch, revision } });
      expect(reply).toMatchObject({ revision: revision + 1, settings: { glass: 0.3 } });
      expect(reply).not.toHaveProperty("conflict");
    });

    it("replies with a conflict and the current view when the leaf changed after the basis", async () => {
      const host = await load();
      const basis = await background(host, "get");
      await cli(host, "background", "set", "glass", "0.6");
      const before = signals(host, "background:changed").length;
      const reply = await background(host, "updateSettings", {
        glass: 0.2,
        opacity: 0.5,
        expected: { epoch: basis.epoch, revision: basis.revision },
      });
      expect(reply).toMatchObject({
        revision: basis.revision + 1,
        settings: { glass: 0.6, opacity: 1 },
        conflict: { reason: "leaf", conflicts: [{ path: "background.glass", current: 0.6 }] },
      });
      expect(signals(host, "background:changed")).toHaveLength(before);
      expect((await appearance(host)).revision).toBe(basis.revision + 1);
    });

    it("conflicts on every path when the basis is from another server start", async () => {
      const host = await load();
      const basis = await background(host, "get");
      const reply = await background(host, "updateSettings", { glass: 0.2, expected: { epoch: "elsewhere", revision: basis.revision } });
      expect(reply).toMatchObject({ conflict: { reason: "epoch" }, settings: { glass: 0 } });
    });

    it("refuses a basis revision this server never committed", async () => {
      const host = await load();
      const { epoch } = await background(host, "get");
      await expect(background(host, "updateSettings", { glass: 0.2, expected: { epoch, revision: 99 } })).rejects.toMatchObject({
        code: "invalid",
      });
    });

    it("keeps blind writes for callers that send no basis", async () => {
      const host = await load();
      await cli(host, "background", "set", "glass", "0.6");
      expect(await background(host, "updateSettings", { glass: 0.2 })).toMatchObject({ settings: { glass: 0.2 } });
    });
  });

  describe("notification after commit", () => {
    it("publishes { seq, epoch } on both channels after the commit, so a read from the signal sees it", async () => {
      const host = createFakePluginHost({ pluginId: "genui-next" });
      hosts.push(host);
      const seen: Array<{ channel: string; payload: unknown; readSeq: number }> = [];
      const publish = host.bb.realtime.publish.bind(host.bb.realtime);
      const db = host.bb.storage.database();
      host.bb.realtime.publish = ((channel: string, payload: unknown) => {
        const { seq } = db.prepare("SELECT seq FROM appearance_head").get() as { seq: number };
        seen.push({ channel, payload, readSeq: seq });
        return publish(channel, payload);
      }) as typeof host.bb.realtime.publish;
      await plugin(host.bb);

      const reply = await background(host, "updateSettings", { glass: 0.25 });
      expect(seen).toEqual([
        { channel: "background:changed", payload: { seq: reply.seq, epoch: reply.epoch }, readSeq: reply.seq },
        { channel: APPEARANCE_CHANGED_CHANNEL, payload: { seq: reply.seq, epoch: reply.epoch }, readSeq: reply.seq },
      ]);
    });

    it("publishes nothing for a no-op, a conflict or a refusal", async () => {
      const host = await load();
      const basis = await background(host, "get");
      await background(host, "updateSettings", { glass: 0.25 });
      const count = signals(host, "background:changed").length;
      await background(host, "updateSettings", { glass: 0.25 });
      await background(host, "updateSettings", { glass: 0.5, expected: { epoch: basis.epoch, revision: basis.revision } });
      await expect(background(host, "setActive", { id: "0a1b2c3d4e5f60718293a4b5" })).rejects.toMatchObject({ code: "not_found" });
      expect(signals(host, "background:changed")).toHaveLength(count);
      expect(signals(host, APPEARANCE_CHANGED_CHANNEL)).toHaveLength(count);
    });

    it("bumps seq for a rename, without a new revision", async () => {
      const host = await load();
      const added = await upload(host, "clip");
      const renamed = await background(host, "rename", { id: added.activeId, name: "night" });
      expect(renamed).toMatchObject({ revision: added.revision, seq: added.seq + 1 });
      expect(signals(host, "background:changed").at(-1)).toEqual({ seq: renamed.seq, epoch: renamed.epoch });
    });
  });

  it("keeps a removed selection in its layer and shows no background", async () => {
    const host = await load();
    const added = await upload(host, "clip");
    const removed = await background(host, "remove", { id: added.activeId });
    expect(removed).toMatchObject({ activeId: null, revision: added.revision, seq: added.seq + 1 });
    const view = await appearance(host);
    expect(view.layers.base["background.media"]).toBe(added.activeId);
    expect(view.sources["background.media"]).toBe("fallback");
    expect(view.issues).toEqual([
      expect.objectContaining({ path: "background.media", layer: "base", kind: "missing", requested: added.activeId }),
    ]);
    expect(JSON.parse(await cli(host, "background", "status", "--json"))).toMatchObject({ activeId: null, active: null });
  });

  it("carries settings, the selection and the catalog reference in one revision row", async () => {
    const host = await load();
    const added = await upload(host, "clip");
    await background(host, "updateSettings", { opacity: 0.7 });
    const db = host.bb.storage.database();
    const { revision_id: id } = db.prepare("SELECT revision_id FROM appearance_head").get() as { revision_id: number };
    const row = db.prepare("SELECT base, catalog_rev FROM appearance_revision WHERE id = ?").get(id) as {
      base: string;
      catalog_rev: number;
    };
    expect(JSON.parse(row.base)).toMatchObject({ "background.opacity": 0.7, "background.media": added.activeId });
    expect(row.catalog_rev).toBe(1);
    const view = await appearance(host);
    expect(view.values).toMatchObject({ "background.opacity": 0.7, "background.media": added.activeId });
    expect(view.catalogRev).toBe(1);
  });

  describe("a theme's content-addressed clip", () => {
    /** Publishes a preset naming `content`, as a reconciliation run does. */
    function publishContent(host: Host, content: string) {
      const store = openAppearanceStore(host.bb);
      const claim = store.claim("acme:theme");
      const assets = { clip: { source: { file: "./clip.mp4" }, identity: content, outcome: "reused" } };
      const outcome = store.publishPreset({
        ...claim,
        activation: { identity: "acme:theme", supplier: { pluginId: "acme", version: "1.0.0", fingerprint: "1.0.0|" }, assets },
        preset: { "background.media": content },
      });
      expect(outcome.ok).toBe(true);
      return assets;
    }

    it("resolves to the library entry holding the content, and reports each asset's outcome", async () => {
      const host = await load();
      const bytes = mp4(700);
      const added = await upload(host, "clip", bytes);
      await upload(host, "other", png(300));
      const assets = publishContent(host, assetIdentity(bytes));
      const view = await appearance(host);
      expect(view.values["background.media"]).toBe(added.activeId);
      expect(view.sources["background.media"]).toBe("preset");
      expect(view.activation).toMatchObject({ identity: "acme:theme", assets });
      expectAgree(await readers(host));
    });

    it("shows no background once that entry is removed, with the content requested", async () => {
      const host = await load();
      const bytes = mp4(700);
      const added = await upload(host, "clip", bytes);
      publishContent(host, assetIdentity(bytes));
      await background(host, "remove", { id: added.activeId });
      const view = await appearance(host);
      expect(view.values["background.media"]).toBeNull();
      expect(view.issues).toContainEqual(
        expect.objectContaining({ path: "background.media", layer: "preset", kind: "missing", requested: assetIdentity(bytes) }),
      );
      expect((await background(host, "get")).activeId).toBeNull();
      expectAgree(await readers(host));
    });
  });
});
