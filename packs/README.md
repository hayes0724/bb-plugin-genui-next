# Packs you can import

Declarative component packs and Custom definitions that ship with GenUI
Next but are not built in. Nothing here is bundled: you bring a file in with
the CLI or with Settings → Generative UI → Components.

| File | What it is |
|---|---|
| `reports.json` | The **Reports** pack: `reports/test-counts@1` (`ReportsTestCountsV1`) and `reports/test-table@1` (`ReportsTestTableV1`). Both are recipes over Core and Interactive, so they need no code of their own. |
| `tests-summary.json` | A **Custom** definition, `custom/tests-summary@1` (`CustomTestsSummaryV1`): a card with a test run's counts, a `details` slot and a button that asks for a rerun. It uses Reports, so import that first. |

## Bringing them in

From a checkout of this repository:

```sh
bb genui-next genui library import packs/reports.json
bb genui-next genui component save packs/tests-summary.json
bb genui-next genui library enable reports custom
```

- Importing a pack does not turn it on: `library enable` does.
- Settings → Generative UI → Components does the same with Add library… and
  Add custom component….

## A reply that uses them

`genui_prepare` reads a vitest or jest JSON report and answers with a block
whose last line is `rows = [...]`, and whose second line gives the counts.
A reply can keep that line and pass the rows to the Reports table inside the
summary:

```
root = CustomTestsSummaryV1("Tests", 4, 32, 2, [table, source], "Please rerun the 4 failing tests.")
table = ReportsTestTableV1(rows, "Showing 38 of 38, failures first.")
source = CoreTextV1("Source: thread storage reports/vitest.json")
rows = [["failed", "invoice › applies a credit note to the right lines", "src/invoice.test.ts:33", "AssertionError: expected 120.5 to equal 118"], …]
```

## Table columns

The Reports table's columns are fixed: Status, Test, Where, Message. They
are the ones `genui_prepare` writes, and a test keeps the two the same.
Changing them is a breaking change for Reports: it needs a new major
(`reports/test-table@2`) and alias.

## Editing the summary

- **A compatible edit** keeps the name, major and alias. Examples:
  - changing a literal, such as the button's label;
  - adding a trailing optional prop.

  Saving it raises the definition revision. Replies already sent keep
  rendering, and a button already picked stays picked.
- **A breaking edit** has to be saved under a new major and a new alias.
  Examples:
  - changing a prop's type;
  - reordering props.

  The old major stays until you remove it. An old alias never names a
  different component.
- **Saving a removed summary back** follows the same rule against its
  last revision. After a revision that added `layout`, saving the first
  file back is refused, because it drops `layout`. Save the latest
  definition instead.
