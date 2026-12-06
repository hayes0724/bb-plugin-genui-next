import { experimental_PluginRpcCallError } from "@get-bb/plugin-sdk";
import { describe, expect, it } from "vitest";
import { presetAssets, presetContract, settingsGroups } from "../settings";
import { presetValidator } from "./contract";
import { CALL_FAILURES, presetAnswerSchema, readPresetAnswer, readPresetCall, type PresetReading } from "./envelope";

const contract = presetContract;
const read = (answer: unknown, requested = "paper") => readPresetAnswer(contract, requested, answer);

const ok = (preset: unknown, extra: Record<string, unknown> = {}) => ({
  envelopeVersion: 1,
  themeId: "paper",
  status: "ok",
  preset,
  ...extra,
});
const v2 = (rest: Record<string, unknown> = {}) => ({ version: 2, themeId: "paper", ...rest });
const v1 = (rest: Record<string, unknown> = {}) => ({ version: 1, themeId: "paper", ...rest });

const rain = { name: "Rain", url: "https://example.com/rain.mp4" };

function expectOk(reading: PresetReading): Extract<PresetReading, { status: "ok" }> {
  if (reading.status !== "ok") throw new Error(`expected ok, got ${JSON.stringify(reading)}`);
  return reading;
}

describe("readPresetAnswer: ok", () => {
  it("reads a version 2 preset's leaves by path and its assets by key", () => {
    const reading = expectOk(read(ok(v2({ clip: rain, settings: { background: { glass: 0.5, fit: "contain" } } }))));
    expect(reading).toMatchObject({
      themeId: "paper",
      source: "v2",
      values: { "background.glass": 0.5, "background.fit": "contain" },
      assets: { clip: rain },
      unsupported: [],
    });
    expect(reading.preset).toEqual(v2({ settings: { background: { glass: 0.5, fit: "contain" } }, clip: rain }));
    expect(presetValidator(settingsGroups, presetAssets).safeParse(reading.preset).success).toBe(true);
  });

  it("keeps the envelope's and the preset's unknown keys out of the result but not out of the document", () => {
    const reading = expectOk(read(ok(v2({ future: { deep: [1, { x: null }] } }), { note: "hi" })));
    expect(reading.document).toEqual(v2({ future: { deep: [1, { x: null }] } }));
    expect(reading.unsupported).toEqual([{ path: "future.deep" }]);
  });
});

describe("version 1 null clip versus version 2 clear", () => {
  it("reads a version 2 null clip as clearing the active media", () => {
    const reading = expectOk(read(ok(v2({ clip: null }))));
    expect(reading.assets).toEqual({ clip: null });
    expect(Object.hasOwn(reading.assets, "clip")).toBe(true);
    expect(reading.preset).toEqual(v2({ clip: null }));
  });

  it("reads a version 1 null clip as omitted, so the media inherits", () => {
    const reading = expectOk(read(v1({ clip: null, settings: { background: { glass: 0.5 } } })));
    expect(reading.source).toBe("v1");
    expect(reading.assets).toEqual({});
    expect(Object.hasOwn(reading.assets, "clip")).toBe(false);
    expect(reading.preset).toEqual(v2({ settings: { background: { glass: 0.5 } } }));
    expect(reading.document).toEqual(v2({ settings: { background: { glass: 0.5 } } }));
  });

  it("reads a version 1 clip object and settings like their version 2 form", () => {
    const legacy = expectOk(read(v1({ clip: rain, settings: { background: { opacity: 0.6 } } })));
    const current = expectOk(read(ok(v2({ clip: rain, settings: { background: { opacity: 0.6 } } }))));
    expect(legacy.preset).toEqual(current.preset);
    expect(legacy.values).toEqual(current.values);
    expect(legacy.assets).toEqual(current.assets);
  });
});

