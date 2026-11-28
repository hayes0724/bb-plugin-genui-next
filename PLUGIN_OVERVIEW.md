# GenUI Next

GenUI Next customizes how BB looks. It installs as one plugin with one settings
page (Settings → Installed plugins → GenUI Next) and one command,
`bb genui-next`.

## What it does today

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

## Coming next

- **Chat restyle**: BB's chat with a raised prompt bar, softer bubbles, tool
  chips and loaders, each part switchable.
- **Fonts**: a font library and the font used for text, code, and the terminal.
- **Theme presets**: a colour theme can bring its own background, fonts and
  settings, applied when you switch to it.
- **Generative UI**: replies can include cards, tables, charts, and small
  interactive forms.

## Configure

Everything is on the settings page, and every setting also has a command:
`bb genui-next <feature> --help` lists them. An agent in BB can drive the same
commands through the plugin's skill.
