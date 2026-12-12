// The example gallery over the whole plugin on a fake host, with the shipped
// Core and Interactive packs, the imported Reports pack and the saved Tests
// summary: every declared example is listed, callable sources are exactly
// what `genui examples` (the agents' writer) prints, an inactive component
// still previews with its reason, and reading writes nothing.
import { afterEach, describe, expect, it } from "vitest";
import { galleryExamplesAnswerSchema, galleryIndexAnswerSchema, type GalleryComponent, type GalleryExamplesAnswer, type GalleryStamp } from "./gallery-model";
import { COUNTS, reportServer, SUMMARY, TABLE, type ReportServer } from "./report-world.fixture";

const servers: ReportServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.dispose()));
});

async function installed() {
  const server = await reportServer();
  servers.push(server);
  await server.install();
  return server;
}

/** Every component, following the pages two at a time. */
async function wholeIndex(server: ReportServer): Promise<{ stamp: GalleryStamp; components: GalleryComponent[]; pages: number }> {
  const components: GalleryComponent[] = [];
  let stamp: GalleryStamp | undefined;
  let offset: number | null = 0;
  let pages = 0;
  while (offset !== null) {
    const answer = galleryIndexAnswerSchema.parse(await server.rpc("genui.gallery", stamp === undefined ? { limit: 2 } : { stamp, offset, limit: 2 }));
    if (!answer.ok) throw new Error("stale");
    stamp ??= answer.stamp;
    expect(answer.stamp).toEqual(stamp);
    components.push(...answer.components);
    offset = answer.next;
    pages += 1;
  }
  return { stamp: stamp!, components, pages };
}

async function examplesOf(server: ReportServer, id: string): Promise<Extract<GalleryExamplesAnswer, { ok: true }>> {
  const answer = galleryExamplesAnswerSchema.parse(await server.rpc("genui.gallery.examples", { id }));
  if (!answer.ok) throw new Error(JSON.stringify(answer));
  return answer;
}

/** What `genui examples` prints for `id`, all of its examples: the agents' writer. */
async function agentSources(server: ReportServer, id: string): Promise<Array<{ title: string; source?: string; unwritten?: string }>> {
  const ran = await server.cli("examples", id, "--max", "4");
  const item = (ran.value!.items as Array<{ status: string; examples?: Array<{ title: string; source?: string; unwritten?: string }> }>)[0]!;
  expect(item.status).toBe("ok");
  return item.examples!;
}

describe("the example gallery over the installed catalog", () => {
  it("lists every declared example of Core, Interactive, Reports and the saved summary, both Table variants included", async () => {
    const server = await installed();
    const { components, pages } = await wholeIndex(server);
    expect(pages).toBe(5);
    expect(components.map((c) => [c.id, c.packId, c.origin, c.category, c.examples.map((e) => e.title)])).toEqual([
      ["core/card@1", "core", "builtin", "layout", ["A card with text"]],
      ["core/stack@1", "core", "builtin", "layout", ["Two lines"]],
      ["core/text@1", "core", "builtin", "content", ["Plain text"]],
      ["core/table@1", "core", "builtin", "data", ["Three checks", "With a footer"]],
      [SUMMARY, "custom", "custom", "data", ["A run with failures"]],
      ["interactive/slider@1", "interactive", "builtin", "inputs", ["A level from 0 to 100"]],
      ["interactive/metric@1", "interactive", "builtin", "data", ["A percentage"]],
      ["interactive/button@1", "interactive", "builtin", "inputs", ["An answer", "The label as the answer"]],
      [COUNTS, "reports", "installed", "data", ["A run with failures"]],
      [TABLE, "reports", "installed", "data", ["One failure"]],
    ]);
    expect(components.flatMap((c) => c.examples.map((e) => e.state)).every((s) => s === "usable")).toBe(true);
    expect(components.find((c) => c.id === "core/table@1")!.examples.map((e) => e.file)).toEqual(["three-checks.ui", "with-a-footer.ui"]);
  });

  it("writes each callable example exactly as genui examples does", async () => {
    const server = await installed();
    const { components } = await wholeIndex(server);
    for (const { id } of components) {
      const fetched = await examplesOf(server, id);
      const agents = await agentSources(server, id);
      expect(fetched.examples.map((e) => ({ title: e.title, source: e.source }))).toEqual(agents.map((e) => ({ title: e.title, source: e.source })));
    }
  });

  it("an inactive component still has a preview and a reason, and reading changes no choice", async () => {
    const server = await installed();
    const before = (await examplesOf(server, "interactive/slider@1")).examples[0]!.source;
    const disabled = await server.cli("component", "disable", "interactive/slider@1");
    expect(disabled.exitCode).toBe(0);

    const manager = await server.rpc<{ stamp: GalleryStamp }>("genui.manager");
    const answer = await server.answer();
    const { stamp, components } = await wholeIndex(server);
    const slider = components.find((c) => c.id === "interactive/slider@1")!;
    expect(slider.status).toBe("component-off");
    expect(slider.examples[0]).toMatchObject({
      state: "preview-only",
      reason: "Preview if enabled: InteractiveSliderV1 is off.",
      blockers: [{ id: "interactive/slider@1", alias: "InteractiveSliderV1", status: "component-off", packId: "interactive", library: "Interactive" }],
    });
    const fetched = await examplesOf(server, "interactive/slider@1");
    expect(fetched.preview.active).toBe(false);
    expect(fetched.examples[0]!.source).toBe(before);
    // The agents cannot use it now.
    expect((await server.tool("genui_examples", { ids: ["InteractiveSliderV1"] })).includes(before!)).toBe(false);

    for (const c of components) await examplesOf(server, c.id);
    expect(stamp).toEqual(manager.stamp);
    expect((await server.rpc<{ stamp: GalleryStamp }>("genui.manager")).stamp).toEqual(manager.stamp);
    expect(await server.answer()).toEqual(answer);
  });
});
