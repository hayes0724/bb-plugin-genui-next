// The approval card chat.js's APPROVAL_SAMPLE puts in BB's banner stack: BB 0.51's own, from the
// banner.approval capture, so the live check never builds BB markup by hand. It leaves out what the
// capture added (data-computed, data-computed-before, data-computed-bb) and the card's inline style:
// BB's own script sets the card's max-height as it lays the footer out (the capture has 0px), and a
// copy outside that script would keep it and show nothing. Run it to print the card as a JS string:
//
//   const APPROVAL_SAMPLE = $(node test/browser/approval-card.ts);
import { JSDOM } from "jsdom";
import { fileURLToPath } from "node:url";
import { BB, bbPage } from "./bb-page.ts";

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
  return card.outerHTML;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(approvalCard()));
