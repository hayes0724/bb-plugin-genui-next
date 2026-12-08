// Live read of a setting through its own editor control in Settings, for the
// live runner (one step per call, on one page). It finds the control as a
// person would, by its accessible name, inside the feature's settings view,
// and reads what it shows.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     step: "read",
//     path,                 // a leaf ("chat.loader") or a style setting ("genui.style.density",
//                           // "genui.componentStyle.<component id>.density")
//     label,                // the control's accessible name: the leaf's label from
//                           // `bb genui-next theme schema --json`, or the style setting's title
//     choices,              // for a radio group or a select: [{ value, label }], to map what it
//                           // shows back to a value (a style radio's label drops its " · Theme"
//                           // or " · Default" mark first)
//     component,            // for genui.componentStyle.*: the component id to choose
//     path_: "/settings/plugins/genui-next",   // optional: the plugin's settings page
//     timeoutMs: 20000,     // optional: per wait
//   };
//
// The view is the path's feature tab: Background, Chat, Fonts, or Generative
// UI for genui.*. The page opens the settings page fresh each time, so a read
// follows a reload.
//
// Controls by role, matched on their accessible name (aria-label,
// aria-labelledby, a <label for>, or a wrapping <label>), exactly or as the
// start of it (a switch's name runs on into its hint). Two controls that match
// alike (both exactly, or, with none exact, both by prefix) fail the read:
//   checkbox or switch  → true / false (aria-checked, or a native checkbox's checked)
//   radiogroup          → the checked radio's value (by `choices`)
//   slider              → a number (a range input's value)
//   combobox            → a family name, or null when empty (BB's stack); a text input
//                         with a suggestion list (<input list>) is one
//   a component's style → the select labelled `label` under the Style section's
//                         "Component" select set to `component`: its value, or null
//                         when it inherits (its first, empty choice)
//
// Returns { probe: "editors", step, pass, failures, value, role, name }. A
// write step (the same lookup, then the change as a person makes it) can be
// added beside read: openView and findControl are written for both.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.step !== "string") throw new Error("Prefix the script with const PARAMS = { step, ... };");
const STEP = PARAMS.step;
if (!["read"].includes(STEP)) throw new Error(`PARAMS.step must be read, not ${STEP}`);
const TIMEOUT_MS = PARAMS.timeoutMs ?? 20000;
const SETTINGS_PATH = PARAMS.path_ ?? "/settings/plugins/genui-next";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");
const failures = [];
const out = {};
const expect = (check, ok, expected, actual) => {
  if (!ok) failures.push({ check, expected, actual });
  return ok;
};

/** The settings tab that holds a path's editor. */
const TABS = { background: "Background", chat: "Chat", fonts: "Fonts", genui: "Generative UI" };
const tabOf = (path) => TABS[String(path).split(".")[0]] ?? null;

/** Polls `fn` in the page until it returns a truthy value or the time runs out; null then. */
async function until(what, fn, arg = null) {
  const started = Date.now();
  for (;;) {
    const value = await page.evaluate(fn, arg).catch(() => null);
    if (value) return value;
    if (Date.now() - started > TIMEOUT_MS) {
      expect(`${what} within ${TIMEOUT_MS} ms`, false, true, false);
      return null;
    }
    await sleep(150);
  }
}

/** Opens the plugin's settings page fresh and the tab named `tab`; true once its view shows. */
async function openView(tab) {
  await page.goto(new URL(SETTINGS_PATH, BASE).href, { waitUntil: "networkidle2" });
  const area = await until("the settings area", () => document.querySelector("[data-gnx-view]") !== null || [...document.querySelectorAll("[role=tab], button, a")].some((element) => element.textContent.trim() === "Settings"));
  if (area === null) return false;
  await page.evaluate(() => {
    if (document.querySelector("[data-gnx-view]") !== null) return;
    [...document.querySelectorAll("[role=tab], button, a")].find((element) => element.textContent.trim() === "Settings")?.click();
  });
  const opened = await until(`the ${tab} tab`, (name) => {
    const button = [...document.querySelectorAll('[role="tab"]')].find((element) => element.textContent.trim() === name);
    if (button === undefined) return false;
    if (button.getAttribute("aria-selected") !== "true") button.click();
    return true;
  }, tab);
  if (opened === null) return false;
  return (await until(`the ${tab} view`, (name) => {
    const selected = [...document.querySelectorAll('[role="tab"]')].find((element) => element.getAttribute("aria-selected") === "true");
    return selected?.textContent.trim() === name && document.querySelector("[data-gnx-view-body]") !== null;
  }, tab)) !== null;
}

/**
 * In the page: the control in the open view whose accessible name is `label` (or starts with it),
 * as { role, name, value }, or null. `choices` maps a radio's shown label to its value.
 */