describe("unknown paths", () => {
  it("are reported as unsupported while the supported paths apply", () => {
    const reading = expectOk(
      read(
        ok(
          v2({
            clip: { name: "Sea", file: "./sea.png", loop: true },
            fonts: [{ family: "Georgia", system: true }],
            settings: {
              background: { glass: 0.25, sparkle: { level: 2 } },
              chat: { wallpaper: "stars", sparkles: false },
              genui: { style: { density: "compact" } },
            },
          }),
        ),
      ),
    );
    // genui is a preset section, so its style leaf applies.
    expect(reading.values).toEqual({ "background.glass": 0.25, "genui.style.density": "compact" });
    expect(reading.assets).toEqual({ clip: { name: "Sea", file: "./sea.png" } });
    expect(reading.unsupported).toEqual([
      { path: "clip.loop" },
      { path: "fonts" },
      { path: "settings.background.sparkle.level" },
      { path: "settings.chat.sparkles" },
      { path: "settings.chat.wallpaper" },
    ]);
    expect(reading.preset).toEqual(
      v2({ settings: { background: { glass: 0.25 }, genui: { style: { density: "compact" } } }, clip: { name: "Sea", file: "./sea.png" } }),
    );
  });

  it("are reported the same way from a version 1 preset", () => {
    const reading = expectOk(read(v1({ settings: { chat: { wallpaper: "stars" }, background: { fit: "cover" } }, fonts: [] })));
    expect(reading.values).toEqual({ "background.fit": "cover" });
    expect(reading.unsupported).toEqual([{ path: "fonts" }, { path: "settings.chat.wallpaper" }]);
  });
});

describe("sparse keys", () => {
  it.each([
    ["no settings", v2()],
    ["empty settings", v2({ settings: {} })],
    ["an empty owner", v2({ settings: { background: {} } })],
    ["an empty unknown owner", v2({ settings: { chat: {} } })],
  ])("set nothing with %s", (_, preset) => {
    const reading = expectOk(read(ok(preset)));
    expect(reading.values).toEqual({});
    expect(reading.assets).toEqual({});
    expect(reading.unsupported).toEqual([]);
    expect(reading.preset).toEqual(v2());
  });

  it("hold only the leaves the preset names, never the defaults of the rest", () => {
    const reading = expectOk(read(ok(v2({ settings: { background: { pauseOnBlur: false } } }))));
    expect(reading.values).toEqual({ "background.pauseOnBlur": false });
    expect(reading.preset).toEqual(v2({ settings: { background: { pauseOnBlur: false } } }));
  });

  it("keep a leaf set to its default value, which differs from omitting it", () => {
    const reading = expectOk(read(ok(v2({ settings: { background: { glass: 0 } } }))));
    expect(reading.values).toEqual({ "background.glass": 0 });
  });
});

describe("readPresetAnswer: none", () => {
  it("reads an explicit none", () => {
    expect(read({ envelopeVersion: 1, themeId: "paper", status: "none" })).toEqual({ status: "none", themeId: "paper" });
  });
});

