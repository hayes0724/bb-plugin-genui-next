# GenUI Next

GenUI Next customizes how BB looks. It installs as one plugin with one settings
page (Settings → Installed plugins → GenUI Next) and one command,
`bb genui-next`. It requires BB 0.51 or later.

## What it does

**Background.** A muted, looping video or a still image plays behind the New
thread screen and behind every thread. The text you read stays on a solid
column; the media shows in the margins. You can:

- add a clip or image by URL, or drop a file on the settings page;
- keep a library of up to 32 entries and switch between them;
- set opacity, how the media fits, a frosted "glass" reading column, whether
  the background shows on threads or only on New thread, and whether the video
  pauses when BB is not focused.

The video never plays while BB is hidden, and it holds still when your system
asks for reduced motion. Media is stored on your BB server, so nothing streams
from the source URL afterwards.

```
bb genui-next background add <url>
bb genui-next background list
bb genui-next background set opacity 0.6
bb genui-next background disable
```

**Chat.** A restyle of BB's chat, one part at a time: a raised prompt bar,
softer user bubbles, code chips, tool steps with chips and loaders, a clearer
"New messages" marker, and more. Each part is on or off on its own, and a few
have a choice of looks.

```
bb genui-next chat enable
bb genui-next chat set toolChips outline
```

**Fonts.** Pick the font for the interface, for code and for the terminal,
each on its own: a font your device has, or a WOFF2, WOFF, TTF or OTF file you
add by URL or from a file. Added fonts are kept on your BB server.

```
bb genui-next fonts set sans Inter
bb genui-next fonts add <url> --family "My Font"
```

**Themes.** A theme plugin can bring a preset that sets up the background,
chat, fonts and generative UI for its palette. GenUI Next follows the palette
you pick in BB's Appearance settings, applies the preset on top of your own
settings, and keeps your changes as your edits to that theme. The Theme view
on the settings page shows where each setting comes from and resets it to the
theme's value. Tokyo Night and Matrix are themes made for it.

**Generative UI.** Agents can draw components in their replies: cards,
stacks, text and tables, sliders and metrics, packs you import, and components
you compose yourself. Buttons in a card can stage an answer in the thread's
draft for you to send. Agents get it only in the projects you choose.

```
bb genui-next genui enable --project <project id>
bb genui-next genui component list
```

## Configure

Everything is on the settings page, and every setting also has a command:
`bb genui-next <feature> --help` lists them. An agent in BB can drive the same
commands through the plugin's skill.
