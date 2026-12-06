// The chat feature's server side through the whole plugin on a fake host: its
// settings live in the appearance store, every entry point reads the same
// revision, and clients hear of a change after it commits.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../../server";
import { APPEARANCE_CHANGED_CHANNEL, type AppearanceSnapshot } from "../appearance/model";
import { CHAT_CHANGED_CHANNEL, DEFAULT_CHAT_SETTINGS, type ChatSnapshot, type ChatUpdateReply } from "./model";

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

const chat = <T = ChatSnapshot>(host: Host, method: string, input: unknown = null) =>
  host.harness.behavior.callRpc(`chat.${method}`, input) as Promise<T>;
const appearance = (host: Host) => host.harness.behavior.callRpc("appearance.get", null) as Promise<AppearanceSnapshot>;
const run = (host: Host, ...argv: string[]) => host.harness.behavior.runCli(["chat", ...argv]);
const cliJson = async (host: Host, ...argv: string[]) => {
  const result = await run(host, ...argv, "--json");
  expect(result.exitCode, `${argv.join(" ")}: ${result.stdout}`).toBe(0);
  return JSON.parse(result.stdout) as { settings: ChatSnapshot["settings"]; parts?: string[] };
};
const signals = (host: Host, channel: string) =>
  host.harness.inspection.realtimeSignals.filter((signal) => signal.channel === channel).map((signal) => signal.payload);

