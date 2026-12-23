# MCP tools

corpus-mcp's tools, for an agent connected over MCP (`/mcp`, or stdio). People
can do the same things on the [admin pages](admin-ui.md).

## Names and titles

Every tool has two names. MCP clients show them in different places:

- The **name** (`tagging_worklist`) is the identifier the agent calls. Cloudflare's
  dashboard and Claude Code (`mcp__corpus__tagging_worklist`) show this one.
- The **title** ("Get books to tag") is the display name. Claude web's connector
  settings show this one.

Both are set where each tool is registered, in [`src/server.ts`](../src/server.ts).

| Name | Title | Writes | What it does |
|---|---|---|---|
| `search_corpus` | Search book text | | Full-text search (SQLite FTS5, BM25 ranking) over every indexed book. Words match their other forms (porter stemming: *network* finds *networks*), and common words such as *the* and *of* are dropped from plain queries (`dropped_words` lists them) but kept in quoted phrases. Returns ranked snippets with book, its shelves, page, printed page label, and section; a file held in several libraries counts once. A book's matches past `per_book` rank after the other books', so one book can't fill the page; the default is set on `/admin/search`, 0 means no cap, and `book_matches` is how many passages of that book match in all. Pages with `offset`: `has_more` says whether more follow, and `next_offset` is the offset for them. Supports phrases, prefixes, and filters by book, library, shelf, tag, or author. |
| `list_books` | List books | | Looks up books by title, author, tag, publisher, ISBN, citekey, or shelf. |
| `list_tags` | List tags | | Lists Calibre tags (Calibre-Web's *Categories*) as a tree; `.` nests them, and any tag filters `search_corpus` and `list_books` together with the tags below it. |
| `list_shelves` | List shelves | | Lists Calibre-Web's public shelves (topic collections) with book counts; any shelf name can filter `search_corpus` and `list_books`. |
| `get_book_outline` | Get book outline | | Returns metadata and the table of contents with the page where each section starts. For a PDF, also `page_labels` (where `page_label` comes from, with the printed numbering inferred from the contents and folios), `text_quality` (letters lost to ligatures, characters with no text), and, with no outline, `printed_contents` read from the contents the book prints. See [Printed pages](#printed-pages). |
| `read_book` | Read book text | | Returns contiguous text for a page range or a named section, within a character budget, and says where to continue. `skim: true` gives only headings and each paragraph's first sentence. |
| `render_page` | Render PDF page | | Returns a PNG of a PDF page, for figures, tables, and equations. |
| `cite_passage` | Cite a book | | A book's citation as a CSL JSON item, with a CSL locator for a page range, the reading position, and filing data: a BibTeX entry, a valid ISBN, or printed ISBN candidates, and the printed year when Calibre has none (see [Citations](citations.md)). |
| `pin_citekey` | Pin a book's citekey | ✓ | Records the citekey a book was given elsewhere, such as in the reference manager it was filed in, then refreshes the Zotero mirror and answers with the book's match (`zotero`, `zotero_state`, `zotero_note`). |
| `pin_page_labels` | Pin a PDF's page numbering | ✓ | Records a PDF's printed numbering when its `page_label`s are wrong (a PDF with no page-label metadata gets its file positions), or that it has none (`unpaginated: true`). Verify and `cite_passage` use it at once; the next refresh applies it to every `page_label` and to quote-mcp's anchors. See [Printed pages](#printed-pages). |
| `get_tag_vocabulary` | Get tag vocabulary | | The vocabulary's terms as Calibre tags, the controlled vocabulary for categories, with scope notes and, for terms not yet confirmed in terminology-mcp, their status. |
| `vocabulary_report` | Vocabulary report | | How Calibre's tags stand against the vocabulary: retired terms still in use, tags shaped like terms the vocabulary lacks, and books tagged only at a broad term. |
| `add_provisional_term` | Add a provisional term | ✓ | Proposes a term to terminology-mcp, copied from a reference-vocabulary term (`source`); usable for tagging at once, provisional until its owner confirms it there. |
| `tagging_worklist` | Get books to tag | | Books still without a tag proposal, with the context needed to choose tags. |
| `propose_tags` | Propose tags for a book | ✓ | Proposes 1–3 vocabulary tags for a book, for a person to review. |
| `find_open_books` | Find open books | | Searches two catalogues of free books for a subject the library is thin on, the [Open Textbook Library](https://open.umn.edu/opentextbooks)'s college textbooks and [OAPEN](https://library.oapen.org)'s academic books, and says which books are already held. See [Open books](admin-ui.md#open-books-adminopen-books). |
| `request_open_book` | Request an open book | ✓ | Downloads one of those books' PDFs to the Upload page, where a person reviews and adds it, or says why a person has to download it. |
| `status` | Corpus status | | Reports index freshness, counts, books that failed, have no text layer, or have no outline, which books are ready for a citekey, and the ISBNs, years, authors, and titles books print that Calibre lacks. |

Quotes are kept in quote-mcp, which has its own tools (`add_quote`,
`search_quotes`, `cite_quote`, and more). corpus-mcp's retired quote tools,
which only pointed there, were removed on 2026-11-13.

`status` was `corpus_status` until 2026-11-13. It was renamed so that a portal
prefixing each server's tools shows `corpus_status`, not `corpus_corpus_status`.

The tools marked *Writes* declare `readOnlyHint: false`; every other tool is
annotated read-only. Clients that group or gate tools by permission, as Claude web
does, use this hint. The writing tools change only corpus-mcp's own data
(`data.db`, and for `request_open_book` the files staged on the Upload page). corpus-mcp never writes to Calibre itself; approved tags reach
Calibre only through a job a person previews and applies (see
[Operations](operations.md#calibre-jobs)).

## Typical flows

- **Cite a passage:** `search_corpus` → `read_book` around a hit →
  `cite_passage`. Once the book is filed in a reference manager, record its key
  with `pin_citekey`.
- **Keep a passage:** quote-mcp's `add_quote`, with the book id or citekey as
  `work` (it checks the words against the book here), then its `cite_quote`.
- **Fill a gap:** when `search_corpus` finds little on a subject, `find_open_books`
  → `request_open_book` for the ones the owner wants. Their text can't be searched
  until a person adds them on the Upload page.
- **Tag books:** `get_tag_vocabulary` → `tagging_worklist` → `propose_tags`; a
  person reviews the proposals (see [Categories](categories.md)).

Book ids look like `main:42`. Any tool that takes a book id also takes the book's
citekey (such as `nye2011future`). Pages are 1-based.

A book's citekey is its Calibre `citekey:` identifier or its pinned key. A book with
neither (one not yet filed) answers to its proposed key instead, the one generated
from its Calibre metadata. Once a book is filed, its proposed key no longer finds
it: the tool fails with the key to use (`"<proposed>" was this book's proposed key;
it is filed as "<key>"`). A generated key moves when Calibre's metadata is fixed, so
it can't be relied on once a real key exists. A key a book used to have resolves
through holdings-mcp, which keeps former keys; corpus-mcp doesn't.

## Printed pages

A PDF's `page_label` is the number printed on the page. A PDF's own page-label
metadata gives it; many PDFs (scans, downloads, conversions) have none, and their
file positions are wrong whenever the printed numbering doesn't start on the first
page. *Zero Spaces* (`main:14`) prints one lower all the way through, behind a
ResearchGate cover sheet.

Every book has a label source ([src/label-source.ts](../src/label-source.ts)), the
same enum as papers-mcp's: `pdf` (the PDF's own labels), `inferred` (the printed
numbering read from the book's contents and page numbers), `pinned`, `file` (none
known, so the stored labels are file positions), or `unpaginated` (an EPUB or MOBI,
a PDF pinned `unpaginated: true`, or a PDF a converter made); `zotero_pages` is
papers-mcp's. Only `pdf`, `inferred`, and `pinned` labels are printed page numbers:
for `file` and `unpaginated`, `/api/verify`, its `anchor`, every anchor in
`/api/anchors/changes`, and `cite_passage` send `page_label: null` and no locator,
with `label_source`, so a file position is never cited as a page. `read_book`,
`search_corpus`, and the Reader still show the stored labels.

A PDF's source is decided when it is extracted
([src/label-decision.ts](../src/label-decision.ts), pdf-text's `decideLabels`),
reading its running heads and folios, which the stored text leaves out:

- its own labels, unless they are only 1, 2, 3…;
- else the numbering its contents and folios agree on, when the evidence is strong
  enough to cite without a check (pdf-text's `INFERRED_BAR`): at least 5 agreeing
  folios and most of those checked, or most contents entries, spanning at least
  half the book, with the folios not mostly against them;
- else `unpaginated`, when a converter made it (calibre, ebook-convert, wkhtmltopdf,
  a browser's print; tier 1, on unless `CORPUS_AUTO_UNPAGINATED=off`) and no
  printed numbering is found;
- else `file`, with `page_labels.unpaginated_hint` when a program that makes both
  kinds made it (Pandoc, Prince, WeasyPrint, Ghostscript, LibreOffice) or it names
  none.

A pin goes over the decision. `books.label_decision` keeps what it found, and
`get_book_outline` reports it in `page_labels`: `source`; for a pin,
`pin.state` (`applied`, `pending`: applied by the next refresh, or
`for_other_file`: pinned against a file since replaced, so not applied); the
converter in `detected`; and `inferred`, the offset, the evidence (contents
entries, folios, and how much of the book the agreeing contents span), and the
`suggested_pin`. For a `file` PDF whose numbering falls short of the bar,
`inferred` is the pin to check with `render_page`. For a PDF indexed before the
decision and not yet backfilled, `inferred` is read from the stored text alone,
without the running heads and folios.

`pin_page_labels` records the numbering: a file page and the number printed on
it, counting on from there in arabic or roman as given, or several `ranges` for
roman front matter and an arabic body. Pages before the first range get no label.
The pin is kept in `data.db` by Calibre UUID, with the file's sha256; the server
reads the index read-only, so the refresh (`corpus-mcp index`, every ten minutes)
writes it into the index and gives quote-mcp's anchors on the book their new
labels, each a `reanchored` change quote-mcp follows. Verify and `cite_passage`
apply a pin at once, before the refresh. `unpaginated: true` (not with a numbering
or `clear`; refused for EPUB and MOBI) says the PDF prints no page numbers: the
refresh takes every label away, and quotes from it are cited by chapter.
`clear: true` decides the book's labels again at the next refresh, as if it had
never been pinned; until then no labels are sent for the book.

`text_quality` reports words whose letters the text lost to ligature glyphs ("Te"
for "The", "afer" for "after", "dierent" for "different"), and characters with no
text (U+FFFD). quote-mcp's `add_quote` matches across lost ligature letters (the
verify answer's `restored`), so a passage is quoted as printed.