describe("readPresetAnswer: unavailable", () => {
  const cases: Array<[string, unknown, { reason: string; path?: string; supplierReason?: string }, string?]> = [
    ["a full theme id requested", ok(v2()), { reason: "invalid_theme_id" }, "plugin:theme:paper"],
    ["no answer", null, { reason: "invalid_envelope" }],
    ["a string", "ok", { reason: "invalid_envelope" }],
    ["an array", [ok(v2())], { reason: "invalid_envelope" }],
    ["neither an envelope nor a preset", { themeId: "paper", status: "ok" }, { reason: "invalid_envelope" }],
    ["an unwrapped version 2 preset", v2(), { reason: "invalid_envelope", path: "envelopeVersion" }],
    ["a newer envelope", { envelopeVersion: 2, themeId: "paper", status: "ok", preset: v2() }, { reason: "unsupported_envelope_version", path: "envelopeVersion" }],
    ["a text envelope version", { envelopeVersion: "1", themeId: "paper", status: "none" }, { reason: "invalid_envelope", path: "envelopeVersion" }],
    ["an envelope for another theme", { envelopeVersion: 1, themeId: "ink", status: "none" }, { reason: "theme_mismatch", path: "themeId" }],
    ["an envelope without a theme", { envelopeVersion: 1, status: "none" }, { reason: "invalid_envelope", path: "themeId" }],
    ["an unknown status", { envelopeVersion: 1, themeId: "paper", status: "pending" }, { reason: "invalid_envelope", path: "status" }],
    ["an ok without a preset", { envelopeVersion: 1, themeId: "paper", status: "ok" }, { reason: "invalid_envelope", path: "preset" }],
    ["an ok with a list for a preset", ok([]), { reason: "invalid_envelope", path: "preset" }],
    [
      "the supplier's own unavailable",
      { envelopeVersion: 1, themeId: "paper", status: "unavailable", reason: "invalid_preset", path: "settings.background.glass" },
      { reason: "supplier", supplierReason: "invalid_preset", path: "settings.background.glass" },
    ],
    [
      "a supplier reason that is not stable",
      { envelopeVersion: 1, themeId: "paper", status: "unavailable", reason: "It broke" },
      { reason: "invalid_envelope", path: "reason" },
    ],
    ["a preset for another theme", ok(v2({ themeId: "ink" })), { reason: "theme_mismatch", path: "preset.themeId" }],
    ["a version 1 preset for another theme", v1({ themeId: "ink" }), { reason: "theme_mismatch", path: "themeId" }],
    ["a preset without a theme", ok({ version: 2 }), { reason: "invalid_preset", path: "preset.themeId" }],
    ["a newer preset", ok(v2({ version: 3 })), { reason: "unsupported_version", path: "preset.version" }],
    ["a text preset version", ok(v2({ version: "2" })), { reason: "invalid_preset", path: "preset.version" }],
    ["a version 1 preset in an envelope", ok(v1()), { reason: "unsupported_version", path: "preset.version" }],
    ["a leaf above its bound", ok(v2({ settings: { background: { glass: 2 } } })), { reason: "invalid_preset", path: "preset.settings.background.glass" }],
    ["a choice it does not offer", ok(v2({ settings: { background: { fit: "stretch" } } })), { reason: "invalid_preset", path: "preset.settings.background.fit" }],
    ["a null leaf", ok(v2({ settings: { background: { enabled: null } } })), { reason: "invalid_preset", path: "preset.settings.background.enabled" }],
    ["a list for settings", ok(v2({ settings: [] })), { reason: "invalid_preset", path: "preset.settings" }],
    ["a number for an owner", ok(v2({ settings: { background: 1 } })), { reason: "invalid_preset", path: "preset.settings.background" }],
    ["a clip without a source", ok(v2({ clip: { name: "Sea" } })), { reason: "invalid_preset", path: "preset.clip" }],
    ["a clip outside its package", ok(v2({ clip: { name: "Sea", file: "./../sea.png" } })), { reason: "invalid_preset", path: "preset.clip.file" }],
    ["a text clip", ok(v2({ clip: "./sea.png" })), { reason: "invalid_preset", path: "preset.clip" }],
    ["a version 1 clip with two sources", v1({ clip: { name: "Sea", file: "./sea.png", url: "https://example.com/sea.png" } }), { reason: "invalid_preset", path: "clip" }],
    ["a version 1 leaf of the wrong type", v1({ settings: { background: { opacity: "1" } } }), { reason: "invalid_preset", path: "settings.background.opacity" }],
  ];

  it.each(cases)("for %s", (_, answer, expected, requested) => {
    const reading = read(answer, requested);
    expect(reading.status).toBe("unavailable");
    expect(reading).toMatchObject({ themeId: requested ?? "paper", ...expected });
    if (expected.path === undefined) expect(reading).not.toHaveProperty("path");
    expect((reading as { message: string }).message.length).toBeGreaterThan(0);
  });

  it("never throws, whatever the answer holds", () => {
    const cyclic: Record<string, unknown> = { envelopeVersion: 1, themeId: "paper", status: "ok" };
    cyclic.preset = cyclic;
    for (const answer of [undefined, 1, true, {}, cyclic, ok(v2({ settings: { background: { glass: Number.NaN } } }))]) {
      expect(read(answer).status).toBe("unavailable");
    }
  });
});

describe("the caller's output schema", () => {
  it("passes ok, none, unavailable and an unwrapped version 1 preset through with unknown JSON kept at every depth", () => {
    for (const answer of [
      ok(v2({ future: { deep: { list: [1, { x: true }] } } }), { note: { a: 1 } }),
      { envelopeVersion: 1, themeId: "paper", status: "none", hint: [] },
      { envelopeVersion: 1, themeId: "paper", status: "unavailable", reason: "invalid_preset", extra: { y: null } },
      v1({ clip: null, settings: { chat: { loader: "drive" } }, fonts: [{ family: "Inter", system: true }] }),
    ]) {
      expect(presetAnswerSchema.parse(answer)).toEqual(answer);
    }
  });

  it("lets a newer envelope or preset version through, so the reader can name it", () => {
    for (const answer of [{ envelopeVersion: 2, themeId: "paper", status: "later" }, ok(v2({ version: 3 }))]) {
      expect(presetAnswerSchema.safeParse(answer).success, JSON.stringify(answer)).toBe(true);
    }
  });

  it("refuses only what is not a JSON object", () => {
    for (const answer of [null, "ok", [], 1, true]) {
      expect(presetAnswerSchema.safeParse(answer).success, JSON.stringify(answer)).toBe(false);
    }
  });

  // A malformed answer must reach readPresetAnswer, which names its fault: if
  // the output schema refused it, callRpc would throw and the reason and path
  // would be lost.
  it.each<[string, unknown, string]>([
    ["an ok without a preset", { envelopeVersion: 1, themeId: "paper", status: "ok" }, "preset"],
    ["a bogus status", { envelopeVersion: 1, themeId: "paper", status: "bogus" }, "status"],
    ["a numeric reason", { envelopeVersion: 1, themeId: "paper", status: "unavailable", reason: 1 }, "reason"],
    ["no theme id", { envelopeVersion: 1, status: "none" }, "themeId"],
    ["an unwrapped version 2 preset", v2(), "envelopeVersion"],
  ])("passes %s through, and the reader names it", (_, answer, path) => {
    expect(presetAnswerSchema.parse(answer)).toEqual(answer);
    expect(read(presetAnswerSchema.parse(answer))).toMatchObject({ status: "unavailable", reason: "invalid_envelope", path });
  });
});

