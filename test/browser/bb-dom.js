// BB 0.51's DOM as the browser probes select it: one entry per hook, each with the fixture regions
// (test/browser/fixtures/bb-0.51.0/) it must match in and how many times: a count, "some" (one or
// more), or 0. bb-dom.test.ts checks every entry against the captured fixtures.
//
// The runner and the probe tests put this file before each probe, so a probe's own code reads
// BB.<entry>.css. An evaluate callback runs in the page, where BB does not exist: pass it the
// selector as an argument, page.evaluate((sel) => …, BB.entry.css), never name BB inside it.
const BB = Object.freeze({});
