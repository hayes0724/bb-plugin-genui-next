// The capture's normaliser: what may go into a committed fixture of BB's DOM, and what refuses.
// Every machine value below is made up for the test.
import { describe, expect, it } from "vitest";
import { FIXED_INSTANT, normaliseRegions, type CaptureContext } from "./normalise.ts";

const CTX: CaptureContext = {
  runRoot: "/tmp/runs/r-17",
  home: "/tmp/runs/r-17/home",
  hostHome: "/tmp/home/dev",
  hostName: "box7",
  userName: "dev",
  origin: "http://127.0.0.1:41234",
  capturedAt: "2026-12-08T19:30:00.000Z",
};

const one = (html: string, ctx: CaptureContext = CTX) => normaliseRegions([["r", html]], ctx)[0][1];
const refusal = (html: string, ctx: CaptureContext = CTX) => {
  try {
    normaliseRegions([["r", html]], ctx);
  } catch (error) {
    return (error as Error).message;
  }
  return "no refusal";
};

describe("normaliseRegions", () => {
  it("N1: BB's ids and UUIDs become placeholders of their form, the same id the same across regions; an unknown prefix refuses", () => {
    // Thread ids here take BB's longer form (a body with a digit); the ten-character form is the event id's.
    const out = normaliseRegions(
      [
        ["sidebar", '<nav><a data-sidebar-thread-id="thr_k3m9x2pq7d42">a</a><a data-sidebar-thread-id="thr_8vnz4c2wht57">b</a></nav>'],
        ["timeline", '<div data-thread-id="thr_8vnz4c2wht57" data-request="5f0c6c1e-8a37-4bd2-9a54-0f6b2a7c9e11"><p data-timeline-row-id="evt_qwhzkmpcbn">x</p></div>'],
      ],
      CTX,
    );
    expect(out).toEqual([
      ["sidebar", '<nav><a data-sidebar-thread-id="thr_0001">a</a><a data-sidebar-thread-id="thr_0002">b</a></nav>'],
      ["timeline", '<div data-thread-id="thr_0002" data-request="00000000-0000-4000-8000-000000000001"><p data-timeline-row-id="evt_0001">x</p></div>'],
    ]);
    expect(refusal('<div data-x="zap_k3m9x2pq7d"></div>')).toBe('normaliseRegions: r div @data-x: an id of an unknown prefix zap_');
    // A field or word after a prefix is no id.
    expect(one('<div data-state="turn_started">run_requests</div>')).toBe('<div data-state="turn_started">run_requests</div>');
  });

  it("N1b: the editor's suggestion decoration ids (id_ and a random number) become id_0001, ..., the same id the same", () => {
    expect(one('<p><span data-decoration-id="id_1221144134">@L</span><span data-decoration-id="id_42">x</span><i data-for="id_1221144134"></i></p>')).toBe(
      '<p><span data-decoration-id="id_0001">@L</span><span data-decoration-id="id_0002">x</span><i data-for="id_0001"></i></p>',
    );
    // Only a whole token: a word ending in "id" is no id.
    expect(one('<div data-x="grid_12">valid_7</div>')).toBe('<div data-x="grid_12">valid_7</div>');
  });

  it("N2: React's generated ids map by first appearance, inside radix- ids too, so id and for/aria pairs still link", () => {
    const html = '<div><label for="_r_1a_">Name</label><input id="_r_1a_"><button aria-controls="radix-_r_7_">o</button><div id="radix-_r_7_" aria-labelledby="_r_1a_"></div></div>';
    expect(one(html)).toBe('<div><label for="_r_0_">Name</label><input id="_r_0_"><button aria-controls="radix-_r_1_">o</button><div id="radix-_r_1_" aria-labelledby="_r_0_"></div></div>');
  });

  it("N3: datetime and date-like titles, and relative times in text, become fixed values of the same form", () => {
    const html = '<ul><li><time datetime="2026-12-08T19:28:30.000Z" title="Dec 8, 2026, 7:28:30 PM">2m</time></li><li><span>3 hours ago</span><span>just now</span><span>5h</span></li></ul>';
    expect(one(html)).toBe('<ul><li><time datetime="2026-01-01T08:58:30.000Z" title="Jan 1, 2026, 8:58:30 AM">1m</time></li><li><span>1 hour ago</span><span>just now</span><span>1h</span></li></ul>');
    expect(FIXED_INSTANT).toBe("2026-01-01T09:00:00.000Z");
  });

  it("N3b: en-US numeric dates (a time element's default title) move with their time, across a day and a year too", () => {
    const html = '<p><time title="12/8/2026, 7:28:30 PM">a</time><time title="12/7/2026, 11:59 PM">b</time><span title="12/8/2026">c</span></p>';
    expect(one(html)).toBe('<p><time title="1/1/2026, 8:58:30 AM">a</time><time title="12/31/2025, 1:29 PM">b</time><span title="1/1/2026">c</span></p>');
  });

  it("N4: the Send later dialog's date and time inputs and its '<date> at <time>' text keep their relations, a year ahead still a year ahead", () => {
    const html = '<div role="dialog"><input type="date" value="2026-12-08" min="2026-12-08" max="2027-12-08"><input type="time" value="20:30"><p>Sends Tuesday, December 8, 2026 at 8:30 PM</p></div>';
    expect(one(html)).toBe('<div role="dialog"><input type="date" value="2026-01-01" min="2026-01-01" max="2027-01-01"><input type="time" value="10:00"><p>Sends Thursday, January 1, 2026 at 10:00 AM</p></div>');
  });

  it("N5: the run, its home, the host's home and the instance origin become placeholders, the longest first", () => {
    const html = '<div title="/tmp/runs/r-17/home/.bb/env/a.txt"><a href="http://127.0.0.1:41234/threads/x">t</a><span>/tmp/home/dev/notes.md</span><span>ws://127.0.0.1:41234/live</span><span>/tmp/runs/r-17/out</span></div>';
    // The run inside the home, not the home inside the run: still the longest first.
    expect(one("<p>/tmp/w/run-2/x /tmp/w/y</p>", { ...CTX, home: "/tmp/w", runRoot: "/tmp/w/run-2" })).toBe("<p>&lt;run&gt;/x &lt;home&gt;/y</p>");
    expect(one(html)).toBe('<div title="<home>/.bb/env/a.txt"><a href="http://bb.test/threads/x">t</a><span>&lt;host-home&gt;/notes.md</span><span>ws://bb.test/live</span><span>&lt;run&gt;/out</span></div>');
  });

  it("N6: the host and user names become host and user only in known places, as whole tokens; anywhere else they refuse", () => {
    const html = '<div class="device devtools"><span>box7</span><span title="dev">/var/dev/box7/x</span><div class="xterm"><div class="xterm-accessibility"><div>dev@box7:~$ ls</div></div></div><p>a device</p></div>';
    expect(one(html)).toBe('<div class="device devtools"><span>host</span><span title="user">/var/user/host/x</span><div class="xterm"><div class="xterm-accessibility"><div>user@host:~$ ls</div></div></div><p>a device</p></div>');
    expect(refusal("<div><p>made on box7 today</p></div>")).toBe("normaliseRegions: r div > p[0] (text): the host name");
    expect(refusal('<div><p data-who="dev and co"></p></div>')).toBe("normaliseRegions: r div > p[0] @data-who: the user name");
    // The prompt's shape is known only in the terminal.
    expect(refusal("<div><p>dev@box7:~$</p></div>")).toBe("normaliseRegions: r div > p[0] (text): the host name");
  });

  it("N7: an IP address, an email, a name@host, an IANA zone or a credential-looking value refuses, naming region and path", () => {
    const cases: Array<[string, string]> = [
      ['<div><span>10.1.2.3</span></div>', "div > span[0] (text): an IP address"],
      ['<div><span>fe80::1c2b:3d4e</span></div>', "div > span[0] (text): an IP address"],
      ['<div><a href="mailto:a.b@example.org">m</a></div>', "div > a[0] @href: an email address"],
      ["<div><span>ops@builder</span></div>", "div > span[0] (text): a name@host"],
      ["<div><span>Europe/Berlin</span></div>", "div > span[0] (text): a time zone other than UTC"],
      ['<div><span>sk-abcdefghijklmnop1234</span></div>', "div > span[0] (text): a credential-looking value"],
      ['<div><span data-k="aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE3"></span></div>', "div > span[0] @data-k: a credential-looking value"],
      ['<div><span>0123456789abcdef0123456789abcdef</span></div>', "div > span[0] (text): a credential-looking value"],
    ];
    for (const [html, why] of cases) expect(refusal(html), html).toBe(`normaliseRegions: r ${why}`);
    // What stays: loopback, UTC, a digest under its own name, a commit as a path segment, a time of day.
    expect(one('<div><span>127.0.0.1</span><span>Etc/UTC</span><link integrity="sha256-0123456789abcdef0123456789abcdef"><img src="/p/0123456789abcdef0123456789abcdef01234567/i.png"><span>10:30:00</span></div>'))
      .toBe('<div><span>127.0.0.1</span><span>Etc/UTC</span><link integrity="sha256-0123456789abcdef0123456789abcdef"><img src="/p/0123456789abcdef0123456789abcdef01234567/i.png"><span>10:30:00</span></div>');
  });

  it("N8: SVG path data and virtualiser layout numbers go; the svg, its attributes and class lists stay verbatim", () => {
    // The property is spelt in two parts: the plugin build's Tailwind scan reads this file, and the
    // bare word is a Tailwind utility and would add its rule to the plugin's stylesheet.
    const move = "trans" + "form";
    const html = `<div class="mx-auto animate-shine group/turn_k3m9x2pq7d"><svg data-icon="check" viewBox="0 0 24 24"><path d="M5 12l5 5L20 7" stroke="currentColor"></path></svg><div style="position: absolute; ${move}: translateY(1234.5px); height: 812px; width: 100%;">x</div></div>`;
    expect(one(html)).toBe(`<div class="mx-auto animate-shine group/turn_k3m9x2pq7d"><svg data-icon="check" viewBox="0 0 24 24"><path stroke="currentColor"></path></svg><div style="position: absolute; ${move}: translateY(0px); height: 0px; width: 100%;">x</div></div>`);
  });

  it("N9: a data: URL's payload goes, its media type and the url() around it stay, in computed styles and attributes alike", () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAIAAAAACCAYAAACQRtQYAAAACGFjVEwAAAAeAAAAAFad6fMAAAAaZmNUTAAAAAAAAACAAAAAAgAAAAAAAAAAAAEAHgAAHd4J";
    const computed = (mask: string) => `<div data-computed="${JSON.stringify({ "mask-image": mask, opacity: "0.5" }).replaceAll('"', "&quot;")}"></div>`;
    expect(one(computed(`url("data:image/png;base64,${png}")`))).toBe(computed('url("data:image/png;base64,<data>")'));
    expect(one(computed(`url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1 1'><rect width='1' height='1'/></svg>")`))).toBe(computed('url("data:image/svg+xml;utf8,<data>")'));
    expect(one(`<img src="data:image/png;base64,${png}">`)).toBe('<img src="data:image/png;base64,<data>">');
  });

  it("keeps the captured computed styles: colours, a font alias of 16 hex, padding and gap numbers", () => {
    const html = '<div data-computed="{&quot;font-family&quot;:&quot;gnx-font-0123456789abcdef&quot;,&quot;color&quot;:&quot;rgba(10, 20, 30, 0.5)&quot;,&quot;padding&quot;:&quot;4px 8px&quot;,&quot;gap&quot;:&quot;12px&quot;}"></div>';
    expect(one(html)).toBe(html);
  });

  it("is idempotent: a normalised capture, read as one taken at the fixed instant, comes back unchanged", () => {
    const regions: Array<[string, string]> = [
      ["a", '<div data-thread-id="thr_k3m9x2pq7d42" title="Dec 8, 2026, 7:28:30 PM"><label for="_r_1a_">n</label><input id="_r_1a_" type="date" value="2026-12-08"><span>box7</span></div>'],
      ["b", '<div class="xterm"><div class="xterm-accessibility">dev@box7:~$</div><span>/tmp/home/dev/x</span><time datetime="2026-12-08T19:28:30.000Z">2m</time></div>'],
    ];
    const once = normaliseRegions(regions, CTX);
    expect(normaliseRegions(once, { ...CTX, capturedAt: FIXED_INSTANT })).toEqual(once);
  });

  it("refuses a region that is not one root element", () => {
    expect(refusal("<p>a</p><p>b</p>")).toBe("normaliseRegions: r: a region is one root element, not 2 nodes");
  });
});
