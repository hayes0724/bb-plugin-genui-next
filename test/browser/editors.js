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
// Returns { probe: "editors", step, pass, failures, value, role, name }.
//
// write (PARAMS: the read's, plus `value`) finds the same control the same way
// and changes it as a person does, then reads it back until it shows `value`:
//   checkbox or switch  → clicked when it shows the other state
//   radiogroup          → the radio whose label is `value`'s label in `choices`
//   slider              → set and committed as the range input's own input event
//   combobox            → the family typed (null clears it) and committed with Enter
//   a component's style → the component chosen, then the leaf's select set
//                         (null is its first, empty choice: inherit)
//   genui.components.<id> → in the Components section, the row selected, then
//                         "Turn on selected" or "Turn off selected" and the
//                         confirmation panel's button, when the panel says the
//                         batch changes this one component (`value` is true or false);
//                         read back from the row's status ("Inactive · turned
//                         off" is false, any other status true)
// It reports what the control shows after the change, and the page's alerts.
// It does not wait for the save: an editor may save after a debounce, so the
// caller reads the plugin's value (appearance.get) until it holds.
//
// upload (PARAMS: { step: "upload", kind, file, ... }) uses the view's own
// file input, as "Choose a video or image file" or "Choose a font file" does:
//   kind "background" → the file, then "Use <name>" for its entry (`name`: the
//                       entry the editor names it, the file's name without
//                       its extension); done when that entry is in use. The
//                       upload must be the only entry of its name: one more
//                       than before, and exactly one after
//   kind "font"       → the file, `family`, `weight` and `style` in "Add a
//                       font", then "Add font"; done at "Added <family>."
// `file` is a path the browser can read (the runner's copy inside its run).
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.step !== "string") throw new Error("Prefix the script with const PARAMS = { step, ... };");
const STEP = PARAMS.step;
if (!["read", "write", "upload"].includes(STEP)) throw new Error(`PARAMS.step must be read, write or upload, not ${STEP}`);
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
function findControl({ label, choices, mark = false }) {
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
  // A write acts on the control it found: marked for the next call, one at a time.
  if (mark) {
    for (const old of document.querySelectorAll("[data-gnx-probe-target]")) old.removeAttribute("data-gnx-probe-target");
    element.setAttribute("data-gnx-probe-target", "");
  }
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

/** Chooses `component` in the Style section's Component select, as a person does; false when it never shows. */
async function chooseComponent(component) {
  const chooser = await until("the Style section's Component select", () => {
    const style = document.querySelector("[data-gnx-style]");
    const select = style === null ? null : [...style.querySelectorAll("label")].find((element) => element.firstChild?.textContent?.trim() === "Component")?.querySelector("select");
    if (select === undefined || select === null) return false;
    select.setAttribute("data-gnx-probe-chooser", "");
    return true;
  });
  if (chooser === null) return false;
  await page.select("select[data-gnx-probe-chooser]", component);
  return true;
}

/**
 * In the page: the change a person makes on the marked control, toward `value`. A range input and a
 * text input are set through the element's own value setter and their input event (as typing or
 * dragging does), a family committed with Enter; a switch or a radio is clicked.
 */
function changeControl({ role, value, choices }) {
  const element = document.querySelector("[data-gnx-probe-target]");
  if (element === null) return "the control is gone";
  const text = (node) => (node?.textContent ?? "").replace(/\s+/g, " ").trim();
  const setValue = (input, next) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, next);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  if (role === "checkbox" || role === "switch") {
    const on = element.tagName === "INPUT" ? element.checked : element.getAttribute("aria-checked") === "true";
    if (on !== value) element.click();
    return null;
  }
  if (role === "radiogroup") {
    const label = (choices ?? []).find((choice) => choice.value === value)?.label;
    if (label === undefined) return `no choice for ${JSON.stringify(value)}`;
    const radio = [...element.querySelectorAll('[role="radio"]')].find((entry) => text(entry).replace(/ · (Theme|Default)$/, "") === label);
    if (radio === undefined) return `no radio labelled ${JSON.stringify(label)}`;
    radio.click();
    return null;
  }
  if (role === "slider") {
    setValue(element, String(value));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return null;
  }
  if (role === "combobox") {
    element.focus();
    setValue(element, value === null ? "" : String(value));
    element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    return null;
  }
  return `no way to change a ${role}`;
}