describe("readPresetCall", () => {
  it("reads what the call returns", async () => {
    expect(await readPresetCall(contract, "paper", async () => ({ envelopeVersion: 1, themeId: "paper", status: "none" }))).toEqual({
      status: "none",
      themeId: "paper",
    });
  });

  const fail = (error: unknown) => readPresetCall(contract, "paper", async () => Promise.reject(error));
  const sdkError = (code: string, issues?: Array<{ message: string; path?: Array<string | number> }>) =>
    new experimental_PluginRpcCallError({ code: code as never, message: `failed: ${code}`, ...(issues === undefined ? {} : { issues }) });

  // One row per code the SDK defines, by what the caller should do with it.
  const CODE_ROWS: Array<[string, Record<string, unknown>]> = [
    // The loaded owner has no preset.get: a CSS-only palette, which the caller treats as plain.
    ["unknown_method", { reason: "no_preset_method" }],
    // The answer broke the output contract: the same answer fails the same way, so no retry.
    ["invalid_output", { reason: "invalid_envelope", path: "preset.settings" }],
    ["invalid_response", { reason: "invalid_envelope", path: "preset.settings" }],
    ["non_json_result", { reason: "invalid_envelope" }],
    // The supplier or the host refused the call itself.
    ["invalid_input", { reason: "call_refused" }],
    ["invalid_json", { reason: "call_refused" }],
    ["invalid", { reason: "call_refused" }],
    ["forbidden", { reason: "call_refused" }],
    ["not_found", { reason: "call_refused" }],
    ["conflict", { reason: "call_refused" }],
    ["invalid_caller", { reason: "call_refused" }],
    ["forbidden_origin", { reason: "call_refused" }],
    ["unsupported_media_type", { reason: "call_refused" }],
    // Not loaded, gone, or failed this time: retry later.
    ["plugin_not_found", { reason: "supplier_unreachable" }],
    ["plugin_not_running", { reason: "supplier_unreachable" }],
    ["transport_error", { reason: "supplier_unreachable" }],
    ["handler_error", { reason: "supplier_unreachable" }],
    ["unknown_error", { reason: "supplier_unreachable" }],
  ];

  it("has one row per code in the reading table", () => {
    expect(CODE_ROWS.map(([code]) => code).sort()).toEqual(Object.keys(CALL_FAILURES).sort());
    expect(CODE_ROWS).toHaveLength(18);
  });

  it.each(CODE_ROWS)("reads a failed call with code %s", async (code, expected) => {
    const issues = code.startsWith("invalid_") && code !== "invalid_input" && code !== "invalid_json" && code !== "invalid_caller"
      ? [{ message: "Expected object", path: ["preset", "settings"] }]
      : undefined;
    const reading = await fail(sdkError(code, issues));
    expect(reading).toMatchObject({ status: "unavailable", themeId: "paper", callCode: code, ...expected });
    if (!("path" in expected)) expect(reading).not.toHaveProperty("path");
    expect((reading as { message: string }).message).toBe(`failed: ${code}`);
  });

  it.each<[string, unknown]>([
    ["a plain error", new Error("socket closed")],
    ["an abort", new DOMException("The operation was aborted.", "AbortError")],
    ["a thrown string", "timeout"],
  ])("reads %s as supplier_unreachable", async (_, error) => {
    const reading = await fail(error);
    expect(reading).toMatchObject({ status: "unavailable", reason: "supplier_unreachable" });
    expect(reading).not.toHaveProperty("callCode");
  });

  it("checks the requested id before calling", async () => {
    let called = false;
    const reading = await readPresetCall(contract, "plugin:x:paper", async () => {
      called = true;
      return null;
    });
    expect([reading.status, (reading as { reason?: string }).reason, called]).toEqual(["unavailable", "invalid_theme_id", false]);
  });
});
