# EPUB

Reads EPUB files inside Obsidian in one scrolling column. Written to replace a
community EPUB plugin of almost 6,000 lines with something that can be read in
one sitting and that treats every book as untrusted.

## What it does

| Feature | How |
| --- | --- |
| Toolbar | Inside the view: contents, bookmarks, highlights and search on the left (they open the panel on the left), the current chapter in the middle, set bookmark and reading settings on the right |
| Contents | Panel with the book's table of contents (EPUB 3 nav or EPUB 2 NCX), the current chapter highlighted |
| Bookmarks | ⌘D sets a bookmark on the line at the top of the view, or removes it; a ribbon in the margin marks it, the panel lists them with the line and chapter |
| Back | Every jump (contents, bookmark, footnote link, search hit, highlight) shows a "Zurück" button that returns to where you were (⌘[ ) |
| Highlights | Select text, pick one of four colours; click a highlight to recolour, copy or remove it |
| Export | Highlights as a note next to the book, grouped by chapter, overwritten on the next export |
| Search | Full text search in the open book (⌘F), hits grouped by chapter |
| Reading | Font, size, line spacing, text width, margins, left-aligned or justified (hyphenated in the book's language), paragraph spacing or first-line indent; in a popover and on the settings page. Light and dark follow the Obsidian theme, the position is remembered per book |

Books look the way the reader sets them, not the way the publisher did: type
sizes, line heights, indents and paragraph alignment in the book's CSS are
removed, running text always gets the reader's size. Headings keep a larger
size (at most 2.2em) and centred titles stay centred. Each chapter's CSS only
applies to that chapter, and rules for `html` and `body` apply to the chapter's
section, so one chapter cannot restyle the whole book.

The interface is German. Positions are stored as chapter plus character offset,
so they survive font size and window changes. Bookmarks, highlights and
positions live in the plugin's `data.json`, keyed by the book's path, and move
along when a book is renamed.

## Security

- The book is shown in an iframe sandboxed **without** `allow-scripts`: no
  script in a book runs, inline handlers included. `allow-same-origin` lets the
  plugin lay out the frame.
- A Content Security Policy in the frame allows only `blob:`/`data:` images and
  fonts and inline styles. Nothing in the frame can make a network request.
- Before that, every chapter is sanitized: scripts, iframes, objects, forms,
  media, `<link>`, `<meta>`, `<base>` and SVG animation are removed, as are all
  `on*` attributes and every URL attribute that does not point into the archive.
  CSS loses `@import` and external `url()`. Links become `data-target` (inside
  the book) or `data-ext` (opened in the browser only when clicked).
- Archives that unpack to more than 400 MB are refused.
- One dependency, [fflate](https://github.com/101arrowz/fflate) 0.8.2 (unzip,
  no dependencies of its own), pinned. The plugin itself contains no network,
  `eval` or Node code.

## Build

```sh
npm install --ignore-scripts
npm run build
../install.sh epub
```
