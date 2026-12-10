---
name: genui-next
description: Drive the GenUI Next plugin's customizations from the `bb genui-next` CLI. Use when the user asks to set, change, check, or troubleshoot the animated background behind New thread and thread screens, to add, switch, rename, or remove a background video or image, to turn the chat restyle or one of its parts (such as the prompt bar, user bubbles or code chips) on or off, to set the interface, code or terminal font or add a font from a file or by URL, or to check, preview, retry or reset how a theme plugin's preset is applied, to read GenUI Next's whole status or reset its whole appearance, or to check generative UI fence source or print a component's examples as fence source.
---

# GenUI Next

GenUI Next is a BB plugin for UI customizations. Each customization is a
feature with its own `bb genui-next <feature>` command group and its own view
on the GenUI Next settings page (Settings → Installed plugins → GenUI Next). Four
features ship today: **background**, **chat**, **fonts** and **genui** (generative UI
components in agent replies). The **theme** commands show
and steer how a theme plugin's preset is applied to them; the settings page
opens on the matching Theme view, which shows each setting's source and resets
it.

```
bb genui-next <feature> <command> [options]
bb genui-next --help
bb genui-next background --help
```

Every command accepts `--json`. On failure it exits non-zero, prints readable
text on stderr, and with `--json` also prints
`{"ok":false,"error":{"code":"…","message":"…","hint":"…"}}` on stdout. Branch
on `error.code`, not on the message. Usage errors (a missing argument, an
unknown option, a bad value, options that cannot go together) exit 2 in every
command; a refused change exits 1.

## Background

A muted, looping video or a still image plays behind the New thread screen and
behind a thread's timeline. The reading column stays opaque, the media shows in
the margins, and the sidebar, top bar, and right panel stay solid. There is one
active entry for the whole app. Every entry is downloaded or uploaded once and
stored on the BB server; nothing streams from the source URL at playback time.

### Commands

| Command | Effect |
| --- | --- |
| `bb genui-next background status` | Settings, the active entry, and the library size. |
| `bb genui-next background list` | Every entry, newest first: id, name, kind, size. `*` marks the active one. |
| `bb genui-next background use <id-or-name>` | Make an entry the active background. A name is matched exactly, ignoring case. |
| `bb genui-next background add <url> [--name <name>]` | Download a video or image, add it to the library, and make it active. |
| `bb genui-next background rename <id-or-name> <name>` | Rename a library entry. |
| `bb genui-next background remove <id-or-name>` | Delete an entry. Removing the active one leaves no background. |
| `bb genui-next background enable` | Turn the background on (`enabled` = true). |
| `bb genui-next background disable` | Turn it off. The library is kept. |
| `bb genui-next background set <key> <value>` | Change one setting. See the table below. |
| `bb genui-next background reset` | Restore every setting to its default. The library and the active entry are kept. |

`add` takes up to 60 seconds. It accepts `http` and `https` URLs only, follows at
most 5 redirects, and refuses loopback, link-local, and private-network
addresses, so a URL that points at the BB server or the LAN fails. The type is
decided from the file's first bytes, never from its extension or the remote
`Content-Type`. `--name` is up to 120 characters; without it the name is the
decoded last path segment of the URL without its extension, or `Background <n>`.

Adding a file from disk is done in the settings page (drop a file or choose
one); there is no CLI command for it.

### Settings

Set with `bb genui-next background set <key> <value>`. Booleans take
`true`/`false` (also `on`/`off`, `yes`/`no`, `1`/`0`).

| Key | Values | Default | Meaning |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | Master switch. Off removes every layer; the library stays. |
| `scope` | `all`, `new-thread` | `all` | Where the layer mounts: both screens, or only the New thread screen. |
| `halfOnNewThread` | boolean | `false` | On New thread, fade the layer out between 35% and 55% of the screen height, so the lower half is plain. |
| `opacity` | number 0.1–1 | `1` | Layer opacity. |
| `glass` | number 0–1 | `0` | `0` keeps the reading column exactly as opaque as stock BB. Above `0` the column turns translucent (up to 45% at `1`) with a blur, so the media shows through it. |
| `fit` | `cover`, `contain` | `cover` | How the media fills its area. |
| `pauseOnBlur` | boolean | `true` | Pause the video while BB is not the focused window. A video always pauses while BB is hidden, whatever this is set to. |

