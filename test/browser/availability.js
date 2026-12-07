// Live check of Settings → GenUI Next → Generative UI → Availability, for the
// live runner on a disposable BB instance (the runner passes `browser`, BASE
// and PARAMS). The runner calls it once per phase on the same page, in
// order, and takes a screenshot after each.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     phase: "open" | "listed" | "unread" | "retry" | "keyboard" | "off" | "restore",
//     path: "/settings/plugins/genui-next",   // the plugin's settings page
//     original: { enabled, projects },         // restore: open's result.original
//     timeoutMs: 20000,                        // optional
//   };
//
// Phases:
//   open      Opens the page, selects the Generative UI tab and checks the
//             view against genui.agent.get: the master switch, All projects,
//             the hint beside All projects, a row per project genui.agent.projects lists, and the line
//             saying when changes apply. Returns the policy as `original`.
//   listed    Clicks the first project: it shows checked and the server
//             lists it.
//   unread    Makes the page's reads of genui.agent.projects fail (a fetch
//             wrapper in the page, nothing on the server), then leaves the
//             tab and comes back: the view says the list could not be
//             loaded, offers Retry, and shows the listed project by its ID,
//             checked.
//   retry     Lets the reads through again and clicks Retry: the project is
//             back under its name, checked, and the error is gone.
//   keyboard  Focuses All projects and presses Space: every project shows
//             checked and fixed, the server holds "all", focus stays.
//   off       Clicks the master switch: it shows unchecked, the server holds
//             it off, and the projects say they wait for it.
//   restore   Writes `original` back through genui.agent.update and checks
//             it. The runner runs it after the phases whatever happened.
//
// Returns { probe, phase, path, pass, failures: [{ check, expected, actual }], ... }.
// Writes only the agent policy, through the plugin's RPC, and restores it.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.phase !== "string") throw new Error("Prefix the script with const PARAMS = { phase, path };");
const PHASE = PARAMS.phase;
const PATH = PARAMS.path ?? "/settings/plugins/genui-next";
const TIMEOUT_MS = PARAMS.timeoutMs ?? 20000;
const MASTER = "Let agents use generative UI";
const ALL = "All projects";
const WAITS = "Applies when agent use is on";
const UNREAD = "The list of projects could not be loaded. Projects already chosen are shown by their ID.";
const APPLY = "Changes apply when an agent's session next starts.";
const ALL_HINT = "Turning this on replaces the list below. Turning it off leaves no project listed.";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");
const origin = new URL(BASE).origin;
const failures = [];
const out = {};
const expect = (check, ok, expected, actual) => {
  if (!ok) failures.push({ check, expected, actual });
  return ok;
};

