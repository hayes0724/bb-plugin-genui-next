// Live check of the openui-lang code fence, for the live runner on a
// disposable BB instance (the runner passes `browser`, BASE and PARAMS).
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     path: "/projects/<p>/threads/<t>",  // a thread whose reply holds the two fences below
//     quietMs: 5000,                       // how long to watch requests after the fence appears, optional
//     timeoutMs: 25000,                    // how long to wait for the fence, optional
//   };
//
// The reply holds two hand-written fences:
//
//   root = CoreCardV1("Status", [CoreTextV1("All good.")])
//   root = UnknownWidget("x")
//
// The first must render as the core card, inside the message; the second
// must stay BB's source with the note naming the unknown component.
//
// Requests: every request the page makes is recorded from before it
// navigates. The fence counts as appeared at the start of the first poll that
// sees it rendered, so the window errs early. For `quietMs` from then, any
// request fails the probe except the host daemon's status poll (the
// instance's own realtime traffic). Data and blob URLs count as requests.
// Not seen here: WebSocket frames (the runner fails a run on a socket to
// another origin) and WebRTC UDP (the runner starts Chrome with non-proxied
// UDP disabled).
//
// DOM: inside a rendered fence only div, section, header, h3, p, span, ul and
// li, with class, role, aria-* and data-* attributes. One id is allowed: on
// the answers' status line (p, role status, data-gnx-answer-status), which
// its buttons name in aria-describedby, and only in the form React's useId
// gives on the client (:r0:, «r0» or _r_0_).
//
// Returns { probe, path, pass, failures: [{ check, expected, actual }], fence, requests }.
// Settings are never written.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.path !== "string") throw new Error("Prefix the script with const PARAMS = { path };");
const PATH = PARAMS.path;
const QUIET_MS = PARAMS.quietMs ?? 5000;
const TIMEOUT_MS = PARAMS.timeoutMs ?? 25000;
const CARD_TITLE = "Status";
const CARD_TEXT = "All good.";
const UNKNOWN_NOTE = "UnknownWidget is not a known component.";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");
const failures = [];
const expect = (check, ok, expected, actual) => {
  if (!ok) failures.push({ check, expected, actual });
  return ok;
};

const origin = new URL(BASE).origin;
/** server (the instance), daemon-status (its host daemon's poll), data, blob, daemon or other. */
const kindOf = (url) => {
  if (url.startsWith("data:")) return "data";
  if (url.startsWith("blob:")) return "blob";
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return "other";
  }
  if (parsed.origin === origin) return "server";
  if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") return parsed.pathname === "/status" ? "daemon-status" : "daemon";
  return "other";
};

const requests = [];
const onRequest = (request) => requests.push({ at: Date.now(), url: request.url(), type: request.resourceType() });

/** What the page shows of the fences. Runs in the page: self-contained. */
const report = (messageColumn) => {
  const TAGS = new Set(["DIV", "SECTION", "HEADER", "H3", "P", "SPAN", "UL", "LI"]);
  const REACT_ID = /^(?::r[0-9a-v]+:|«r[0-9a-v]+»|_r_[0-9a-v]+_)$/;
  const statusId = (element) =>
    element.tagName === "P" && element.getAttribute("role") === "status" && element.hasAttribute("data-gnx-answer-status") && REACT_ID.test(element.getAttribute("id") ?? "");
  const allowedAttribute = (element, name) =>
    name === "class" || name === "role" || name.startsWith("aria-") || name.startsWith("data-") || (name === "id" && statusId(element));
  const fences = [...document.querySelectorAll("[data-gnx-fence]")];
  const rendered = fences.filter((fence) => fence.getAttribute("data-gnx-fence-state") === "rendered");
  const sources = fences.filter((fence) => fence.getAttribute("data-gnx-fence-state") === "source");
  const outside = [];
  for (const fence of rendered) {
    for (const element of [fence, ...fence.querySelectorAll("*")]) {
      if (!TAGS.has(element.tagName)) outside.push(element.tagName.toLowerCase());
      for (const name of element.getAttributeNames()) if (!allowedAttribute(element, name)) outside.push(`${element.tagName.toLowerCase()}[${name}]`);
    }
  }
  return {
    rendered: rendered.map((fence) => ({
      inMessage: fence.closest(messageColumn) !== null,
      views: [...fence.querySelectorAll("[data-gnx-fence-view]")].map((view) => view.getAttribute("data-gnx-fence-view")),
      title: fence.querySelector('[data-gnx-fence-view="core.card"] h3')?.textContent ?? null,
      texts: [...fence.querySelectorAll('[data-gnx-fence-view="core.text"]')].map((text) => text.textContent),
    })),
    sources: sources.map((fence) => ({
      notes: [...fence.querySelectorAll("[data-gnx-fence-notes] li")].map((note) => note.textContent),
      code: [...fence.childNodes]
        .filter((node) => !(node.nodeType === 1 && node.hasAttribute("data-gnx-fence-notes")))
        .map((node) => node.textContent)
        .join(""),
    })),
    placeholders: document.querySelectorAll("[data-gnx-fence-placeholder]").length,
    outside,
  };
};

let appearedAt = null;
let final = null;
const started = Date.now();
page.on("request", onRequest);
try {
  await page.goto(`${origin}${PATH}`, { waitUntil: "networkidle2" });
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const before = Date.now();
    const seen = await page.evaluate(report, BB.messageColumn.css);
    if (seen.rendered.length > 0) {
      appearedAt = before;
      break;
    }
    if (Date.now() > deadline) {
      final = seen;
      break;
    }
    await sleep(250);
  }
  if (appearedAt !== null) {
    await sleep(QUIET_MS);
    final = await page.evaluate(report, BB.messageColumn.css);
  }
} finally {
  page.off("request", onRequest);
}

// ---- Assertions -------------------------------------------------------------------
const card = final.rendered[0];
if (expect("the card fence rendered", final.rendered.length === 1, 1, final.rendered.length)) {
  expect("the card is inside a message", card.inMessage, true, card.inMessage);
  expect(
    "the card shows the fence's title and text",
    card.title === CARD_TITLE && card.texts.length === 1 && card.texts[0] === CARD_TEXT && card.views.join(",") === "core.card,core.text",
    { title: CARD_TITLE, texts: [CARD_TEXT], views: ["core.card", "core.text"] },
    card,
  );
  expect("the rendered fence uses only the allowed elements and attributes", final.outside.length === 0, [], final.outside);
}
const unknown = final.sources.find((source) => source.code.includes("UnknownWidget"));
expect(
  "the unknown component's fence shows the source with its note",
  unknown !== undefined && unknown.notes.includes(UNKNOWN_NOTE),
  { notes: [UNKNOWN_NOTE] },
  unknown ?? final.sources,
);

const after = appearedAt === null ? [] : requests.filter((request) => request.at >= appearedAt);
const afterFence = after.filter((request) => kindOf(request.url) !== "daemon-status").map((request) => ({ url: request.url, type: request.type, kind: kindOf(request.url), atMs: request.at - appearedAt }));
if (appearedAt !== null) expect("no request after the fence appeared, other than the daemon's status poll", afterFence.length === 0, [], afterFence);

JSON.stringify(
  {
    probe: "fence",
    path: PATH,
    pass: failures.length === 0,
    failures,
    fence: { appearedAfterMs: appearedAt === null ? null : appearedAt - started, quietMs: QUIET_MS, ...final },
    requests: {
      beforeFence: appearedAt === null ? requests.length : requests.length - after.length,
      afterFence,
      realtimeAfterFence: after.length - afterFence.length,
    },
  },
  null,
  1,
);
