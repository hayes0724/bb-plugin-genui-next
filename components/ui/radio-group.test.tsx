// @vitest-environment jsdom
// The shared radio group: one tab stop on the checked choice, and the arrow
// keys, Home and End move to a choice, select it and report it (wrapping as
// native radios do), with BB's focus ring on each choice.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RadioGroup } from "./radio-group";

afterEach(cleanup);

const OPTIONS = [
  { value: "a", label: "Alpha" },
  { value: "b", label: "Beta" },
  { value: "c", label: "Gamma" },
] as const;
type Value = (typeof OPTIONS)[number]["value"];

/** The group as an editor holds it: the value is state, and each change is reported. */
function Harness({ initial, onChange }: { initial: Value; onChange: (value: Value) => void }) {
  const [value, setValue] = useState<Value>(initial);
  return (
    <>
      <button type="button">before</button>
      <RadioGroup
        label="Letter"
        value={value}
        options={OPTIONS}
        onChange={(next) => {
          setValue(next);
          onChange(next);
        }}
      />
      <button type="button">after</button>
    </>
  );
}

function mount(initial: Value = "a") {
  const onChange = vi.fn();
  render(<Harness initial={initial} onChange={onChange} />);
  const group = screen.getByRole("radiogroup", { name: "Letter" });
  const radio = (label: string) => within(group).getByRole("radio", { name: label });
  const checked = () => within(group).getAllByRole("radio").filter((choice) => choice.getAttribute("aria-checked") === "true").map((choice) => choice.textContent);
  const stops = () => within(group).getAllByRole("radio").map((choice) => choice.tabIndex);
  return { onChange, group, radio, checked, stops };
}

describe("RadioGroup", () => {
  it("has one tab stop, on the checked choice", () => {
    const { stops, checked } = mount("b");
    expect(checked()).toEqual(["Beta"]);
    expect(stops()).toEqual([-1, 0, -1]);
  });

  // From the focused choice, a key: where focus and the selection land, and what is reported.
  it.each([
    ["Alpha", "ArrowRight", "Beta"],
    ["Alpha", "ArrowDown", "Beta"],
    ["Beta", "ArrowLeft", "Alpha"],
    ["Beta", "ArrowUp", "Alpha"],
    ["Gamma", "ArrowRight", "Alpha"],
    ["Gamma", "ArrowDown", "Alpha"],
    ["Alpha", "ArrowLeft", "Gamma"],
    ["Alpha", "ArrowUp", "Gamma"],
    ["Beta", "Home", "Alpha"],
    ["Beta", "End", "Gamma"],
  ])("from %s, %s moves to, selects and reports %s", async (from, key, to) => {
    const value = OPTIONS.find((option) => option.label === from)!.value;
    const { radio, checked, stops, onChange } = mount(value);
    radio(from).focus();
    await act(async () => fireEvent.keyDown(radio(from), { key }));
    expect(document.activeElement).toBe(radio(to));
    expect(checked()).toEqual([to]);
    expect(onChange.mock.calls).toEqual([[OPTIONS.find((option) => option.label === to)!.value]]);
    expect(stops().filter((stop) => stop === 0)).toHaveLength(1);
    expect(radio(to).tabIndex).toBe(0);
  });

  it.each([
    ["Alpha", "Home"],
    ["Gamma", "End"],
  ])("from %s, %s stays and reports nothing: the choice is already checked", async (from, key) => {
    const value = OPTIONS.find((option) => option.label === from)!.value;
    const { radio, checked, onChange } = mount(value);
    radio(from).focus();
    await act(async () => fireEvent.keyDown(radio(from), { key }));
    expect(document.activeElement).toBe(radio(from));
    expect(checked()).toEqual([from]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each(["a", "Enter", "Tab", "PageDown"])("leaves %s alone", async (key) => {
    const { radio, checked, onChange } = mount("b");
    radio("Beta").focus();
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    await act(async () => void radio("Beta").dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(radio("Beta"));
    expect(checked()).toEqual(["Beta"]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("prevents the page from scrolling on the keys it uses", async () => {
    const { radio } = mount("a");
    radio("Alpha").focus();
    const event = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
    await act(async () => void radio("Alpha").dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
  });

  it("selects and reports a clicked choice", async () => {
    const { radio, checked, stops, onChange } = mount("a");
    await act(async () => fireEvent.click(radio("Gamma")));
    expect(checked()).toEqual(["Gamma"]);
    expect(stops()).toEqual([-1, -1, 0]);
    expect(onChange.mock.calls).toEqual([["c"]]);
  });

  it("shows BB's focus ring on each choice when the keyboard reaches it", () => {
    const { group } = mount();
    for (const choice of within(group).getAllByRole("radio")) {
      expect(choice.className.split(/\s+/)).toEqual(
        expect.arrayContaining(["focus-visible:outline-none", "focus-visible:ring-2", "focus-visible:ring-ring", "focus-visible:ring-offset-1", "focus-visible:ring-offset-background"]),
      );
    }
  });

  it("passes a description to the group", () => {
    render(<RadioGroup label="Letter" value="a" options={OPTIONS} onChange={() => {}} describedBy="hint-1 note-2" />);
    expect(screen.getByRole("radiogroup", { name: "Letter" }).getAttribute("aria-describedby")).toBe("hint-1 note-2");
  });

  it("has no description attribute without one", () => {
    render(<RadioGroup label="Letter" value="a" options={OPTIONS} onChange={() => {}} />);
    expect(screen.getByRole("radiogroup", { name: "Letter" }).hasAttribute("aria-describedby")).toBe(false);
  });
});