const rpc = (method, input) =>
  page.evaluate(
    async ([method, input]) => {
      const response = await fetch(`/api/v1/plugins/genui-next/rpc/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      const body = await response.json();
      if (!body.ok) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
      return body.result;
    },
    [method, input],
  );

async function until(what, fn, arg = null, ms = TIMEOUT_MS) {
  const started = Date.now();
  for (;;) {
    const value = await page.evaluate(fn, arg).catch(() => null);
    if (value) return value;
    if (Date.now() - started > ms) {
      expect(`${what} within ${ms} ms`, false, true, false);
      return null;
    }
    await sleep(150);
  }
}

/** Each checkbox in the view: its label's first line, its hints, checked, disabled. */
const boxes = () =>
  page.evaluate(() =>
    [...document.querySelectorAll('[role="tabpanel"] button[role="checkbox"]')].map((box) => {
      const label = document.querySelector(`label[for="${CSS.escape(box.id)}"]`);
      const spans = label === null ? [] : [...label.querySelectorAll("span")];
      return {
        label: spans[0]?.textContent.trim() ?? null,
        hints: spans.slice(1).map((span) => span.textContent.trim()),
        checked: box.getAttribute("aria-checked") === "true",
        disabled: box.hasAttribute("disabled"),
        focused: document.activeElement === box,
      };
    }),
  );
const box = async (label) => (await boxes()).find((b) => b.label === label) ?? null;
const click = (label) =>
  page.evaluate((label) => {
    const target = [...document.querySelectorAll('[role="tabpanel"] label')].find((l) => l.querySelector("span")?.textContent.trim() === label);
    document.getElementById(target.htmlFor).click();
  }, label);
const policy = async () => (await rpc("genui.agent.get", null)).policy;
/** Polls the checkbox labelled `label` until `ok` holds for it or the time runs out. */
async function waitBox(what, label, ok) {
  const started = Date.now();
  for (;;) {
    const found = await box(label);
    if (found !== null && ok(found)) return found;
    if (Date.now() - started > TIMEOUT_MS) {
      expect(`${what} within ${TIMEOUT_MS} ms`, false, true, found);
      return found;
    }
    await sleep(150);
  }
}

try {
  if (PHASE === "open") {
    await page.goto(`${origin}${PATH}`, { waitUntil: "networkidle2" });
    await until("the Generative UI tab", () => [...document.querySelectorAll('[role="tab"]')].some((tab) => tab.textContent.trim() === "Generative UI"));
    await page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent.trim() === "Generative UI").click());
    await until("the master switch", (label) => [...document.querySelectorAll("label span")].some((s) => s.textContent.trim() === label), MASTER);
    const current = await policy();
    const projects = await rpc("genui.agent.projects", null);
    out.original = { enabled: current.enabled, projects: current.projects };
    out.projects = projects.length;
    const shown = await boxes();
    out.boxes = shown;
    expect("master matches the server", (await box(MASTER))?.checked === current.enabled, current.enabled, (await box(MASTER))?.checked);
    expect("All projects matches the server", (await box(ALL))?.checked === (current.projects === "all"), current.projects === "all", (await box(ALL))?.checked);
    expect("All projects says what it replaces", (await box(ALL))?.hints.includes(ALL_HINT) === true, ALL_HINT, (await box(ALL))?.hints);
    for (const project of projects) expect(`a row for ${project.name}`, shown.some((b) => b.label === project.name), true, false);
    expect("the apply line", await page.evaluate((text) => document.querySelector('[role="tabpanel"]')?.textContent.includes(text) ?? false, APPLY), true, false);
  } else if (PHASE === "listed") {
    const projects = await rpc("genui.agent.projects", null);
    const first = projects[0];
    if (!expect("a project to list", first !== undefined, "one", "none")) throw new Error("no project");
    const before = await policy();
    if (before.projects === "all" || !before.projects.includes(first.id)) await click(first.name);
    await waitBox(`${first.name} checked`, first.name, (b) => b.checked);
    const after = await policy();
    out.policy = after;
    expect("the server lists it", after.projects === "all" || after.projects.includes(first.id), first.id, after.projects);
  } else if (PHASE === "unread") {
    const projects = await rpc("genui.agent.projects", null);
    const first = projects[0];
    if (!expect("a project to list", first !== undefined, "one", "none")) throw new Error("no project");
    await page.evaluate(() => {
      window.__genuiProbeFailProjects = true;
      if (window.__genuiProbeFetch === undefined) {
        const original = window.fetch.bind(window);
        window.__genuiProbeFetch = original;
        window.fetch = (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (window.__genuiProbeFailProjects && url.includes("genui.agent.projects")) return Promise.reject(new TypeError("probe: projects read refused"));
          return original(input, init);
        };
      }
    });
    const tab = (label) => page.evaluate((label) => [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent.trim() === label).click(), label);
    await tab("Theme");
    await sleep(300);
    await tab("Generative UI");
    const said = await until("the project-load error", (text) => document.querySelector('[role="tabpanel"]')?.textContent.includes(text) ?? false, UNREAD);
    expect("the project-load error", said === true, UNREAD, said);
    const retry = await page.evaluate(() => [...document.querySelectorAll('[role="tabpanel"] button')].some((b) => b.textContent.trim() === "Retry"));
    expect("a Retry button", retry, true, retry);
    const byId = await waitBox(`${first.id} shown by its ID`, first.id, (b) => b.checked);
    out.byId = byId;
    expect("the listed project shown by its ID, checked", byId?.checked === true, true, byId);
  } else if (PHASE === "retry") {
    await page.evaluate(() => {
      window.__genuiProbeFailProjects = false;
    });
    const projects = await rpc("genui.agent.projects", null);
    const first = projects[0];
    await page.evaluate(() => {
      [...document.querySelectorAll('[role="tabpanel"] button')].find((b) => b.textContent.trim() === "Retry").click();
    });
    const named = await waitBox(`${first.name} back under its name`, first.name, (b) => b.checked);
    expect("the project back under its name, checked", named?.checked === true, true, named);
    const gone = await until("the error gone", (text) => !(document.querySelector('[role="tabpanel"]')?.textContent.includes(text) ?? true), UNREAD);
    expect("the error gone", gone === true, true, gone);
  } else if (PHASE === "keyboard") {
    await page.evaluate((label) => {
      const target = [...document.querySelectorAll('[role="tabpanel"] label')].find((l) => l.querySelector("span")?.textContent.trim() === label);
      document.getElementById(target.htmlFor).focus();
    }, ALL);
    await page.keyboard.press("Space");
    const all = await waitBox("All projects checked", ALL, (b) => b.checked);
    await sleep(300);
    const after = await policy();
    out.afterSpace = { all, policy: after };
    expect("All projects checked", all?.checked === true, true, all?.checked);
    expect("focus stays on All projects", all?.focused === true, true, all?.focused);
    expect("the server holds all", after.projects === "all", "all", after.projects);
    const rows = (await boxes()).filter((b) => b.label !== MASTER && b.label !== ALL);
    expect("every project checked and fixed", rows.every((b) => b.checked && b.disabled), true, rows);
  } else if (PHASE === "off") {
    if ((await box(MASTER))?.checked) await click(MASTER);
    await waitBox("master unchecked", MASTER, (b) => !b.checked);
    await sleep(300);
    const after = await policy();
    out.policy = after;
    expect("master unchecked", (await box(MASTER))?.checked === false, false, (await box(MASTER))?.checked);
    expect("the server holds it off", after.enabled === false, false, after.enabled);
    expect("the projects wait for it", (await boxes()).filter((b) => b.label !== MASTER).every((b) => b.hints.includes(WAITS)), true, await boxes());
  } else if (PHASE === "restore") {
    const original = PARAMS.original;
    if (original === undefined || original === null) {
      out.skipped = "open never read the policy";
    } else {
      const write = async (change) => {
        const current = await policy();
        const outcome = await rpc("genui.agent.update", { expected: current.revision, change });
        if (!outcome.ok) throw new Error(`restore: ${outcome.code}`);
      };
      await write({ enabled: original.enabled });
      await write({ all: original.projects === "all" });
      if (original.projects !== "all") for (const id of original.projects) await write({ project: id, on: true });
      const after = await policy();
      out.restored = after;
      expect("policy restored", after.enabled === original.enabled && JSON.stringify(after.projects) === JSON.stringify(original.projects), original, after);
    }
  } else {
    expect("a known phase", false, "open|listed|keyboard|off|restore", PHASE);
  }
} catch (error) {
  expect("the phase ran", false, "no error", String(error && error.message ? error.message : error));
}

JSON.stringify({ probe: "availability", phase: PHASE, path: PATH, pass: failures.length === 0, failures, ...out }, null, 1);