### Limits

- Accepted types: `video/mp4`, `video/webm`, `image/png`, `image/jpeg`,
  `image/webp`. GIF is not accepted.
- At most 64 MB per file and 32 entries in the library.
- Media is always muted. Reduced motion (the OS setting) pauses the video on its
  current frame.
- Only the first thread timeline in a split or side-chat view gets the layer, so
  at most one thread video decodes at a time.
- A video larger than 1920×1080 works but costs more GPU. The settings page warns
  about it.

### Error codes

| Code | Meaning |
| --- | --- |
| `invalid_url` | Not an http or https URL, or it has a username or password. |
| `blocked_host` | The host resolves to a loopback, link-local, or private address. |
| `fetch_failed` | Unreachable, a non-2xx answer, or too many redirects. |
| `timeout` | The download took longer than 60 seconds. |
| `too_large` | The file is over 64 MB. |
| `unsupported_type` | The bytes are not an accepted type. |
| `library_full` | The library holds 32 entries; remove one first. |
| `not_found` | No entry has that id or name. |
| `ambiguous` | More than one entry has that name; use an id from `list`. |
| `unknown_key` | `set` was given a key that is not a setting. |
| `invalid` | A value outside its range or of the wrong type. |

A failed command changes nothing: not the settings, not the library, not the
active entry.

A command applies at once and wins over a value the user is still changing in
the Background settings at the same moment: the control there switches to the
new value and says "Changed elsewhere, showing the current value". That is
expected, not an error.

## Chat

Small touches to the messages in a thread, drawn only with the theme's own
colours. One switch turns the whole restyle on or off, and each part has its
own switch, or for the tool call row a choice of looks. With the restyle off,
BB's chat looks exactly as stock.

### Commands

| Command | Effect |
| --- | --- |
| `bb genui-next chat status` | The settings and the parts that show. |
| `bb genui-next chat set <part> <value>` | Turn one part on or off (`on`/`off`), or pick its look (`toolChips`: `surface`, `outline`, `plain`; `loader`: `drive`, `dots`, `orbit`, `bb`); `enabled` is the whole restyle. |
| `bb genui-next chat enable` | Turn the restyle on. Each part keeps its own setting. |
| `bb genui-next chat disable` | Turn it off. Each part's setting is kept. |
| `bb genui-next chat reset` | Restore every chat setting to its default. |

`set` takes `on`/`off`, `true`/`false`, `yes`/`no` or `1`/`0` for a switch, and
one of the listed values for `toolChips` or `loader`. An unknown part fails with
`unknown_key`, a value the part does not take with `invalid`. With
`--json`, `status` and every change print `{"settings":{…},"parts":[…]}`, where
`parts` lists the parts that show (none while the restyle is off; `toolChips`
at `plain` keeps BB's own text and `loader` at `bb` BB's own icon, so they are not listed). With
nothing showing, the restyle leaves BB's page exactly as it is.

### Settings

