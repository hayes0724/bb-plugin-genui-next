// The approval card chat.js's APPROVAL_SAMPLE puts in BB's banner stack: BB 0.51's own, from the
// banner.approval capture, so the live check never builds BB markup by hand. It leaves out what the
// capture added (data-computed, data-computed-before, data-computed-bb), and what BB's sticky-footer
// hook sets on the card at run time: its inline max-height (the capture has 0px, which would hide a
// copy for good) and data-sticky-footer-flex (with which the copy would take a share of the real
// cards' height). React's ids (and the attributes that name them) become the probe's own, so they
// cannot clash with a live card's. Run it to print the card as a JS string:
//
//   const APPROVAL_SAMPLE = $(node test/browser/approval-card.ts);
import { JSDOM } from "jsdom";
import { fileURLToPath } from "node:url";
import { BB, bbPage } from "./bb-page.ts";

/** Attributes that name an element by id. */
const ID_REFERENCES = ["aria-controls", "aria-labelledby", "aria-describedby", "aria-owns", "for"];

/** BB 0.51's approval card, as markup. Read in a document of its own, so the caller's page is untouched. */
export function approvalCard(): string {
  const { document } = new JSDOM("").window;
  bbPage("banner.approval", [], { document });
  const card = document.querySelector(BB.approvalBanner!.css);
  if (card === null) throw new Error("the banner.approval capture has no approval card");
  for (const el of [card, ...card.querySelectorAll("*")]) {
    for (const name of el.getAttributeNames()) if (name.startsWith("data-computed")) el.removeAttribute(name);
  }
  card.removeAttribute("style");
  card.removeAttribute("data-sticky-footer-flex");
  const renamed = new Map<string, string>();
  for (const el of [card, ...card.querySelectorAll("[id]")]) {
    if (el.id === "") continue;
    renamed.set(el.id, `gnx-probe-${renamed.size + 1}`);
    el.id = renamed.get(el.id)!;
  }
  for (const el of [card, ...card.querySelectorAll("*")]) {
    for (const name of ID_REFERENCES) {
      const value = el.getAttribute(name);
      if (value !== null) el.setAttribute(name, value.split(/\s+/).map((id) => renamed.get(id) ?? id).join(" "));
    }
  }
  return card.outerHTML;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(approvalCard()));
