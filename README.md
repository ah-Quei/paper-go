# PDF Extractor Viewer

A self-contained web viewer that lays out a **MinerU**-parsed PDF side-by-side with the
**original PDF**, and links every extracted block to its location on the source pages —
reproducing the look & feel of the [MinerU online extractor](https://mineru.net/OpenSourceTools/Extractor/PDF).

```
┌──────────────────────────────────────────────────────────────┐
│  [P] Paper title · PDF Extractor        Page 3/20  − 130% +   │
├──────┬────────────────────────┬─┬─────────────────────────────┤
│ thumbs│     original PDF       │ │   extracted content         │
│  1   │   (rendered by pdf.js)  │ │   (reading order, KaTeX)    │
│  2   │   with bbox highlights  │↔│   hover ⇄ highlight on PDF  │
│  3   │                         │ │   click ⇄ pin & scroll-sync │
│ ...  │                         │ │                             │
└──────┴─────────────────────────┴─┴─────────────────────────────┘
```

## Features

- **Left panel** — the original PDF rendered with `pdf.js` (crisp, selectable, zoomable),
  with a thin colored outline for every extracted block. Boxes are transparent by default
  so the original page shows through; pointing at a block fills its region with a soft tint.
- **Right panel** — the extracted content in reading order: headings, paragraphs, figures,
  tables (HTML), code blocks, charts, and references. Inline LaTeX is rendered with KaTeX.
- **Bidirectional linking** — hover a content block to highlight & snap to its region
  on the PDF; hover a region on the PDF to scroll to its content block. Click to pin.
- **Paragraph-merge highlighting** — when you point at a paragraph that MinerU
  assembled from separate fragments (marked `lines_deleted` in the layout), the
  PDF side tints both the fragment and the block it merged into, so you can see
  which regions were combined. Both are scrolled into view.
- **Calm scroll sync** — scrolling one panel does **not** jerk the other mid-scroll;
  after you stop, the other panel snaps instantly to the same page (no smooth
  animation, so no "jump up then settle back" jitter). Hovering a block centers its
  counterpart on the other side so it is never hidden at a panel edge.
- **Zoom** — buttons, `+` / `-` / `0` (fit) keys, or `Ctrl/Cmd + scroll`.
- **Thumbnails** — click a page to jump; the current page is highlighted.
- **Resizable split** — drag the divider between the two panels.
- **View toggle** — *Preview* (linked, interactive) ↔ *Markdown* (clean reading view of
  `full.md` with full LaTeX).

Block-type color legend: **Title** blue · **Text** indigo · **Image** purple · **Chart** pink
· **Table** orange · **Code** teal · Header/Footnote/Reference gray.

## Quick start

The viewer loads the PDF and images by relative URL, so it needs a local web server
(browsers block `fetch`/XHR on `file://`).

```bash
# 1. Build data.js from the MinerU output (only needed once / when data changes)
python3 build_data.py

# 2. Serve the folder and open it
python3 -m http.server 8000
#   -> open http://localhost:8000
```

> `build_data.py` auto-detects the `*-<uuid>` MinerU output folder (the one containing
> `*_origin.pdf`, `*_content_list.json`, `layout.json`, `images/`, `full.md`) and writes
> `data.js`. Re-run it if you parse a different paper.

## Files

| file            | role                                                        |
|-----------------|-------------------------------------------------------------|
| `index.html`    | page shell + CDN includes (pdf.js, KaTeX, marked, DOMPurify)|
| `app.js`        | viewer logic (rendering, overlay, sync, zoom, thumbnails)   |
| `styles.css`    | MinerU-style UI                                             |
| `build_data.py` | one-shot preprocessor: MinerU JSON → `data.js`              |
| `data.js`       | generated structured data consumed by the viewer            |

## How the PDF ↔ data link works

MinerU's `content_list.json` (v1) gives every block a `bbox` and a `page_idx`. The bbox is
stored in a **normalized ×1000** coordinate space: the page (e.g. 612×792 pt) is mapped onto
a 1000×1000 canvas, top-left origin, y-down. To draw a highlight on the `pdf.js` viewport we
convert back to PDF user-space points and flip to the bottom-left origin `pdf.js` expects:

```
x_pdf = bbox.x / 1000 * pageWidth
y_pdf = pageHeight - bbox.y / 1000 * pageHeight      // top-left → bottom-left
rect_css = viewport.convertToViewportRectangle([x0, y0, x1, y1])
```

This is why hovering a block on the right paints a precisely-aligned box on the PDF.

### Paragraph-merge data

`layout.json`'s `para_blocks` carry a `lines_deleted: true` flag on the head fragment of a
paragraph that was continued/merged into a neighbouring block (typical in two-column
layouts where a paragraph spans columns or pages). `build_data.py` finds each such
fragment, locates the same-column text block it merged into, and emits `mergePairs:`
`[[fragmentId, targetId], ...]`. The viewer tints both blocks with a soft background when
you hover either one, and scrolls to keep both in view.

## Notes & limitations

- Inline math is taken from `content_list.json` (v1), which **preserves** `$...$` formulas.
  (The `*_content_list_v2.json` variant drops inline math, so it is not used.) The *Markdown*
  view uses `full.md`, which has the most complete LaTeX.
- CDN libraries (pdf.js, KaTeX, marked, DOMPurify) are loaded from `cdn.jsdelivr.net` /
  `cdnjs.cloudflare.com` — an internet connection is required on first load. No build step.
- Content HTML is sanitized with DOMPurify before insertion.
