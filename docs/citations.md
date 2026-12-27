# Citations, citekeys, and quotes

## Citations

`cite_passage` returns:

```json
{
  "csl": { "id": "nye2011future", "citation-key": "nye2011future", "type": "book", "title": "The Future of Power",
           "author": [{ "family": "Nye", "given": "Joseph S., Jr." }], "publisher": "PublicAffairs",
           "issued": { "date-parts": [[2011]] }, "ISBN": "9781586488925" },
  "locator": { "label": "page", "locator": "4-5" },
  "position": { "file_page": 19, "end_file_page": 20, "page_kind": "page", "page_label": "4", "end_page_label": "5", "section": "Part One › Chapter 1",
                "page": 19, "end_page": 20 },
  "citekey": "nye2011future", "citekey_source": "pinned",
  "bibtex": "@book{nye2011future, …}", "isbn": "9781586488925", "isbn_candidates": [],
  "warnings": []
}
```

- `csl` is a CSL JSON item. Its `id` is the citekey, or `calibre:<uuid>` when
  there is none. A Calibre author with a comma in the sort form ("Nye,
  Joseph S., Jr.") becomes `family` and `given`; one without becomes
  `literal`. `issued` is the year; empty fields are left out. Calibre has one
  author list, so an edited volume's editors are in it; the names marked as
  editors (on the Upload page when the book is added, or later on its admin
  page) go in `editor` instead of `author`, and in the BibTeX entry's `editor`
  field, which Zotero imports as its editor role.
- `locator` is a CSL locator: printed page labels for PDFs (physical pages,
  with a warning, when a PDF has none), and null for EPUB and MOBI, whose
  locations are not pages. `position` is where the passage is in the index.
- **Two kinds of page number.** `file_page` is a page's 1-based position in
  the file (a physical PDF page; for EPUB and MOBI a reading location, nothing
  to cite). `page_label` is the number printed on a PDF page, the one to cite.
  Every tool takes and returns these names (quote-mcp uses the same two).
  `cite_passage` takes either `file_page`/`end_file_page` or
  `page_label`/`end_page_label`, and refuses a label printed on more than one
  page. `page`, `start_page`, and `end_page`, the old names for file pages, are
  still accepted and returned for one release.
- `bibtex` is null when the citekey is blocked; `isbn` is null when Calibre's
  ISBN is missing or fails its check digit.
- Until consumers switch, the legacy `citation` field (`title`, `author`,
  `publisher`, `year`, `pages`) is also returned. The legacy `zotero_filing`
  calls, which named a tool no portal server has, were removed on 2026-11-13:
  file a book from `bibtex` or `isbn` with the reference manager's own tool
  (Zotero's `zotero_add_item`).

## Locators

- **PDF.** Pages are physical pages. Each page also keeps its printed label
  from the PDF's page-label tree, so physical page 19 can be cited as page
  `4`. Citations use the printed label.
- **EPUB and MOBI.** These reflow, so page numbers depend on layout. corpus-mcp
  lays every reflowable book out at one fixed size, which gives stable
  *location* numbers for reading. They are never presented as page numbers.
  Citations name the chapter, taken from the book's outline.

## Citekeys

Every book gets a proposed citekey (author + year + first significant title
word, as in `nye2011future`), built from its Calibre metadata by
[`@jmajerus/citekey`](../packages/citekey), a Better BibTeX–style rule packaged
for reuse (other projects install it from a GitHub release). The preset is
`CORPUS_CITEKEY_PRESET`: `author-year-word` (the default) or `bbt-default`.

To file a cited book in a reference manager, `cite_passage` returns a BibTeX
`@book` entry built from Calibre's own metadata (`bibtex`) and the book's
ISBN when it passes its check digit (`isbn`). The project that files the book
assigns the final key; `pin_citekey` (or a book's admin page) then stores it
against the book's Calibre UUID. Any BibTeX-safe key is accepted and kept as
given; one that doesn't follow this server's rule gets a warning. A pinned key
never changes on its own and is accepted anywhere a book id is. A `citekey`
identifier set in Calibre takes precedence over a pinned key.

A book with neither answers to its proposed key, since that is its only key. Once
the book is filed, its proposed key no longer finds it, and tools say which key to
use instead: a proposed key moves whenever Calibre's metadata is fixed.

Corpus-mcp only reads Zotero's citekeys; it never changes them. The suite rule for
anything that does change one (in Zotero, or by writing a book's key there) is to
add the old key to the item's Extra as a `tex.ids:` line, merged with any aliases
already there. Better BibTeX exports these as BibLaTeX `ids`, and Pandoc resolves
a citation of an alias to its entry, so manuscripts that cite the old key still
build.

Pinned keys live in `data.db`, which unlike the index is never rebuilt and is
backed up nightly. `status` lists books whose metadata blocks a key:
an unknown author, no year, or one author record naming several people.

When Calibre has no valid ISBN, `cite_passage` also returns `isbn_candidates`.
These are the checksum-valid ISBNs printed in the book's first and last pages,
each with its page, the printed line, and its binding (hardcover, paperback,
or ebook) when one is printed beside it. Copyright pages often list several
editions, and back pages often advertise other books, so these are offered for
someone to confirm, never filed automatically.

When Calibre has no publication year, the index reads the one the book prints
on its copyright page: "Copyright 2016 by …", "© Kit Eason 2022", "This edition
published 2005". It reads only the front matter, or the last pages when the
front has none, since a book's body can mention copyright with any year. The
year to cite is the edition in hand's: the latest copyright, edition, or
publication year printed, so a reissue's "© 1949 … introduction © 2003" gives
2003. A "first published" year counts only when nothing else is printed, and
reprint years never count. Citations, BibTeX, and proposed citekeys then use
that year, so the book is no longer blocked by "no year". `cite_passage` marks
it with `year_source: "printed"` and `year_evidence` (the page and line), and
warns that it should be confirmed and added in Calibre. `status` lists
these books under `printed_years`, and the admin book page shows every year
found.

The year is read for every book, so it also checks Calibre's: when Calibre has a
year and the book prints another, `cite_passage` adds `printed_year` (the year,
page, and line) and a warning to check which edition the file is. A later year in
Calibre can be right (a reprint or a later edition), so nothing is changed. A
ResearchGate cover sheet's "Book · December 2014" counts as a publication year.

Authors and titles are read the same way, for books whose Calibre metadata has
no author, several people in one author record, or a file name for a title
("awscloudprojects", "Book-layout1.indd"). The index looks for an "About the
author(s)" section (stopping before the reviewers), "by …" lines, and the
copyright holder (never a publisher, or the holder of a translation or an
introduction; the "Copyright, Designs and Patents Act" isn't a copyright line),
and uses the title page to order the names and confirm them. A
name printed only on the title page counts when its line holds one name, since
"Rahul Sharma Vesa Kaihlavirta" is two people. A British book's "The right of A
and B to be identified as the authors of this work" names all its authors, so
when it can be read, no other name counts. A title that's a file name is
matched to the printed line it was squashed from. Unlike a printed year, these
are only candidates: a wrong author does more harm than a missing one, so they
never go into a citation or a citekey. `status` lists them under
`title_pages`, and the admin book page and the dashboard's Authors card show
an editable correction beside the cover. Apply to Calibre saves the reviewed title,
individual authors, and publication year, then refreshes citation and citekey metadata. Books whose
text yields no candidates can be corrected in the same form while viewing the cover.

## Zotero

corpus-mcp can mirror a Zotero library, read-only, to see which Calibre books
are already filed there. zotero.org can be slow to answer, so nothing waits on
it: a background sync (every 30 minutes, and from the dashboard) copies the
fields matching needs into `data.db`, asking only for what changed since the
last library version, with long timeouts, retries, and Zotero's `Backoff` and
`Retry-After` headers honoured. Everything else reads the mirror.

- **Matching:** a book matches an item whose Extra holds `Calibre UUID: <uuid>`
  (written when a book is filed from `cite_passage`'s BibTeX), else one item
  with the book's ISBN, else a link a person confirmed. Items with the same
  title, first author (ignoring credentials such as "Ph.D."), and year are
  offered as candidates to confirm or reject, on the book's page and at
  `/admin/zotero`, as is the one item carrying an ISBN printed in the book's
  text (`reason: "printed_isbn"`). A printed ISBN never matches on its own:
  copyright pages print other editions' ISBNs.
- **Pinning:** a matched item's citekey (Zotero's `citationKey` field, or a
  `Citation Key:` line in Extra) is pinned to a book that has no key yet.
  A key that differs from a pinned or Calibre key is reported, never changed.
- **Duplicates:** other items with a matched book's title (ignoring a
  subtitle), first author, and year are listed as possible second copies.
- **Citing:** `cite_passage` adds `zotero` (the matched item)
  and warn before filing a book that is already there.
- **Setup:** make a key with read-only library access at
  zotero.org/settings/keys, put `CORPUS_ZOTERO_LIBRARY=users/<id>` and
  `CORPUS_ZOTERO_API_KEY` in `.env`, and run `npm run deploy -- --zotero`.
  To read holdings-mcp's copy of the library instead (on the LAN, no key, synced
  every 5 minutes by default), add
  `CORPUS_ZOTERO_API=http://holdings-mcp.localdomain:8000/zotero`.

## Quotes

Agents now save quotes in quote-mcp (its `add_quote`), which checks them
against the books here (`POST /api/verify`) and stores each one's anchor here
(`POST /api/anchors`; see [Operations](operations.md#access)). This server has
no quote tools. What follows describes the quotes still kept here,
saved by people (select text in a book's [reader](admin-ui.md#reading-and-saving-quotes-adminbooksidread)).
Either way, the passage is checked against the book's text. Quote marks, dashes,
spacing, case, and a page break inside the passage may differ; what's stored is
the book's exact wording. A passage that isn't in the book isn't saved, and the
closest passages are returned instead.

Each quote records:
- an anchor: its pages, offsets, and the text around it
- free-form tags for themes and forms (`overwork`, `parable`) and links
  (`cc:puzzle:<id>`), kept to one spelling each
- a note

Quotes have no categories of their own: the book gives the subject, and
searching by category matches the source book's categories.

When a book's file changes, its quotes are found again by their text, or
marked orphaned; never deleted. Quotes live in `data.db` and are backed up
nightly.
