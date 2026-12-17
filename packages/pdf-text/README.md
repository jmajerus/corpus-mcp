# @jmajerus/pdf-text

PDF text for citing, shared by [corpus-mcp](https://github.com/jmajerus/corpus-mcp) (books in Calibre) and
[papers-mcp](https://github.com/jmajerus/papers-mcp) (papers in Zotero). It turns a document's bytes into
pages of paragraphs with an outline and page labels, works out the page numbers a PDF prints, splits pages
into search passages, matches quotes against the text tolerantly, and renders pages in a worker thread.
ESM, Node 22, [MuPDF](https://mupdf.com/) (WASM) its one dependency. Nothing here touches a database:
where text, pins, and quotes are stored is the caller's business.

## Install

From a GitHub release (npm can't install a git subdirectory):

```bash
npm install https://github.com/jmajerus/corpus-mcp/releases/download/pdf-text-v1.3.0/jmajerus-pdf-text-1.3.0.tgz
```

Before a release, on the same machine: `npm install ../corpus-mcp/packages/pdf-text` (build it first with
`npm run build` in corpus-mcp).

## Use

### Extract

```ts
import { extractDocument, sectionPaths, chunkPage, EXTRACTOR_VERSION } from "@jmajerus/pdf-text";

const doc = extractDocument(bytes, "pdf", { margins: true });
// doc.pages: [{ index, label, paragraphs, margins }]; doc.outline: [{ ord, level, title, path, startPage }]
const sections = sectionPaths(doc.outline, doc.pages.length); // each page's outline path, or null
const passages = chunkPage(doc.pages[0].paragraphs);           // ~220-word passages, never across a page
```

`label` is the page label the PDF itself carries, or null. A PDF's `metadata` is its document info's
`{ producer, creator }` (null for a field it leaves out); `readPdfMetadata(bytes)` reads them alone, loading
no page, for a text stored before 1.2.0. Running heads and folios (short blocks in the
top and bottom 8% of the page) are left out of `paragraphs`; with `margins: true` they come back as
`margins`, which `inferNumbering` reads. Store `EXTRACTOR_VERSION` with what you extract, and re-extract
when it changes.

Version 2 (the default since 1.1.0) reads the text more as it is printed:

- It adds the spaces that tightly justified text sets by position alone. A gap counts as a space when it
  is wider than the line's usual gap between letters, and wider than a gap beside it, so evenly
  letterspaced words stay whole.
- It joins an accent drawn back over its letter ("u" and "¨" become "ü").
- It joins a PDF block to the one before when a sentence runs on into it: the block before doesn't end
  a sentence, and this one starts in lowercase.
- It joins words broken with a hyphen at a line's end, using the document's own words. The joined word
  is used if the document has it; the hyphen is kept if the document writes the word that way, or if
  both halves are words in it ("evidence-based"), or if the compound goes on ("face-to-face").

Pages are never joined. Pass `{ version: 1 }` to read text exactly as 1.0.0 did, for stored offsets
into that text. EPUB, MOBI, and AZW3 open too (`"epub"` and so on), laid out at a fixed size so
locations stay stable; they have no labels.

### Printed page numbers

```ts
import { inferNumbering, pinnedLabels, textQuality } from "@jmajerus/pdf-text";

const pages = doc.pages.map((p) => ({ page_index: p.index, label: p.label, text: p.paragraphs.join("\n\n"), margins: p.margins }));
const { numbering } = inferNumbering(pages, undefined, { offsets: { min: -9999, max: 40 } });
// A journal article printed from page 347: numbering.offset = -346,
// numbering.suggested_pin = { file_page: 1, page_label: "347" }
const labels = pinnedLabels([numbering.suggested_pin], pages.length); // ["347", "348", …]
textQuality(pages); // letters lost to ligatures ("Te" for "The"), unreadable characters
```

Evidence is the printed contents (books) and folios: a paragraph that is only a number, or a margin that
starts or ends with one. A number the same on every page (a volume, a year) never agrees with itself, so
it can't outvote the folios. The default offsets suit books (front matter of up to 40 pages); papers need
the wide range above. A pin is a list of ranges, `{ file_page, page_label }`, arabic or roman, each
running to the next; keep pins wherever you keep data that can't be rebuilt.

### Where the labels come from

```ts
import { decideLabels, labelToSend } from "@jmajerus/pdf-text";

const d = decideLabels(pages, { metadata: doc.metadata, pin, zoteroPages, offsets, autoUnpaginated: false });
// d.source: "pinned" | "pdf" | "inferred" | "zotero_pages" | "file" | "unpaginated"; d.labels: one per page
labelToSend(d.labels[i], d.source); // null unless the source is printed numbering: never cite a file position
```

One order for every service: a pin (`LabelRange[]`, or `"unpaginated"`; the caller checks it was made on this
file) → the PDF's own labels, unless they are only 1, 2, 3… (`positionsOnly`) → the numbering inferred from
the contents and folios, when it meets the bar below → a reference manager's page range that spans exactly the file's pages
(`zoteroPages`, papers) → unpaginated (tier 1) → the file positions (`"file"`). A reflowable document
(`reflowable: true`) is unpaginated.

An inferred numbering is cited without a pin only when it meets `INFERRED_BAR` (`meetsInferredBar`): at
least 5 folios agree (every page, for a PDF of fewer than 5) and most folios checked agree; or at least 3
contents entries agree, most entries checked agree, the agreeing headings span at least half the file, and
the folios aren't mostly against it. Below the bar the source stays `"file"`, `inferred` still holds the
numbering, and a note says to check a page and pin it.

Unpaginated detection (`detectUnpaginated`, `classifyProducer`) is for a PDF with no page-label metadata
and no numbering found:

- **Tier 1**: its Producer or Creator is a converter that lays a reflowable text out on pages of its own
  (calibre, ebook-convert, wkhtmltopdf, HeadlessChrome, Chromium, Chrome, Skia/PDF). With
  `autoUnpaginated: true` it is `"unpaginated"`, every label null. Off by default: then it stays `"file"`.
- **Tier 2**: its maker makes both kinds (Pandoc, WeasyPrint, Prince, Ghostscript, LibreOffice) or isn't
  named. It stays `"file"`.

Either way `detected` says which tier matched and which maker, and `unpaginated_hint` is true while the
source is `"file"`: check a page, then pin the printed numbering or pin it unpaginated. Any other maker (a
typesetter, a scanner) gets no hint. Pass the folios (`margins`) in `pages`: without them a converter's PDF
that prints page numbers in its foot looks like one that prints none.

### Quotes

```ts
import { locate, normalizeQuote, damagedSpellings } from "@jmajerus/pdf-text";

const anchor = locate(pages, "the words as printed", { ligatures: true });
// { start_page, start_offset, end_page, end_offset, text, prefix, suffix, reading?, restored? }
damagedSpellings("different"); // ["diferent", "dierent"]: how to search a text that lost ligature letters
```

`locate` takes `{ page_index, label, section_path, text }` pages and matches loosely (Unicode forms, curly
quotes, dashes, soft hyphens, spacing, then case). `text` is the stored wording, which the offsets refer
to. With `ligatures: true`, where the stored text lost letters set as ligatures, `reading` is the printed
wording with them put back.

### Renders, in a worker

MuPDF can't be interrupted, and a damaged file can keep it busy for minutes. `PdfRunner` runs tasks one at
a time in a worker thread, stops one past its time limit (`PdfTimeout`), and stops an idle worker. The
worker module is yours, so you choose the tasks:

```ts
// worker.ts
import { servePdfTasks, renderPage, thumbnail } from "@jmajerus/pdf-text";
type Task = { kind: "render"; data: Uint8Array; page: number; scale: number } | { kind: "thumb"; data: Uint8Array; width: number };
servePdfTasks<Task>((t) => t.kind === "render" ? renderPage(t.data, "pdf", t.page, t.scale) : thumbnail(t.data, "pdf", t.width));

// server.ts
import { PdfRunner, type RenderedPage } from "@jmajerus/pdf-text";
const renders = new PdfRunner<Task>({ url: new URL("./worker.js", import.meta.url) }, 30_000);
const { png } = await renders.run<RenderedPage>({ kind: "render", data: bytes, page: 1, scale: 2 });
```

To run a `.ts` worker under tsx, pass `execArgv: ["--import", "tsx"]` with the URL.

## Versions

Semver. A change to what extraction produces for the same file bumps `EXTRACTOR_VERSION` and the
package's minor version at least.

- 1.3.0: `decideLabels` cites an inferred numbering only when it meets `INFERRED_BAR` (`meetsInferredBar`);
  inferNumbering's evidence gives `contents_span` (optional in the type, so a `PrintedNumbering`
  built without it still compiles; the bar counts it as 0). Text is unchanged.
- 1.2.0: `metadata` (Producer, Creator) on a PDF's `ExtractedDocument`, and `readPdfMetadata`;
  `decideLabels`, `detectUnpaginated`, `classifyProducer`, `positionsOnly`, `zoteroRange`, `LabelSource`,
  `PRINTED_SOURCES`, `labelToSend`. Text and `EXTRACTOR_VERSION` (2) are unchanged.
- 1.1.0: extraction version 2.

## License

[PolyForm Noncommercial 1.0.0](LICENSE.md), as the rest of the repository.