/** In the page: the open view's alerts, as text. */
const alertsNow = () => [...document.querySelectorAll('[role="alert"]')].map((element) => element.textContent.replace(/\s+/g, " ").trim()).filter((text) => text !== "");

/** In the page: sets a form field (by its wrapping label's first text) through its own setter and event. */
function setLabelled({ scope, label, value }) {
  const field = [...document.querySelectorAll(`${scope} label`)].find((element) => element.firstChild?.textContent?.trim() === label)?.querySelector("input, select");
  if (field === undefined || field === null) return false;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, value);
  field.dispatchEvent(new Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  return true;
}

/** Sets the file input labelled `label` to `file` through the page's own upload, as a file chooser does. */
async function chooseFile(label, file) {
  // genui-next's own file inputs, found by their label in code: "Choose a video or image file" (Background)
  // or "Choose a font file" (Fonts).
  const shown = await until(`the ${label} input`, (name) => [...document.querySelectorAll('input[type="file"]')].some((field) => field.getAttribute("aria-label") === name), label);
  if (shown === null) return false;
  // The input marked with the probe's own attribute, so the handle is taken by it.
  await page.evaluate((name) => {
    for (const field of document.querySelectorAll('input[type="file"]')) field.toggleAttribute("data-gnx-probe-file", field.getAttribute("aria-label") === name);
  }, label);
  const input = await page.$("[data-gnx-probe-file]");
  if (input === null) return false;
  await input.uploadFile(file);
  return true;
}