describe("chat server", () => {
  it("starts at the defaults, read alike over RPC, the CLI and the appearance view", async () => {
    const host = await load();
    const snapshot = await chat(host, "get");
    expect(snapshot).toMatchObject({ settings: DEFAULT_CHAT_SETTINGS, revision: 1, seq: 1 });
    expect((await cliJson(host, "status")).settings).toEqual(DEFAULT_CHAT_SETTINGS);
    const view = await appearance(host);
    expect(view.values).toMatchObject({
      "chat.enabled": true,
      "chat.promptBar": true,
      "chat.mergedBanners": true,
      "chat.approvalCard": true,
      "chat.userBubbles": true,
      "chat.codeChips": true,
      "chat.messageActions": true,
      "chat.selectionPill": true,
      "chat.workRows": true,
      "chat.treeLines": true,
      "chat.monoLabels": true,
      "chat.toolChips": "surface",
    });
    expect({ revision: view.revision, seq: view.seq, epoch: view.epoch }).toEqual({
      revision: snapshot.revision,
      seq: snapshot.seq,
      epoch: snapshot.epoch,
    });
  });

  it("sets a part, disables, enables and resets from the CLI, each one revision", async () => {
    const host = await load();
    const steps: Array<[string[], Partial<ChatSnapshot["settings"]>]> = [
      [["set", "codeChips", "off"], { codeChips: false }],
      [["disable"], { enabled: false, codeChips: false }],
      [["enable"], { enabled: true, codeChips: false }],
      [["reset"], DEFAULT_CHAT_SETTINGS],
    ];
    let revision = (await chat(host, "get")).revision;
    for (const [argv, expected] of steps) {
      const reply = await cliJson(host, ...argv);
      expect(reply.settings, argv.join(" ")).toMatchObject(expected);
      const now = await chat(host, "get");
      expect(now.settings, argv.join(" ")).toEqual(reply.settings);
      expect(now.revision, argv.join(" ")).toBe(revision + 1);
      revision = now.revision;
    }
  });

  it("prints the parts that show in status, and plain text without --json", async () => {
    const host = await load();
    const all = ["promptBar", "mergedBanners", "approvalCard", "userBubbles", "codeChips", "messageActions", "selectionPill", "workRows", "treeLines", "monoLabels", "toolChips", "loader", "shimmer", "unreadMarker"];
    expect((await cliJson(host, "status")).parts).toEqual(all);
    // A plain tool call row is BB's own: the part does not show.
    await run(host, "set", "toolChips", "plain");
    expect((await cliJson(host, "status")).parts).toEqual(all.filter((part) => part !== "toolChips"));
    await run(host, "disable");
    expect((await cliJson(host, "status")).parts).toEqual([]);
    const text = await run(host, "status");
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain("Chat: disabled");
    expect(text.stdout).toContain("codeChips=true");
    expect(text.stdout).toContain("toolChips=plain");
  });

  it("sets a choice part by its value, refuses any other, and lists the values in its help", async () => {
    const host = await load();
    expect((await cliJson(host, "set", "toolChips", "outline")).settings.toolChips).toBe("outline");
    const bad = await run(host, "set", "toolChips", "on", "--json");
    expect(bad.exitCode).not.toBe(0);
    expect(JSON.parse(bad.stdout)).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect((await chat(host, "get")).settings.toolChips).toBe("outline");
    const help = await run(host, "set", "--help");
    expect(help.stdout).toContain("toolChips: surface, outline, plain");
  });

  it("refuses an unknown part and a bad value with their codes, and keeps the stored value", async () => {
    const host = await load();
    const unknown = await run(host, "set", "bubbles", "on", "--json");
    expect(unknown.exitCode).not.toBe(0);
    expect(JSON.parse(unknown.stdout)).toMatchObject({ ok: false, error: { code: "unknown_key" } });
    const bad = await run(host, "set", "codeChips", "sometimes", "--json");
    expect(bad.exitCode).not.toBe(0);
    expect(JSON.parse(bad.stdout)).toMatchObject({ ok: false, error: { code: "invalid" } });
    await expect(chat(host, "updateSettings", { codeChips: "yes" })).rejects.toThrow();
    await expect(chat(host, "updateSettings", { bubbles: true })).rejects.toThrow();
    expect((await chat(host, "get")).settings).toEqual(DEFAULT_CHAT_SETTINGS);
  });

  it("survives a reload", async () => {
    let host = await load();
    await cliJson(host, "set", "codeChips", "false");
    await cliJson(host, "set", "toolChips", "outline");
    host = await host.harness.lifecycle.reload(plugin);
    hosts.push(host);
    expect((await chat(host, "get")).settings).toEqual({ ...DEFAULT_CHAT_SETTINGS, codeChips: false, toolChips: "outline" });
  });

  it("publishes { seq, epoch } on chat:changed and appearance:changed after the commit, and nothing for a no-op", async () => {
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

    const reply = await chat<ChatUpdateReply>(host, "updateSettings", { codeChips: false });
    expect(seen).toEqual([
      { channel: CHAT_CHANGED_CHANNEL, payload: { seq: reply.seq, epoch: reply.epoch }, readSeq: reply.seq },
      { channel: APPEARANCE_CHANGED_CHANNEL, payload: { seq: reply.seq, epoch: reply.epoch }, readSeq: reply.seq },
    ]);
    await chat(host, "updateSettings", { codeChips: false });
    await run(host, "set", "codeChips", "false");
    expect(seen).toHaveLength(2);
    expect(signals(host, "background:changed")).toEqual([]);
  });

  it("answers a checked write on a stale basis with a conflict and the current settings", async () => {
    const host = await load();
    const basis = await chat(host, "get");
    await cliJson(host, "set", "codeChips", "false");
    const reply = await chat<ChatUpdateReply>(host, "updateSettings", {
      codeChips: true,
      expected: { epoch: basis.epoch, revision: basis.revision },
    });
    expect(reply).toMatchObject({
      settings: { codeChips: false },
      conflict: { reason: "leaf", conflicts: [{ path: "chat.codeChips", current: false }] },
    });
  });

  it("resets only the chat settings", async () => {
    const host = await load();
    await host.harness.behavior.runCli(["background", "set", "glass", "0.5"]);
    await cliJson(host, "disable");
    await chat(host, "reset");
    expect((await chat(host, "get")).settings).toEqual(DEFAULT_CHAT_SETTINGS);
    expect((await appearance(host)).values["background.glass"]).toBe(0.5);
  });
});