function findControl({ label, choices }) {
  const body = document.querySelector("[data-gnx-view-body]");
  if (body === null) return null;
  const text = (element) => (element?.textContent ?? "").replace(/\s+/g, " ").trim();
  const nameOf = (element) => {
    const aria = element.getAttribute("aria-label");
    if (aria) return aria.trim();
    const by = element.getAttribute("aria-labelledby");
    if (by) return by.split(/\s+/).map((id) => text(document.getElementById(id))).join(" ").trim();
    if (element.id) {
      const tagged = [...document.querySelectorAll("label")].find((label) => label.htmlFor === element.id);
      if (tagged !== undefined) return text(tagged);
    }
    const wrapping = element.closest("label");
    return wrapping === null ? "" : text(wrapping);
  };
  const roleOf = (element) => {
    const role = element.getAttribute("role");
    if (role) return role;
    // Implicit roles: a text input with a suggestion list is a combobox.
    if (element.tagName === "INPUT") return element.type === "checkbox" ? "checkbox" : element.type === "range" ? "slider" : element.hasAttribute("list") ? "combobox" : "textbox";
    if (element.tagName === "SELECT") return "combobox-select";
    return null;
  };
  const candidates = [...body.querySelectorAll('[role="checkbox"], [role="switch"], [role="radiogroup"], [role="slider"], [role="combobox"], input[type="checkbox"], input[type="range"], input[list]')];
  const named = candidates.map((element) => ({ element, name: nameOf(element) }));
  // Exact names first, else names that start with the label; more than one either way is refused, not guessed.
  const exact = named.filter((entry) => entry.name === label);
  const hits = exact.length > 0 ? exact : named.filter((entry) => entry.name.startsWith(label));
  if (hits.length === 0) return null;
  if (hits.length > 1) return { role: null, name: label, value: undefined, error: `${hits.length} controls named ${JSON.stringify(label)}: ${hits.map((entry) => JSON.stringify(entry.name)).join(", ")}` };
  const { element, name } = hits[0];
  const role = roleOf(element);
  let value;
  if (role === "checkbox" || role === "switch") value = element.tagName === "INPUT" ? element.checked : element.getAttribute("aria-checked") === "true";
  else if (role === "radiogroup") {
    const checked = [...element.querySelectorAll('[role="radio"]')].filter((radio) => radio.getAttribute("aria-checked") === "true");
    if (checked.length !== 1) return { role, name, value: undefined, error: `${checked.length} checked radios` };
    const shown = text(checked[0]).replace(/ · (Theme|Default)$/, "");
    const choice = (choices ?? []).find((entry) => entry.label === shown);
    value = choice === undefined ? { unmapped: shown } : choice.value;
  } else if (role === "slider") value = Number(element.value ?? element.getAttribute("aria-valuenow"));
  else if (role === "combobox") {
    const typed = element.value ?? "";
    value = typed === "" ? null : typed;
  }
  return { role, name, value };
}

/** In the page: the Style section's select labelled `label` for the chosen component, as { value } ("" inherits), or null. */
function findComponentSelect({ label }) {
  const style = document.querySelector("[data-gnx-style]");
  if (style === null) return null;
  const select = [...style.querySelectorAll("label")].find((element) => element.querySelector("select") !== null && element.querySelector("span")?.textContent.trim() === label)?.querySelector("select");
  return select === undefined || select === null ? null : { role: "combobox-select", name: label, value: select.value };
}

if (STEP === "read") {
  const { path, label, choices, component } = PARAMS;
  if (typeof path !== "string" || typeof label !== "string") throw new Error("read needs PARAMS.path and PARAMS.label");
  const tab = tabOf(path);
  if (tab === null) throw new Error(`no settings tab for ${path}`);
  if (await openView(tab)) {
    let found;
    if (path.startsWith("genui.componentStyle.")) {
      if (typeof component !== "string") throw new Error("a component's style needs PARAMS.component");
      // The Style section's component chooser is a native select: choose the component, as a person does.
      const chooser = await until("the Style section's Component select", () => {
        const style = document.querySelector("[data-gnx-style]");
        const select = style === null ? null : [...style.querySelectorAll("label")].find((element) => element.firstChild?.textContent?.trim() === "Component")?.querySelector("select");
        if (select === undefined || select === null) return false;
        select.setAttribute("data-gnx-probe-chooser", "");
        return true;
      });
      if (chooser !== null) {
        await page.select("select[data-gnx-probe-chooser]", component);
        found = await until(`the ${label} select for ${component}`, findComponentSelect, { label });
        if (found !== null) found = { ...found, value: found.value === "" ? null : found.value };
      }
    } else {
      found = await until(`the control named ${JSON.stringify(label)}`, findControl, { label, choices: choices ?? null });
    }
    if (found !== null && found !== undefined) {
      out.role = found.role;
      out.name = found.name;
      out.value = found.value;
      expect("the control shows one value", found.error === undefined && found.value !== undefined && !(found.value !== null && typeof found.value === "object"), "a value", found.error ?? found.value);
    }
  }
}

JSON.stringify({ probe: "editors", step: STEP, pass: failures.length === 0, failures, ...out });