if (STEP === "write") {
  const { path, label, choices, component, value } = PARAMS;
  if (typeof path !== "string") throw new Error("write needs PARAMS.path");
  if (!Object.hasOwn(PARAMS, "value")) throw new Error("write needs PARAMS.value");
  const tab = tabOf(path);
  if (tab === null) throw new Error(`no settings tab for ${path}`);
  if (await openView(tab)) {
    if (path.startsWith("genui.components.")) {
      // The Components section: the row selected, the batch action, then the confirmation panel's button.
      if (typeof component !== "string" || typeof value !== "boolean") throw new Error("a component's on/off needs PARAMS.component and a boolean PARAMS.value");
      const verb = value ? "Turn on" : "Turn off";
      const row = `[data-gnx-component="${component}"]`;
      await page.evaluate(setLabelled, { scope: "[data-gnx-components]", label: "Search", value: component });
      if ((await until(`the ${component} row`, (sel) => document.querySelector(sel) !== null, row)) !== null) {
        // The selection outlasts a write: the row is checked only when it is not already.
        await page.evaluate((sel) => {
          const box = document.querySelector(`${sel} button[role="checkbox"]`);
          if (box.getAttribute("aria-checked") !== "true") box.click();
        }, row);
        const asked = await page.evaluate((name) => {
          const button = [...document.querySelectorAll("[data-gnx-components] button")].find((element) => element.textContent.trim() === `${name} selected`);
          button?.click();
          return button !== undefined;
        }, verb);
        expect(`the "${verb} selected" action`, asked, true, asked);
        // The panel names how many components the batch changes: this one alone, or the write fails.
        const title = asked ? await until("the confirmation panel", () => document.querySelector("[data-gnx-manager-panel]")?.getAttribute("aria-label") ?? false) : null;
        const alone = title !== null && expect("the batch changes this component alone", title === `${verb} 1 component`, `${verb} 1 component`, title);
        const confirmed = alone && (await until("the confirmation panel's button", (name) => {
          const button = [...document.querySelectorAll("[data-gnx-manager-panel] button")].find((element) => element.textContent.trim().startsWith(name));
          button?.click();
          return button !== undefined;
        }, verb)) !== null;
        if (confirmed) {
          await until("the confirmation panel closed", () => document.querySelector("[data-gnx-manager-panel]") === null);
          // Read back from the row's status: "Inactive · turned off" is this component off, anything else on.
          const off = "Inactive · turned off";
          const status = () => page.evaluate((sel) => document.querySelector(`${sel} [data-gnx-status]`)?.textContent.trim() ?? null, row);
          const started = Date.now();
          let shown = await status();
          while ((shown === off) === value && Date.now() - started < TIMEOUT_MS) {
            await sleep(150);
            shown = await status();
          }
          out.value = shown === null ? undefined : shown !== off;
          out.status = shown;
          expect("the row shows the value written", out.value === value, value, shown);
        }
      }
      await page.evaluate(setLabelled, { scope: "[data-gnx-components]", label: "Search", value: "" });
    } else if (path.startsWith("genui.componentStyle.")) {
      if (typeof label !== "string" || typeof component !== "string") throw new Error("a component's style needs PARAMS.label and PARAMS.component");
      if (await chooseComponent(component)) {
        const shown = await until(`the ${label} select for ${component}`, (name) => {
          const style = document.querySelector("[data-gnx-style]");
          const select = [...(style?.querySelectorAll("label") ?? [])].find((element) => element.querySelector("select") !== null && element.querySelector("span")?.textContent.trim() === name)?.querySelector("select");
          if (select === undefined || select === null) return false;
          select.setAttribute("data-gnx-probe-target", "");
          return true;
        }, label);
        if (shown !== null) {
          await page.select("select[data-gnx-probe-target]", value === null ? "" : String(value));
          // Read back, from here: the select is the store's answer, so it shows the old value until the write lands.
          const valueOf = (found) => (found === null ? undefined : found.value === "" ? null : found.value);
          const started = Date.now();
          let now = valueOf(await page.evaluate(findComponentSelect, { label }));
          while (now !== (value ?? null) && Date.now() - started < TIMEOUT_MS) {
            await sleep(150);
            now = valueOf(await page.evaluate(findComponentSelect, { label }));
          }
          out.value = now;
          expect("the select shows the value written", now === (value ?? null), value ?? null, now ?? null);
        }
      }
    } else {
      if (typeof label !== "string") throw new Error("write needs PARAMS.label");
      const found = await until(`the control named ${JSON.stringify(label)}`, findControl, { label, choices: choices ?? null, mark: true });
      if (found !== null && expect("one control has the name", found.error === undefined, "one control", found.error)) {
        out.role = found.role;
        out.name = found.name;
        const problem = await page.evaluate(changeControl, { role: found.role, value, choices: choices ?? null });
        if (expect("the control could be changed", problem === null, "changed", problem)) {
          // Read back, from here: the control must come to show the value (a number to within rounding).
          const same = (a, b) => (typeof a === "number" && typeof b === "number" ? Math.abs(a - b) < 1e-9 : a === b);
          const started = Date.now();
          let now = await page.evaluate(findControl, { label, choices: choices ?? null });
          while (!same(now?.value, value) && Date.now() - started < TIMEOUT_MS) {
            await sleep(150);
            now = await page.evaluate(findControl, { label, choices: choices ?? null });
          }
          out.value = now?.value;
          expect("the control shows the value written", same(out.value, value), value, out.value ?? null);
        }
      }
    }
    const alerts = await page.evaluate(alertsNow);
    out.alerts = alerts;
    expect("no alert in the view", alerts.length === 0, [], alerts);
  }
} else if (STEP === "upload") {
  const { kind, file } = PARAMS;
  if (typeof file !== "string" || !file.startsWith("/")) throw new Error("upload needs PARAMS.file, an absolute path");
  if (kind === "background") {
    const name = PARAMS.name ?? file.slice(file.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
    // The upload is the one new entry of its name: counted before and after, so an entry of that name
    // already in the library can neither stand in for it nor be the one made active.
    const entries = (entry) => document.querySelectorAll(`button[aria-label="Use ${entry}"]`).length;
    if (await openView("Background")) {
      const before = await page.evaluate(entries, name);
      if (await chooseFile("Choose a video or image file", file)) {
        const listed = await until(`the entry "${name}"`, (arg) => document.querySelectorAll(`button[aria-label="Use ${arg.name}"]`).length > arg.before, { name, before });
        const after = listed === null ? before : await page.evaluate(entries, name);
        out.entries = { before, after };
        if (listed !== null && expect(`exactly one entry named "${name}" after the upload`, after === 1, 1, after)) {
          await page.evaluate((entry) => document.querySelector(`button[aria-label="Use ${entry}"]`).click(), name);
          const used = await until(`"${name}" in use`, (entry) => document.querySelector(`button[aria-label="Use ${entry}"]`)?.disabled === true, name);
          out.name = name;
          out.used = used !== null;
        }
      }
    }
  } else if (kind === "font") {
    const { family, weight, style } = PARAMS;
    if (typeof family !== "string" || typeof weight !== "string" || typeof style !== "string") throw new Error("a font upload needs PARAMS.family, weight and style");
    const form = 'form[aria-label="Add a font"]';
    if (await openView("Fonts") && (await chooseFile("Choose a font file", file))) {
      for (const [field, value] of [["Family", family], ["Weight", weight], ["Style", style]]) {
        const set = await page.evaluate(setLabelled, { scope: form, label: field, value });
        expect(`the ${field} field`, set, true, set);
      }
      // The role fields (the leaves of the Fonts view, outside the add form): an add sets no role.
      const roles = () => Object.fromEntries([...document.querySelectorAll('[data-gnx-leaf^="fonts."]')].map((leaf) => [leaf.getAttribute("data-gnx-leaf"), leaf.querySelector("input")?.value ?? null]));
      const rolesBefore = await page.evaluate(roles);
      await page.evaluate((sel) => [...document.querySelectorAll(`${sel} button[type="submit"]`)].find((button) => button.textContent.trim() === "Add font")?.click(), form);
      // The add's outcome is the editor's own: its status carries data-gnx-add-outcome, "added" or
      // "exists" (a face the library already holds, as a theme's install promotes its faces). Choosing
      // the file cleared any earlier message, so the status seen now is this add's. Its words are
      // checked as a row of their own, never read for the outcome.
      const outcome = await until("the add's outcome (data-gnx-add-outcome)", (sel) => document.querySelector(`${sel} [role="status"][data-gnx-add-outcome]`)?.getAttribute("data-gnx-add-outcome") ?? null, form);
      out.family = family;
      out.outcome = outcome;
      if (outcome !== null) {
        // The face as the library stores it: a weight range's one space ("100 900"), shown with an en
        // dash in the Designer's words ("Inter (100–900, normal) is already available").
        const stored = weight.trim().split(/\s+/).join(" ");
        // An add's words ("Added <family>.") say nothing the outcome does not; the runner checks the face
        // it added through fonts.get. An exists answer's words name the face, and are checked.
        let named = outcome === "added";
        if (outcome === "exists") {
          const exists = `${family} (${stored.replace(" ", "–")}, ${style}) is already available`;
          const said = await page.evaluate((sel) => document.querySelector(`${sel} [role="status"][data-gnx-add-outcome]`)?.textContent.trim() ?? null, form);
          const wording = expect("the status names the face already there", said === exists, exists, said);
          // The one row marked (by its Remove button), read before any other add or remove clears the mark:
          // the face the library returned.
          const marked = await page.evaluate(() => [...document.querySelectorAll("li[data-gnx-face-existing]")].map((row) => row.querySelector('button[aria-label^="Remove "]')?.getAttribute("aria-label") ?? null));
          named = expect("the library marks that face's row, and only it", marked.length === 1 && marked[0] === `Remove ${family} ${stored} ${style}`, [`Remove ${family} ${stored} ${style}`], marked) && wording;
        } else if (outcome !== "added") {
          expect("the add's outcome is added or exists", false, ["added", "exists"], outcome);
        }
        out.added = !named ? false : outcome === "added" ? true : "exists";
        const rolesAfter = await page.evaluate(roles);
        expect("the role fields keep their values", JSON.stringify(rolesAfter) === JSON.stringify(rolesBefore), rolesBefore, rolesAfter);
      } else {
        out.added = false;
      }
    }
  } else {
    throw new Error(`PARAMS.kind must be background or font, not ${kind}`);
  }
  const alerts = await page.evaluate(alertsNow);
  out.alerts = alerts;
  // An "exists" answer is a status, not an alert, so any alert fails the upload.
  expect("no alert in the view", alerts.length === 0, [], alerts);
} else if (STEP === "read") {
  const { path, label, choices, component } = PARAMS;
  if (typeof path !== "string" || typeof label !== "string") throw new Error("read needs PARAMS.path and PARAMS.label");
  const tab = tabOf(path);
  if (tab === null) throw new Error(`no settings tab for ${path}`);
  if (await openView(tab)) {
    let found;
    if (path.startsWith("genui.componentStyle.")) {
      if (typeof component !== "string") throw new Error("a component's style needs PARAMS.component");
      // The Style section's component chooser is a native select: choose the component, as a person does.
      if (await chooseComponent(component)) {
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