| Key | Values | Default | Effect |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | Turns every chat part below on or off at once. Off shows BB's chat unchanged; each part keeps its setting. |
| `promptBar` | boolean | `true` | The message box has a soft shadow. Its edge becomes more distinct on focus. The empty prompt's hint is drawn at full strength. |
| `mergedBanners` | boolean | `true` | The banners above the message box join into one card. Child threads, background commands, approvals and questions are separated by a hairline. |
| `approvalCard` | boolean | `true` | Approvals and questions sit on a card surface, with a clear ring on the focused button. Plan-review cards too; inside merged banners the merged card draws their edge. |
| `userBubbles` | boolean | `true` | Your messages show as a soft filled bubble without an outline. |
| `codeChips` | boolean | `true` | Inline code in messages gets a hairline edge. The edge is drawn inside BB's own chip; code blocks, file previews and plan cards are unchanged. |
| `messageActions` | boolean | `true` | The actions under a message get a soft rounded hover, and a clear ring when focused. They still appear on hover or focus, as in BB. |
| `selectionPill` | boolean | `true` | The menu over selected text becomes a rounded pill. It holds the same actions, such as Add to chat. |
| `workRows` | boolean | `true` | Each command, file read or tool call sits on a taller row, with a soft rounded hover and a clear ring when focused. Steps inside a group, and an agent's steps, line up at the same inset. Finished steps show at full strength instead of BB's fade, as they do with `monoLabels` or a chip on; connectors alone keep BB's fade. |
| `treeLines` | boolean | `true` | A line joins a group's steps to the group, as BB already draws for an agent's steps. The line is in BB's own tree-line colour. |
| `monoLabels` | boolean | `true` | Commands, file names, tool names and links in a step use your theme's code font. Descriptions such as Listed files stay in the text font. So do searches, an agent's task and anything unclear: BB's icon for the step decides, not its words. |
| `toolChips` | `surface`, `outline`, `plain` | `surface` | How a step's command, file or name is drawn: on a filled chip, on an outlined chip, or as BB's plain text. Only that detail is a chip, never the verb or a running step's time. |
| `loader` | `drive`, `dots`, `orbit`, `bb` | `drive` | What a running step shows in place of its icon: square pixels sweeping, round dots sweeping, a pixel walking a ring, or BB's own icon. With reduced motion it holds still. |
| `shimmer` | boolean | `true` | A running step's verb carries a brighter band of light. With reduced motion it stays still. |
| `unreadMarker` | boolean | `true` | When the first new item is a step, "New" follows its label in place of BB's divider line. |

More parts arrive as BB elements for them are confirmed; `status` lists the
parts this build has.

## Fonts

Three fonts, each set on its own: the interface (`sans`, BB's `--font-sans`),
code (`mono`, `--font-mono`) and the terminal (`terminal`,
`--font-terminal`). A role names a family. A family in the font library is
loaded from this BB server; any other name is looked up on the device, and if
the device lacks it, BB's own font shows. A CSS generic keyword (`serif`,
`sans-serif`, `monospace`, `cursive`, `fantasy`, `system-ui`, `ui-serif`,
`ui-sans-serif`, `ui-monospace`, `ui-rounded`, `math`, `emoji`, `fangsong`)
picks the browser's own font of that kind. An unset role is BB's own font, and
it follows the palette as BB's does. One switch turns all three off at once.

### Commands

