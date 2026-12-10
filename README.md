# Obsidian plugins and theme

A handful of deliberately tiny Obsidian plugins and one theme, written to replace community plugins with code that fits on a few screens and can be read in one sitting. No settings tabs, no indexes, no network access, no build step for most of them. The user interface is in German.

| Folder | ID | What it does |
|---|---|---|
| `navigator` | `wf-navigator` | Folders and a file list side by side, like Apple Mail or Notes. Shows every file type (PDFs, images, Office files) with a preview line or thumbnail, keyboard navigation, a filter field, a toggle for notes only or all files, folder icons via the context menu. Follows the active tab into its folder and highlights the file. "Zuletzt bearbeitet" at the top lists the 50 most recently modified notes. Styled like Mail: grey folder column with the vault as a section header, white list. In the left sidebar it replaces Obsidian's tab bar and vault switcher with its own title bar. Meant to replace the core file explorer. |
| `erinnerungen` | `wf-erinnerungen` | Reminders: `- [ ] Task (@31 July 2026 14:00)` notifies you when due, the status bar shows what is overdue, typing `(@` suggests dates. Uses the format of the Reminder community plugin. |
| `source-toolbar` | `source-toolbar` | A formatting toolbar above the editor (TypeScript, see its own README). |
| `epub` | `wf-epub` | An EPUB reader in one scrolling column: contents, bookmarks on a line with a back button after every jump, highlights in four colours with export to a note, full text search. Book scripts never run and books cannot reach the network (see its own README). |
| `pdf-position` | `wf-pdf-position` | Remembers page and offset of every PDF (Obsidian's own viewer forgets them) and scrolls back there when the file is opened again, also after a restart. A link with `#page=…` wins. Positions live in its `data.json` and follow renames. |
| `open-in-chrome` | `open-in-chrome` | Cmd + Option + click opens an external link in Google Chrome instead of the default browser. |
| `theme` | Wiredframe | Notes set like a German technical book (Rheinwerk) with a bit of a magazine: serif text, headings in the sans-serif interface font, the title with a short accent bar and a lead paragraph, H2 opening a section with an accent bar on a hairline, H4 to H6 in the accent colour. Lightly tinted surfaces for callouts, pull quotes, code and table heads, tables between accent rules on a faint zebra. Light mode uses the palette of the wiredframe app (theme wiredframe-weiss), dark mode keeps the default theme's colours with the bright lime of wiredframe.de as the accent. |

Navigator, Erinnerungen and Open in Chrome are plain JavaScript. Source Toolbar and EPUB need `npm install && npm run build` once.

## Install

```sh
./install.sh                 # everything
./install.sh navigator theme # just these
VAULT=~/path/to/vault ./install.sh
```

The script copies `main.js`, `manifest.json` and `styles.css` to `.obsidian/plugins/<id>/` and the theme to `.obsidian/themes/<name>/`. If Obsidian is running and the `obsidian` CLI is available, plugins are reloaded right away. A plugin installed for the first time has to be enabled once under Settings › Community plugins. Settings (`data.json`) stay in the vault.

## License

MIT