| Command | Effect |
| --- | --- |
| `bb genui-next fonts status` | The switch, each role's family, where it comes from (edit, preset, base, default) and what it resolves to (a library file, a system font, BB default), and the library's use. |
| `bb genui-next fonts set <role> <family>` | Set `sans`, `mono` or `terminal` to a family; `default` sets it back to BB's. `set enabled on/off` is the switch. |
| `bb genui-next fonts enable` | Turn the fonts on. Each role keeps its family. |
| `bb genui-next fonts disable` | Turn them off; BB's own fonts show. Each role keeps its family. |
| `bb genui-next fonts list` | The library's faces: id, family, weight, style, format, size, and whether it is yours or the theme's. |
| `bb genui-next fonts add <url> --family <name> [--weight <w>] [--style normal\|italic]` | Download a WOFF2, WOFF, TTF or OTF file (up to 8 MiB) into the library. Weight is 1–1000 or a range such as `"100 900"` (default 400); style defaults to `normal`. Adding does not set a role. |
| `bb genui-next fonts add --file <path> --family <name> [--weight <w>] [--style normal\|italic]` | Add a font file instead of a URL. The path is read on the machine running BB's server and must lie inside the command's working directory (run it from the font's folder); anything outside is refused. Same formats, cap and options. |
| `bb genui-next fonts remove <id>` | Remove one face. A role naming its family then looks for it on the device. |

To give one role back to the theme (or to BB), use
`bb genui-next theme inherit fonts.<role>`. A family name may not contain
quotes, backslashes, `;`, `{}` or `<>`, and is at most 120 characters; one that
does fails with `invalid`.

### Settings

| Key | Values | Default | Effect |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | Turns the three fonts below on or off at once. Off, BB's own fonts show. |
| `sans` | family, or `default` | `default` | BB's interface and prose. |
| `mono` | family, or `default` | `default` | Code blocks and inline code. |
| `terminal` | family, or `default` | `default` | The terminal. A terminal already open keeps its old font until it is reopened or the palette's colours change. |

### Limits and error codes

The library holds at most 256 faces over 24 files; a theme's fonts count
against the same limits. `add` fails with `full` (remove a face first),
`too_large`, `unsupported_type`, `invalid_face` (a bad family, weight or style),
`invalid_url`, `blocked_host` (a private network address), `fetch_failed` or
`timeout`. `remove` of an unknown id fails with `not_found`.

## Theme

When the selected palette comes from a theme plugin that ships a preset, GenUI
Next applies the preset's settings (background, chat, generative UI) on top of
the person's own. It follows the palette chosen in BB's Appearance settings and
never changes that choice itself. Changes made while a theme is active are kept
as edits to that theme, survive its updates, and are cleared by a switch to
another theme. A plain palette keeps the look the theme left behind.

### Commands

| Command | Effect |
| --- | --- |
| `bb genui-next theme status [--filter overrides\|problems]` | The theme the settings are applied for, its phase (applied, failed, plain, switching, running, waiting_retry, holding, waiting_supplier), the reason when something went wrong, where each setting's value comes from, and what woke the last run (`Last run:`, such as `event:system:config-changed`, `poll` or `request:reapply`). `--filter overrides` lists only the person's edits and personal choices; `--filter problems` only settings with an issue or a fallback, and assets not in use. |
| `bb genui-next theme schema` | What a theme's preset may set: every setting with its values and default, and the preset's JSON Schema (with `--json`). |
| `bb genui-next theme preview <id>` | What choosing the palette `<id>` (as in BB's theme list, such as `plugin:acme:rain`) would change, read from its preset without choosing it or writing anything; another theme retires the edits. |
| `bb genui-next theme inherit <path,…> [--expected <rev>]` | Give settings back to the layer below: an edit to the theme's value, a personal choice to the theme's suggestion, a plain palette's value to the default. |
| `bb genui-next theme retry [<path>]` | Try again what failed: only the theme's failed assets when the rest applied, or the whole theme. With a path, only the failed assets that setting uses: `background.media`, `fonts.library`, a font role such as `fonts.mono`, or an asset id such as `clip` or `fonts/0/1`. Waits up to 30 s. |
| `bb genui-next theme reapply` | Reset to theme: fetch the theme again and, if that works, clear the edits made to it. Personal choices stay. |

`inherit` takes setting paths such as `background.glass`; with `--expected`
it is refused (exit 1) if those settings changed after that revision. `retry`
and `reapply` print an outcome: `published`, `unchanged`, `failed` (with a
reason), `superseded` (the palette changed meanwhile), `waiting_supplier` (the
theme's plugin is not running) or `timeout` (still running after 30 s). A
`failed` reason is the theme's own (such as `invalid_preset`), `timeout` (the
theme or its assets took too long; retried), `supplier_unreachable` (the
theme's plugin did not answer; retried) or `internal` (an error in GenUI Next
itself; see the server log). `holding` in `status` means BB
briefly reports a plain palette while the theme's plugin reloads; the theme is
kept for up to 60 s. `retry <path>` is refused with `invalid_path` (exit 1)
when the path names none of the theme's assets, or when the whole theme
failed: then run `retry` without a path. `preview <id>` is refused with
`unknown_theme` (exit 1, hint `bb theme list`) for an id BB does not have, and
with `unavailable` when BB's theme catalog or plugin list cannot be read. A
palette of a plugin that is installed but not running previews as
`waiting_supplier`.

## Status and reset

| Command | Effect |
| --- | --- |
| `bb genui-next status` | Every feature's own `status`, in one answer, read at one appearance revision. With `--json`, `features` holds each feature's `status --json` answer. |
| `bb genui-next reset [--expect TOKEN \| --yes]` | The full appearance reset: every background, chat, fonts and generative UI style setting the person stored goes back to the theme's preset, or to its default. |

`reset` alone changes nothing: it prints what would change and a token.
`reset --expect TOKEN` applies exactly that preview, and is refused (exit 1)
if the appearance moved since: `conflict_epoch` (BB restarted),
`conflict_path` (a setting it clears was changed) or `conflict_effect` (the
theme or the reset's effect changed; the hint carries the token for the new
effect). `reset --yes` applies whatever the reset clears at that moment. The
libraries (backgrounds, fonts, component packs), which components and
implementations are chosen, and which projects use generative UI are kept. It
does not fetch the theme again: the preset already applied takes effect at
once. Under a theme that could not be read, the settings go back to their
defaults until `bb genui-next theme retry` succeeds. Preview first and show the
person what it clears before applying it.

## Generative UI components

Generated views are built from component packs: the built-in Core and
Interactive packs (Interactive has a Slider and a Metric that share a `$variable`), packs
imported from JSON files or from another installed plugin, and the local
Custom pack of components a person composes from installed ones.

Core has Card, Stack, Text and Table. Table (`core/table@1`) has two
implementations: `core.table`, a grid (the default), and
`core.table-stacked`, one block per row for narrow panes and long text.
Binding one or the other changes only how tables look: replies, their
`CoreTableV1` calls and anything typed into a card stay as they are.

### Commands

| Command | Effect |
| --- | --- |
| `bb genui-next genui library import <file…> [--preview] [--json]` | Import pack JSON files (one pack each, inside the current directory; run it from the packs' folder) as one change: print the preview (each pack's revision before and after, contracts added, updated and removed), then commit exactly that. |
| `bb genui-next genui library import --provider <pluginId> [--preview] [--json]` | Import the packs an installed plugin offers through its `packs.get`. |
| `bb genui-next genui library list [--json]` | Each installed library: on or off, usable here or why not, its revision, and how many of its components are callable. |
| `bb genui-next genui library show <id> [--json]` | One library as Settings shows it: version, revision and origin (built-in, installed or custom), on or off and why it cannot be used, its components and each one's state, and the components in other libraries that depend on it (what removing it would break). |
| `bb genui-next genui component list [--search <text>] [--library <id>] [--type native\|recipe] [--origin builtin\|installed\|custom] [--status active\|inactive\|unavailable] [--overridden] [--callable] [--json]` | Each installed component: callable or why not, and the implementation that serves it (and the one chosen, if that cannot serve it). The filters are the manager's: `--search` matches the name, ID, library or purpose in any case; `--overridden` keeps components with your own choice, binding or style; `--pack` still works for `--library`. Filters change the rows, never the totals. JSON adds `callable` (IDs) and `bindings`, and each row carries the manager's `library`, `kind`, `origin`, `purpose` and `overridden`. |
| `bb genui-next genui component show <id> [--json]` | One component as Settings shows it, active or not: its state and why, type and origin, purpose, signature, the implementation serving it and every implementation with its version, your binding, what it depends on and what depends on it, its style settings, its examples' titles, and its source (and, for a Custom definition, the definition `component save` takes). |
| `bb genui-next genui component preview <id> [--json]` | The component's examples written as `openui-lang` fences, as Settings previews them: with it, its library and what it needs turned on in memory only, so an inactive component shows how it would draw. Writes nothing. |
| `bb genui-next genui library enable <id…>` | Turn libraries on, in one change. |
| `bb genui-next genui library disable <id…> [--disable-dependants]` | Turn libraries off; their components keep their own choices. |
| `bb genui-next genui library swap <old> <new> [--disable-dependants]` | Turn one library off and another on in one change, listing the components gained and lost. |
| `bb genui-next genui library remove <id>` | Uninstall a library. Refused (`has_dependants`, naming them) while another library's components depend on it, and for the built-in Core and Interactive (`builtin`: disable them instead). |
| `bb genui-next genui component bind <id> <implementation>` | Choose the implementation that renders a component, e.g. `core/table@1 core.table-stacked`; `canonical` gives back its default. The component keeps its alias and place, so nothing is gained or lost; the result shows its alias and the callable count before and after. |
| `bb genui-next genui component enable <id…>` | Turn components on by their own choice, in one change. A component in a library that is off stays unusable until the library is on; the agent tools say so ("… is unavailable because the `<id>` library is turned off") and name `genui library enable <id>`. |
| `bb genui-next genui component disable <id…> [--disable-dependants]` | Turn components off, in one change; their libraries stay on. Refused (`broken_dependants`, naming them) while other components need them, unless `--disable-dependants` turns those off in the same change. |
| `bb genui-next genui component save <file>` | Save a custom definition (JSON, inside the current directory) into the Custom library. A changed definition raises its definition revision. |
| `bb genui-next genui component remove <id>` | Remove a custom definition; replies that used it still read. Only Custom definitions (`not_custom` otherwise). |
| `bb genui-next genui style set <setting> <value> [--component <id>]` | Set one style setting, as Settings → Generative UI → Style does: `density` (compact, comfortable, roomy), `radius` (inherit = follow BB's radius, small, medium), `surface` (flat, raised), `border` (none, subtle, strong) or `accent` (neutral, primary). With `--component`, only for that component, which must use the setting (`unsupported` otherwise; the hint lists the ones it uses). |
| `bb genui-next genui style inherit <setting> [--component <id>]` | Remove your own value: a shared setting goes back to the theme's or the default, a component's to the shared setting. Nothing changes when the value is not your own. |
| `bb genui-next genui status [--json]` | Where agents may use generative UI: the master switch, the projects, the policy revision, the standing cost of the instructions in characters and estimated tokens, and a notice while the older genui plugin is also enabled. With `--json`, `sections` also gives the length and SHA-256 of the primer, the check instructions and the examples instructions. |
| `bb genui-next genui status --thread <id> [--json]` | What agent setup last decided for one thread since the plugin loaded: allowed or why not, the project, the policy revision, and the length and SHA-256 of each section given. |
| `bb genui-next genui enable [--project <id> \| --all] [--json]` | Turn agent use on: the master switch, or one project, or every project. |
| `bb genui-next genui disable [--project <id> \| --all] [--json]` | Turn agent use off: the master switch, or one project, or clear the project list. |
| `bb genui-next genui check <file> [--rev <rev>] [--json]` | Check fence source (the fence body, without the backtick lines; a file inside the current directory) as the agents' `genui_check` does: prints its answer, `ok <rev>` with the root and the components used, or `diagnostics <rev> <count>` with each problem's line and column (exit 1). Against the current list unless `--rev` names one; a stale rev is refused (`check_stale`, the current rev in the hint). JSON lists every diagnostic. |
| `bb genui-next genui examples <id…> [--max <n>] [--json]` | One to five components' own examples as fence source to adapt (`--max` 1 to 4 per component, default 2), as the agents' `genui_examples` gives them; names that are all unknown are refused (`examples_unknown`) with suggestions. JSON gives every example asked for. |

`--preview` (alias `--dry-run`) prints the preview and writes nothing. A
refused import exits 1 and lists each issue on stderr with its code and where
it is, such as `too-large` (a
pack over 1 MiB or a component over 64 KiB), `duplicate-alias`,
`unknown-native-key`, `cycle`, `invalid-json` or `provider-unavailable`.
Nothing changes when an import is refused. If the packs, a file or the
provider's answer changed between the preview and the commit, nothing is
written, the new preview is printed and the command exits 1: run it again to
review it. With `--json`, a refusal is the CLI's error envelope, code
`import_invalid` or `import_conflict`. Wrong arguments (no files and no
provider, or both) exit 2.

Every other library, component and style write above previews, prints the effect and commits exactly that,
ending in `Revision <before> → <after> (catalog <n>).`; `--json` adds the
`stamp` (`revision`, `epoch`, `catalog`), the `preview` and any `notes`. Each
also takes `--preview` or `--expect <token>`:

- `--preview` prints the effect and a token, and writes nothing.
- `--expect <token>` commits only if nothing the change touches moved since
  that preview and its effect is still the same. A token names one preview and
  grants nothing: every check runs again. Refusal codes: `conflict_epoch` (BB
  restarted since), `conflict_path` (the same setting changed),
  `conflict_pack` (a library's revision moved), `conflict_effect` (the effect
  differs; the hint carries a token for the new effect).

A change that would leave other components unable to work is refused
(`broken_dependants`, listing them); `--disable-dependants` turns them off in
the same change. Those choices stay after a swap back; `bb genui-next theme
inherit genui.components.<id>` returns each to its default. The first
`enable`, `disable` or `swap` makes the library list the person's own, so a
theme's list no longer applies; `bb genui-next theme inherit genui.libraries`
gives it back. Other refusal codes: `unknown_pack`, `not_on`, `already_on`,
`unknown_component`, `unknown_implementation`, `unavailable_implementation`,
`invalid`.

Agents get the generative UI tools and instructions only in a project that
is listed (or with `--all`), while the master switch is on, and only in a
thread a person reads: a top-level thread, a side chat, or one marked
`audience: "person"` in this plugin's thread metadata. A fresh install lists
no project. Changes apply when an agent's session next starts; an open
session loses the tools at once when turned off. Rendering ignores all of
this: a fence written by hand renders in any project. `disable --project`
while every project is on exits 1 (`agent_all_projects`): run
`genui disable --all`, then enable the projects to keep. A write that raced
another exits 1 (`agent_stale`); run it again. `--project` with `--all`
exits 2, as does a project ID that is empty or over 128 characters, or a
list already holding 1,024 projects (`agent_invalid`).

Cards in replies remember their size and the values a person set in them
(such as a Slider's position) in the browser. To forget them all, in every
open window of that browser, the person uses Settings → GenUI Next →
Generative UI → Remembered card data; there is no command for it. Cards on
screen go back to their starting values; answered cards stay answered. If the section
says storage kept some data or other windows were not told, clearing again
retries.

## Procedure

1. Run `bb genui-next background status` before you change anything.
2. To show a new clip: `bb genui-next background add <url>`. It becomes active at
   once, and the change reaches every open BB window within a couple of seconds.
3. To switch among entries already in the library: `bb genui-next background list`,
   then `use <id-or-name>`. Use ids, which never collide.
4. If the user says the text is hard to read over the media, raise nothing
   first: ask which screen. On a thread, check that `glass` is `0`. On the New
   thread screen the text below the composer sits on the media; try
   `halfOnNewThread true`, a lower `opacity`, or `scope new-thread`.
5. If the background does not appear, run `status`: the master switch might be
   off (`enable`) or nothing might be active (`use`). If both are fine, see the
   next section.
6. Report what you changed afterwards.

## When the background does not show

BB's markup is not a public API. GenUI Next finds two panels by their ids,
`root-compose-main-panel` and `thread-detail-timeline-panel`, and styles a few
classes inside the thread (`.thread-scrollbar`, `[data-scroll-footer]`, the
reading column). A BB upgrade can rename them. When that happens the background
silently stops appearing and nothing else breaks. It is not a data problem, so
do not remove or re-add entries. Tell the user the selectors in
`features/background/backdrop.ts` need re-checking against the new BB.

## Rules

- Change a feature only through `bb genui-next` or the settings page. Do not edit the
  plugin's SQLite database.
- Do not hand the user a URL you have not been asked to use, and never paste one
  that points at a private network: the server refuses it anyway.
- A background is the user's choice of look. Do not change it unprompted.
