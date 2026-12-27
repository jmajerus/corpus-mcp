# corpus-mcp plan

corpus-mcp is an MCP server that lets an agent search, read, and cite the
books in the Calibre libraries. It complements the LAN Zotero MCP server.
Zotero stays the catalogue and citation authority for scholarly works and
their attachments. corpus-mcp serves the long-form books that live in
Calibre and are not Zotero attachments.

Its first use is Concept Clusters authoring. An authoring agent looks up a
concept in the book corpus, reads the passage in context, and writes an
`info.citations` entry with a real locator (printed page or chapter).

`Corpus MCP plan.md` is the original Google AI draft. This document
replaces it as the plan of record. The section *Departures from the draft*
explains what changed.

## Decisions

| Area | Decision |
|---|---|
| Scope | Calibre books only. Zotero attachments stay with zotero-mcp. |
| Runtime | A dedicated Proxmox LXC (`corpus-mcp.localdomain`), on the same pattern as the zotero-mcp LXC, with the same `authoring` login. Nothing runs on the workstation except development and `npm run deploy`. |
| Transport | Streamable HTTP at `http://corpus-mcp.localdomain:8000/mcp`, plus stdio for tests and development. |
| Book source | The Calibre-Web server `calibre-web.localdomain` (CT 115) is the master. It serves one consolidated library, wherever its own settings put it (`config_calibre_dir`, plus `config_calibre_split_dir` in split mode); corpus-mcp never names the path. Neither the older calibre-server (`calibre.localdomain`) nor the workstation's Calibre files are used. |
| Book transfer | The corpus LXC pulls a read-only mirror over SSH every 10 minutes with rsync. It takes a consistent snapshot of `metadata.db` and copies only PDF, EPUB, MOBI, and AZW3 files. On CT 115 the sync key is forced to `deploy/corpus-source.sh`, which reads the library's location from Calibre-Web's `app.db` on every call and roots `rrsync -ro` at its book files. CT 115's disk volume cannot be mounted into a second container while CT 115 runs, so mounting it is not an option. |
| Index | A SQLite file inside the LXC with FTS5. It is derived data and can be rebuilt from the books at any time. |
| Libraries | `main`, the library Calibre-Web serves. The other folders on the volume (`tech`, `private`, and so on) are not pulled. A book tagged `private` in Calibre is never indexed (`CORPUS_EXCLUDE_TAGS`). |
| Language | TypeScript on Node 22, matching Concept Clusters. |
| Extraction | Pandoc is the preferred EPUB re-extraction backend, with logical block locations and a reusable document AST. Existing profiles stay pinned pending staged migration. MuPDF (WASM) handles PDF, MOBI/AZW3, and legacy EPUB profiles. See [Pandoc extraction](docs/dev-briefs/pandoc-extraction.md). |
| Writes | Read-only. corpus-mcp never writes to Calibre or Zotero. |

## Corpus facts (2026-10-24)

**On calibre-web.localdomain** (the source): `main` holds 504 books. Their
best formats are 237 PDF, 246 EPUB, 25 MOBI, and 2 others, and 73 carry an ISBN. It
consolidates the older libraries, including 378 of the 393 `tech` books. It
also includes 10 titles that are in the `private` library. Tag any of these
`private` in Calibre-Web to keep them out of the index. The first pull is 539
files, about 8.9 GB. Size the LXC's disk at 20 GB or more.

**From the development run** (on a workstation copy of an older library set):

- **Catalogue authority.** Each library's `metadata.db` is the authority.
  The `metadata.opf` files in book folders drift: one library had 67 books
  in its database but 95 OPF folders, and some folders reused an id. The
  indexer reads an in-memory copy of `metadata.db`, so it never locks or
  writes the file. Its `data` table names each book's format files. If a
  library's database cannot be read (for example, pulled mid-write), that
  library keeps its previous index.
- **MOBI has no outline in MuPDF** (0 of 55 files). MOBI-only books can be
  searched and read, but they have no chapter locators. On 2026-10-25,
  `tools/calibre-convert.sh --apply` added EPUBs to all 25 MOBI/AZW3-only
  books in `main` on CT 115. The indexer now prefers the EPUB, so the index
  holds 270 EPUB, 237 PDF, and no MOBI, and books without an outline fell
  from 39 to 14. *Suspicious Minds* now has 91 outline entries. Pins carry
  over, because they are keyed by Calibre UUID. KFX is not readable.
  Calibre-Web's own Convert needs *Path to Calibre Binaries* set to
  `/usr/bin` (it pointed at a nonexistent `/opt/calibre/`).
- **ISBNs are sparse outside `tech`.** Running Calibre's *Download metadata*
  on books you cite fills ISBN, publisher, and year. Citations and Zotero
  filing need these.
- **Scans.** A PDF with no text layer is indexed but empty. `corpus_status`
  lists it under `little_or_no_text`.
- **Speed.** About 1 second per book to extract. A rescan with no changes
  takes under 0.1 seconds.

## Locators and citations

Citable locators are what make this useful for authoring, so they get
first-class treatment.

- **PDF** has fixed pages. Each page records its physical index and its
  printed label from the PDF page-label tree (`Page.getLabel()`), such as
  `xii` or `47`. Citations use the printed label.
- **EPUB and MOBI** reflow, so their page numbers depend on layout. The
  service lays every reflowable book out at one fixed size, so its internal
  *location* numbers stay stable for reading and navigation. Those numbers
  are never presented as page numbers. Citations use the chapter, taken from
  the book's outline.
- Every passage records the outline path of the section that contains it,
  for example `Part II › 7. The Weak Ties`.

A book's id is `<library>:<calibre id>` (for example `main:42`). Calibre's
`metadata.db` supplies title, authors, publisher, date, language, tags,
ISBN, and UUID. The service never invents Zotero keys.

Concept Clusters citations have `title`, `author`, `publisher`, `year`,
`pages`, and `url`, and no chapter field. `cite_passage` returns exactly
that shape. For EPUB and MOBI books it leaves `pages` out and returns the
chapter in a separate `locator`. Adding a `chapter` citation field is a
possible Concept Clusters change. It is not required.

## MCP tools

| Tool | Purpose |
|---|---|
| `search_corpus` | Full-text search (FTS5, BM25) over passages. Returns ranked snippets with book, section, and locator. Filters by library, book, author. |
| `list_books` | Catalogue lookup by title, author, tag, or ISBN. Returns metadata, the format in use, and index status. |
| `get_book_outline` | Metadata plus the outline (table of contents) with locators. Read this before a long book. |
| `read_book` | Contiguous text for a page or location range, or for one outline section, with a character budget and a continuation cursor. |
| `render_page` | A PNG of one page, for figures and tables (PDF only; reflowable books have no fixed page). |
| `cite_passage` | A Concept Clusters–shaped citation object (`title`, `author`, `publisher`, `year`, `pages` or `chapter`, plus `isbn`) for a book and locator. |
| `corpus_status` | Counts, last scan time, and books that were skipped or failed extraction. |

## Architecture

```text
calibre-web.localdomain (CT 115)          corpus-mcp LXC
Calibre-Web's library ── pull ─────────▶ /srv/corpus/books/main/…
  (forced command: catalogue + rrsync -ro)  │
                     corpus-refresh.timer ▼  (pull → scan → extract → SQLite)
                                     /var/lib/corpus-mcp/corpus.db  (WAL)
                                        │  read-only
                     corpus-mcp.service ▼  Streamable HTTP :8000/mcp
                                        │
            Claude Code / CC authoring agents (MCP clients on the LAN)
```

- **Indexer** (`corpus-mcp index`) is a separate process, so a slow WASM
  extraction never blocks the server. It reads each allowlisted library's
  `metadata.db` and picks one format per book that exists on disk (PDF,
  then EPUB, then MOBI, then AZW3). It skips a file whose size and mtime are unchanged, and
  rehashes (SHA-256) the rest. It extracts only books whose hash changed,
  replaces their rows in one transaction, and deletes books that disappeared.
  `corpus-refresh.service` runs the pull and then the indexer. Its timer
  fires 10 minutes after each run ends. A failed pull still indexes what is
  on disk.
- **Server** (`corpus-mcp serve`) opens the database read-only and is
  stateless. It reopens files from disk only for `render_page`.

### Schema (SQLite)

See `src/db.ts`. The tables are `books` (catalogue metadata, file
identity, and status), `outline`, `pages` (text, printed label, and section
path per page), `passages` (about 220-word chunks that never cross a page)
with an external-content FTS5 index, and `meta`.

## Phases

Status: phases 1 and 2 are implemented and tested (17 tests, and a
development run over a copy of the libraries). Phase 3 was deployed on
2026-10-24 to `corpus-mcp.localdomain` (Debian 13, 2 GiB RAM,
20 GB disk), using the interim source access described under *Known issues*.
The first pull (8.3 GB) and index took 36 minutes, with a 1.3 GB memory peak.
It indexed 507 of 510 books: 237 PDF, 245 EPUB, and 25 MOBI. Two books have no
readable file, and one EPUB (`main:127`) is a damaged zip. The index is 1.1 GB.
A refresh with no changes takes 0.3 seconds.

1. **Core indexer.** Read the Calibre catalogue, choose formats, extract with MuPDF
   (text, outline, page labels), chunk passages, write SQLite, provide the
   `index` CLI. Tests use small generated fixtures. Done when the indexer
   handles a development copy of the allowlisted libraries with no unexplained
   failures.
2. **MCP server.** The tools above over stdio and Streamable HTTP, with tests
   through the SDK client.
3. **LXC deployment.** `tools/deploy.mjs` follows concept-clusters'
   `zotero-deploy`: it logs in over SSH as `authoring`, using
   `AUTHORING_DEPLOY_PASSWORD` from corpus-mcp's `.env` (formerly `../concept-clusters/.env`), and runs one
   `sudo -S` per host.
   1. You create a Debian or Ubuntu LXC `corpus-mcp.localdomain` with the
      `authoring` sudo login and a disk of 20 GB or more.
   2. `npm run deploy -- --provision` installs Node 22, rsync, the `corpus`
      service user, and its sync key, and pins CT 115's host key.
   3. `npm run deploy -- --source-setup` adds the restricted `corpus-sync`
      user on CT 115. While CT 115's `sudo` is broken, use
      `--source-setup-user-key` instead (see *Known issues*).
   4. `npm run deploy` builds, tests, uploads a release to
      `/opt/corpus-mcp/releases/<timestamp>`, switches `current`, installs the
      units, and starts the first pull and index. On later deploys it
      health-checks `/health` and rolls back to the previous release on
      failure.
4. **Concept Clusters demonstration.** First run 2026-10-25, in ZCode through
   the shared Cloudflare portal (three servers, one URL). It went from search
   ("confirmation bias") to *Suspicious Minds* (`main:53`, MOBI), then
   read_book, cite_passage, and BibTeX filing (Zotero item 39NZUGQQ), then
   `pin_citekey brotherton2015suspicious`. `file_zotero_reference` timed out
   at 30 seconds in Zotero web API mode, but had committed. The agent
   checked by citekey before retrying, which is the right recovery. The run
   also showed that EPUB/MOBI locations were easy to misreport as pages, so
   results now label them `location`.
   Original scope: Register the server with the authoring
   clients. Author one puzzle whose citation comes from a Calibre book, from
   search through to a validated draft. On the Concept Clusters side,
   `file_zotero_reference` now accepts an `isbn` (concept-clusters 9bbde28,
   PR #313, open as of 2026-10-24). On this side, `cite_passage` validates the
   book's ISBN check digit and returns the ready-made
   `file_zotero_reference({ isbn })` call as `zotero_filing`. All 73 indexed
   books with an ISBN pass the check. ISBN lookups go through Open Library or
   Google Books, so compare the metadata Zotero returns with the citation.
   Books without an ISBN need Calibre's *Download metadata*, or filing by DOI,
   URL, or item key.
5. **Durable data: citekeys, then quotes.** corpus-mcp gains `data.db` for
   data that can't be rebuilt from the books: pinned citekeys (see
   *Citekeys* below) and verified quotations (see *Quotes* below).
6. **Later, if needed.** Semantic search with sqlite-vec and a LAN embedding
   model, if keyword search falls short in practice. An optional
   `zotero_item_key` lookup by ISBN through zotero-mcp, so results show
   whether a book is already in Zotero.

## Citekeys (phase 5 design)

Citekeys complement ISBNs rather than replace them. An ISBN is a lookup
key: Zotero fetches metadata from Open Library or Google Books, which can be
wrong, and only 73 indexed books have one. A citekey is a name derived from
the Calibre metadata itself. The stronger filing route is a BibTeX entry
built from Calibre's metadata, carrying the proposed citekey, with no
outside lookup.

**Status.** Implemented and deployed on 2026-10-25 (version 0.2.0). Of the
510 catalogued books with a readable file or a failed extraction:

| Result | Count |
|---|---|
| Ready to file from Calibre metadata | 215 (ISBN filing reaches 73) |
| Author "Unknown" | 152 |
| No publication year | 130 |
| On a merged author record | 37 (21 records) |
| Colliding proposed keys | 3, all duplicate copies in `main` |

A blocked book can still have more than one blocker.

Calibre's year is the edition date (Sapir's *Language* becomes
`sapir2011language`), which is right for citing that edition.

**Rule.** `src/citekey.ts` is a TypeScript port of Concept Clusters'
`modules/citationKeys.js`: Better BibTeX's
`auth.lower + year + title.skipwords.select(1,1).lower`, with its
institution, publisher, and author-repeat fallbacks. A Calibre author whose
sort form has a comma ("Gough, James") is a person (Zotero's two-field
creator). One without a comma is an organization or a single name
(single-field), which is how Calibre's own sort works. Drift is caught by
`tests/citekey-cases.json`, built from Concept Clusters' test cases. Both
repos run it, and both copies must stay identical.

**Merged author records.** The first readiness count blamed 54 books on
missing commas. They were really 21 author records each holding several
people, such as `James Gough| Daniel Bryant` (Calibre shows a comma inside a
name as `|`). Some are one person in the same shape
(`Rousseau| Jean-Jacques| 1712-1778`), so they are not guessed at. They are
reported as `merged_authors` for splitting in Calibre. No sort-name change
is needed in Concept Clusters.

**Assignment and pinning.**

1. corpus-mcp computes `proposed_citekey` for every book at index time.
2. When a book is cited, `cite_passage` returns
   `zotero_filing: { tool: "file_zotero_reference", arguments: { bibtex } }`.
   The BibTeX `@book` entry uses the proposed key, title, authors,
   publisher, year, ISBN when present, and `note = {Calibre UUID: …}`.
3. Concept Clusters files it. It assigns the final key, adding a/b suffixes
   via `uniqueCitationKey`, because only it can see the whole collection.
   It writes the key to the Zotero item, puts the Calibre UUID in Extra, and
   returns the key.
4. The agent calls `pin_citekey({ book_id, citekey })`. corpus-mcp stores it
   in `data.db` keyed by Calibre UUID, so it survives renumbering and
   re-indexing. A pinned key never changes on its own, even after a
   metadata edit (the same policy as Better BibTeX).
5. A `citekey` identifier set by hand in Calibre-Web overrides both and is
   reported as such.

**Use.** `list_books`, `search_corpus`, and `cite_passage` return
`citekey` (pinned) or `proposed_citekey`. Every tool that takes a `book_id`
also accepts a citekey. `corpus_status` reports key readiness: books ready
for a key, and books blocked by an unknown author, missing year, or
malformed sort name.

**Printed ISBNs.** When Calibre has no valid ISBN, the indexer scans the
first 20 and last 5 pages for ISBNs (`src/isbn.ts`; a regex plus the
checksum, without isbntools). A match counts if it follows "ISBN" or is a
978/979 ISBN-13. Each distinct ISBN keeps:

- its page
- `position`: `front`, or `back`, where it is often an advert
- the printed line
- a binding label, read from a parenthetical after the ISBN, then the text
  before it, then the text after it

The results are stored with `ISBN_SCAN_VERSION`, so a heuristic change
recomputes them without re-extracting text. `cite_passage` returns them as
`isbn_candidates`, never as a filing, because a copyright page often lists
several editions and the right one is the edition held. Online lookup by
title is deliberately skipped: it uses the same sources as Zotero's ISBN
lookup and often returns a different edition. Live: 340 of the 434 books
without a Calibre ISBN print at least one.

**Concept Clusters side** (concept-clusters 2dc5bab, PR #313).
`file_zotero_reference` accepts `bibtex` and files the book from the entry's
own metadata, with no lookup.

- **Parsing.** "Surname, Given" becomes a person; a braced name such as
  `{Apple Inc.}` stays one organization.
- **Duplicates.** A book already in the collection is matched by ISBN (an
  ISBN-10 equals its ISBN-13), but only among up to 10 title-search results,
  because Zotero cannot search by ISBN. Failing that, title, first author,
  and year must all match. Two different ISBNs mean different editions.
- **Reuse.** A matched book keeps its existing citekey and gains the
  Calibre UUID in Extra if it lacks it.
- **Elsewhere in the library.** A book outside the collection is moved in,
  keeping its citekey.
- **Every route returns `citekey`,** including the ISBN route, so
  `pin_citekey` works after any filing.
- **Invalid ISBNs.** An entry whose ISBN fails its check digit is rejected
  outright. `bookBibtex` leaves invalid ISBNs out, so such books still file
  by BibTeX.
- **Shared cases.** `tests/citekey-cases.json` is copied there and passes.

**Prerequisite.** Calibre metadata hygiene, the same as for ISBN filing:
fill unknown authors and years, fix author sort names, and merge duplicate
books. `corpus_status` lists the books to fix.

## Quotes (built 2026-10-25)

Implemented as designed below, with these decisions:

- **Quotes have no categories of their own** (data schema 8 dropped
  `category_mode` and `categories`). The book gives the subject: search's
  `category` filter matches the source book's categories, followed live, and
  the pages show them greyed for context. Tags carry everything finer.
  - Why: most quotes would have taken their book's categories anyway, and the
    exceptions (an epigraph off the book's subject, a parable, a reflection
    on overwork or compassion) sit on a finer axis than the subject taxonomy,
    which is what tags are for. Dropping the choice removes work for agents
    and people, and the review queue it created.
  - What's given up: filing a passage under a more specific subcategory than
    its book. Tag it instead (`social-change`), and revisit if a real need
    appears.
  - The third decision, all on 2026-10-25: an automatic default to the
    book's categories, then an explicit four-way choice (undecided, book's,
    own, none), then this.
- **Tags are first-class.** A new tag reuses an existing tag's spelling
  (case-insensitive), so one theme keeps one name. Search returns every tag
  with its count. The quotes list shows them as a cloud that filters on
  click, and the editors suggest existing tags as you type. Tags hold themes
  (`overwork`), forms (`parable`, `epigraph`), and links (`cc:puzzle:<id>`).
- **Creating, for people.** A reader view (`/admin/books/<id>/read`) shows
  the text with saved quotes highlighted. Selecting a passage saves it
  through the same check `save_quote` uses.
- **Admin pages.** `/admin/quotes` (list) and `/admin/quotes/<id>`
  (context, citation, and editing of note and tags; delete).
  Each book page lists its quotes.
- **Re-anchoring** runs after every scan (`reanchorQuotes`). A quote is
  retried only when its book's file changes.
- **History.** Saves, edits, deletes, re-anchors, and orphanings go into the
  change log.
- **Lookup.** A category given as a bare name ("Sociology") resolves when it
  is unique in the vocabulary.

Original design:

A quote store for passages worth keeping, separate from Zotero. It starts
with Calibre books, where the server can check every quote against the
source text. The design leaves room for Zotero and web sources later.

**Storage.** The `quotes` tables in `data.db` (`/var/lib/corpus-mcp`), shared
with pinned citekeys. The index is derived and can be rebuilt; `data.db`
holds primary data and is never rebuilt. The server keeps opening the index
read-only and opens `data.db` read-write. These are corpus-mcp's first write tools, which is acceptable
behind Access. A nightly SQLite online backup goes to
`/var/lib/corpus-mcp/backups`, keeping 14 days, in addition to Proxmox
backups of the LXC. `export_quotes` returns everything as JSON.

**Verification.** This is the main reason to build it. `save_quote` takes a
book, a page, and the text the agent wants to quote. It checks that text
against the extracted page text.

- Matching is on normalized text: Unicode NFKC, curly quotes and dashes
  folded, soft hyphens and line-break hyphenation removed, whitespace
  collapsed, case kept.
- The search order is the given page, then the page after it (for quotes
  that cross a page break), then two pages either side, then the whole book
  via FTS on the quote's rarest words.
- On a match, the server stores the book's exact wording, not the agent's.
  It returns that wording, its locator, and any corrections it made.
- On no match, it saves nothing and returns the closest passages.
- Maximum length: 2,000 characters. Quotes stay quotes, not excerpts.

**Anchor.** Each quote records:

- the Calibre UUID, which survives renumbering (the `library:id` is kept
  only for display)
- the file's SHA-256 at save time
- start and end page, printed labels, and section path
- character offsets within the page text
- about 40 characters of text before and after the quote, like a W3C
  TextQuoteSelector

When the indexer re-extracts a book, it re-anchors that book's quotes by
exact text, then by prefix and suffix. A quote it cannot place is marked
`orphaned`; it is never deleted.

**Tags and Concept Clusters.** Tags are free-form. A loose convention links
quotes to Concept Clusters without changing its schema:
`cc:puzzle:<puzzle id>`, `cc:category:<slug>`, `cc:subcategory:<slug>`.
An authoring agent finds a puzzle's quotes with
`search_quotes({ tag: "cc:puzzle:…" })`.

**Tools.**

| Tool | Purpose |
|---|---|
| `save_quote` | Verify and store a quote, with an optional note and tags |
| `search_quotes` | FTS over quote text, notes, and tags. Filters: book, author, tag, saved date, status. |
| `get_quote` | One quote with its full anchor and surrounding context |
| `update_quote` | Change the note or tags. The quoted text is immutable; save a new quote instead. |
| `delete_quote` | Remove a quote |
| `cite_quote` | The Concept Clusters citation object plus the verified quote text |
| `list_quote_tags` | Tags in use, with counts |
| `export_quotes` | Every quote as JSON |

**Attribution.** When a request comes through Cloudflare Access, the
`Cf-Access-Authenticated-User-Email` header is recorded as `saved_by`. It is
informational only, because LAN requests bypass Access.

**Later.** Zotero sources would use the item key and page, verified through
zotero-mcp's full text where it is available. Web sources would use the URL
and access date and would be unverified. Both need a `source_kind` column,
which the schema includes from the start.

**Superseded (2026-10-27).** A separate Quote MCP is planned to own all
quotes: those from paper books imported from Zotero notes, and later these.
corpus-mcp would keep the anchors and the check against Calibre text. See
the quote-mcp repo's `PLAN.md`.

## Shelves

Calibre-Web's public shelves (Business, Literature, Main, Misinformation,
Tech) are topic collections stored in its `app.db`, not in the Calibre
library.

- **Export on CT 115.** The sync key's forced command is
  `deploy/corpus-source.sh`, installed as `~authoring/.local/bin/corpus-source`.
  It finds the library from Calibre-Web's settings, answers `library` and
  `catalogue`, dispatches read-only rsync to `rrsync -ro`, answers `shelves` with JSON
  from `app.db` (opened read-only, public shelves only), and refuses
  everything else. Tested: shell, `..` escape, write, and injection
  (`shelves; id`) are all refused. `app.db` is never copied, because it also
  holds password hashes.
- **Fetch.** `corpus-sync.sh` writes the export to
  `/var/lib/corpus-mcp/shelves.json`, replacing it only on success.
- **Load.** Each scan replaces `shelves` and `book_shelves` (with
  `book_shelves.book_id` joining `books.id`) in one transaction. A missing
  or malformed export leaves the tables as they were. Shelf book ids belong
  to `CORPUS_SHELVES_LIBRARY` (default `main`).
- **Tools.** `list_shelves`, a `shelf` filter on `search_corpus` and
  `list_books`, and `shelves` in book summaries.

## Categories (Calibre tags)

Calibre-Web's *Categories* are Calibre tags. Calibre nests them with `.`.
corpus-mcp offers `list_tags` (a tree with book counts at each level), a
`tag` filter on `search_corpus` and `list_books` that includes the tags
below the given one, and a tag-hygiene report in `corpus_status`.

**State (2026-10-25).** Tags are too sparse to filter by yet:

- 107 of 507 indexed books have any tag.
- There are 127 distinct tags; 105 are used once.
- 44 are BISAC codes from publisher metadata.
- Several are not subjects at all: publisher names, `MEAP V08`, `Sample Book`.
- `misinformation` (26 books) mirrors the Misinformation shelf.

**Status (2026-10-25).** Built and deployed. The vocabulary was first
`data/cc-taxonomy.json` (concept-clusters `authoring:taxonomy:export`, 175
slug tags); it is now a deployment file (see *Independence from Concept
Clusters*). The tools are `get_tag_vocabulary`, `tagging_worklist`, and
`propose_tags`. The review page is `/review` on the corpus server, with
`/api/tag-proposals`, `/api/vocabulary`, and `/api/tag-plan`; those routes
send no CORS headers, and their POST requires JSON. Apply with
`npm run tags:apply [-- --apply]`. The tag filter matches at any level.
First batch: 24 proposals for the Misinformation shelf, approved and
applied on 2026-10-25.

**Cleanup (2026-10-25).** `/api/tag-cleanup-plan` plus `misinformation` (a
duplicate of the Misinformation shelf) removed 137 non-subject tags from 91
books: BISAC codes, `Pragmatic Bookshelf`, MEAP statuses, `Sample Book`, and
pasted subtitles. Two false positives were kept by hand: `Minnesota` and a
Library of Congress subject heading. The rules were then tightened so
neither is flagged again.

That run hit a bug. For the 64 books whose tags were all removed,
`calibre-tags.sh` wrote its change summary in as a tag (e.g.
`- MEAP V03`). Tab-separated fields merged in bash's `read` when the
tag list was empty. A repair plan removed those 64 tags; nothing else was
affected. The script now separates fields with `\x1f`, and a test with a
stand-in `calibredb` covers the empty list. Each run backed up
`metadata.db` (`metadata.db.before-tags-*` on CT 115). After it: 85
distinct tags, no suspect tags.

**Plan: Concept Clusters taxonomy as the vocabulary** (chosen 2026-10-25).
Shelves stay as a few broad, curated collections. Tags become the granular,
many-to-many subject classification, mirroring Concept Clusters'
domain › category › subcategory (about 62 categories across 15 domains), so
"books for this puzzle's category" is an exact filter.

1. **Vocabulary snapshot.** A JSON export of Concept Clusters' taxonomy
   (domain names, category names, subcategory titles, and slugs), stored in
   corpus-mcp and refreshed when the taxonomy changes. corpus-mcp does not
   query the authoring database: the authoring brief keeps second programs
   off it. Open item: Concept Clusters provides the export (a command or
   MCP resource). Domain display names are not in `list_categories`, which
   gives only slugs such as `social-sciences`.
2. **Tag form: slugs** (changed from titles on 2026-10-25). For example,
   `social-sciences.psychology.social-psychology`; a category with no
   domain (`trivia`, `vocabulary`) sits at the top level.
   - Slugs are Concept Clusters' stable join ids, so a renamed category
     or subcategory leaves Calibre's tags valid. With titles it would have
     needed a re-tag pass.
   - Slugs need no workaround for the comma in names such as "Science,
     Technology & Society".
   - Titles are kept as labels ("Social Sciences › Psychology › Social
     Psychology") in `list_tags`, the vocabulary, and the review page.
   - Lookups and filters accept slugs or titles, at any level: `Psychology`
     and `psychology` both find `social-sciences.psychology.*`.
   - The cost: Calibre-Web's Categories list shows the slugs.
3. **Proposals.** A worklist tool hands an agent batches of books with
   context: title, authors, description, top-level outline titles, shelves,
   existing tags including BISAC, and the vocabulary. The agent records one
   to three vocabulary tags per book, with a short rationale. Proposals go
   in `data.db` (`tag_proposals`: Calibre UUID, tags, rationale, status), and
   any tag outside the vocabulary is rejected.
4. **Review.** You approve or edit proposals, as an exported plan file or a
   small review page.
5. **Apply.** `tools/calibre-tags.sh --apply <plan>` runs on CT 115 as the
   library owner, like `calibre-convert.sh`. It backs up `metadata.db`, then
   adds the approved tags with `calibredb set_metadata --field tags`, keeping
   existing tags. corpus-mcp itself stays read-only toward Calibre, and the
   next refresh picks the tags up.
6. **Cleanup.** The hygiene report lists BISAC, publisher, and status tags
   for removal once the vocabulary tags are in.

## Independence from Concept Clusters (agreed 2026-10-25)

A one-way dependency: Concept Clusters (CC) depends on corpus-mcp, and
corpus-mcp knows nothing about CC. Any project can reuse it with its own
vocabulary and citekey preset. corpus-mcp owns the formats (docs/categories.md); CC
adapts. Agreed with CC's agent, in order:

1. **Vocabulary** (done 2026-10-25). The `corpus-vocabulary/1` file, loaded
   from a configured path and reloaded on change; validation; retired terms
   (one replacement re-tags automatically, a split or drop goes to a
   person); `vocabulary_report`. `data/cc-taxonomy.json` left the repo.
   CC's export writes the format since concept-clusters c6817c2; the live
   file is that export (174 assignable terms of 187), installed with
   `npm run authoring:taxonomy:export -- --out
   .concept-clusters/corpus-vocabulary.json` in CC, then
   `npm run deploy -- --vocabulary=../concept-clusters/.concept-clusters/corpus-vocabulary.json`.
   The Interdisciplinary Studies category was an empty leftover and was
   withdrawn (4018daa), so every domain only groups; only `trivia` and
   `vocabulary` are assignable at the top level. No book was tagged with
   `interdisciplinary-studies` directly.
2. **Neutral citations** (done 2026-10-25). `cite_passage` and `cite_quote` return a CSL JSON
   item, a CSL locator (`{ label, locator }`, null for EPUB and MOBI), and
   corpus-mcp's reading `position`; filing becomes plain data (`bibtex`,
   `isbn`, `isbn_candidates`) with no tool names. One release carries the
   old `citation` and `zotero_filing` fields too, until CC switches.
   `pin_citekey` accepts any BibTeX-safe key and warns when it doesn't fit
   the preset. Pinned keys keep their case (lookups ignore it), so another
   project's camelCase keys survive. The old `locator` (page, section,
   label) became `position`; `isbn` is now the valid ISBN or null rather
   than Calibre's raw value.
3. **Citekey package** (done 2026-10-25, `citekey-v1.0.0`) `@jmajerus/citekey` in `packages/citekey`: pure ESM,
   no dependencies, released as a GitHub release tarball (`citekey-v<semver>`)
   because npm can't install a git subdirectory. `proposeCitekey(csl,
   preset | options)`; presets `author-year-word` (today's rule, the default)
   and `bbt-default` (Better BibTeX's `auth.lower + shorttitle(3,3) + year`).
   The cases file moves into the package, with CSL input and a preset per
   case. corpus-mcp uses it as an npm workspace (`packages/citekey`), and the
   deploy ships its build. Checked against the live catalogue before
   release: the same proposed key and blockers for all 510 books. Options
   added beyond the first draft: `order` (BBT puts the year last).
4. **Own environment** (done 2026-10-25). corpus-mcp's own `.env`
   (gitignored; `.env.example` lists the settings), no longer
   `../concept-clusters/.env`. It holds the authoring password and
   `CORPUS_VOCABULARY_SOURCE` as the default input for an explicit vocabulary
   installation. A normal deploy does not refresh the vocabulary. When using
   the file fallback, set `CORPUS_TERMINOLOGY_URL=off` and run
   `npm run deploy -- --vocabulary[=file]`; otherwise terminology-mcp following
   supplies the vocabulary.

## Zotero mirror (stage 1 built 2026-10-25)

Read-only, against the personal library CC files into; CC stays the only
filer. Design for zotero.org's latency (ZCode saw `file_zotero_reference`
time out at 30 s after the item was created):

- **Mirror, not calls.** `zotero_items`, `zotero_isbns`, and `zotero_links`
  in `data.db` (schema 9). A sync fetches `items/top?since=<version>`
  (including trashed, to drop them) and `deleted?since=`, pages by what came
  back, and saves the version last, so an interrupted sync repeats rather
  than skips. 90 s timeouts, four tries, `Backoff` and `Retry-After`
  honoured. One sync at a time (`ZoteroSync`), on a 30-minute timer in the
  server and as the dashboard job "Sync from Zotero now".
- **Matching:** Calibre UUID in Extra (CC appends the BibTeX note there),
  then a unique ISBN, then a confirmed link; title + first author + year
  (±1) are candidates. An item whose Extra names another Calibre book is
  never a match or candidate for this one.
- **Pinning:** automatic for matched books with no pin and no Calibre key,
  as change source `zotero`; mismatches are reported only.
- **Duplicates:** beside a match, other items with the same title (without
  a subtitle), first author, and year within one are listed as possible
  duplicates on `/admin/zotero`, the dashboard, and the book page. "Not a
  duplicate" hides one for that book (a rejected link). The first sync found
  two: *Suspicious Minds* (CC's filing on 2026-10-25 made a second copy,
  J2U9WJQC, of 39NZUGQQ) and *We Want Them Infected* (UX3VGXQA, 2022, sparse,
  beside 9ANN23KL, 2023, Redhawk, ISBN 978-1-959346-03-6).
- **Merges are followed** (data schema 10). Merging duplicates in Zotero
  trashes the others and records `dc:replaces` on the kept item; the mirror
  stores those keys, and a confirmed link or Calibre UUID that pointed at a
  merged-away item moves to the kept one. The pin does not move: if the
  kept item's key differs, it is reported as a mismatch for a person.
  Keep the `Calibre UUID:` line in the kept item's Extra, because Zotero
  eventually empties its trash.
- **Key origins, for the record:** `howard2023we` is the rule's key (Better
  BibTeX's skip words do not include "we"); `howard2022infected` came from
  outside the rule, chosen by hand.
- **Not yet:** quote export as child notes (stage 2, write key, a
  `Zotero-Write-Token` on every write so a timed-out write can be retried
  without a duplicate).
- **Switching on:** `CORPUS_ZOTERO_LIBRARY` and `CORPUS_ZOTERO_API_KEY` in
  the workstation `.env`, then `npm run deploy -- --zotero`.

## Admin dashboard (2026-10-25)

`/admin` on the corpus server.

- **Metrics.** `corpus_status` reduced to counts, plus:
  - refresh history (an index `scan_runs` table)
  - the last pull (`sync-status.json`, written by `corpus-sync.sh`)
  - file sizes, backup age, and free disk space
  - a status strip for zotero-mcp, calibre-web, and authoring (HTTP probes,
    cached for 30 seconds)
- **Jobs.** Defined in `src/jobs.ts`. One runs at a time, logs stream to the
  page, and history is kept in the `data.db` `jobs` table.
  - *Refresh now* starts `corpus-refresh.service` through a polkit rule
    (`deploy/50-corpus-refresh.rules`, start only, that unit only) and tails
    `refresh.log`.
  - *Back up* runs in process.
  - *Tags*, *cleanup*, and *convert* are preview, then apply. The apply
    reuses the preview's stored plan, needs a successful preview under an
    hour old, and refreshes afterwards. They run as `tags-preview`,
    `tags-apply`, `convert-preview`, and `convert-apply` in CT 115's forced
    command, using the installed `calibre-tags.sh` and `calibre-convert.sh`.
    Each apply backs up `metadata.db`.
- **Auth.** Every write, `/review` approvals included, needs a
  `Cf-Access-Jwt-Assertion` token verified with `jose` against the team's
  keys, issuer, and the corpus application's AUD tag (`src/access.ts`, on
  the pattern of concept-clusters' `accessAuth.js`). Without both settings
  every write is refused. Direct LAN access was read-only until 2026-10-29;
  now the LAN is trusted, as `/mcp` always was, and LAN edits are recorded
  under `CORPUS_LAN_ACTOR` (see docs/operations.md, *Access*).
- **Verified.** The polkit rule allows starting the refresh and refuses a
  restart of corpus-mcp or a stop of the refresh. The dispatcher runs the
  named commands and refuses a shell, injection, and an rsync write.

## Admin suite (2026-10-25)

The admin follows Concept Clusters' model: current-state pages first, and
history kept apart on `/admin/changes`.

- **Parity.** Anything an MCP agent can change, a person can change in the
  admin. Agents propose category sets (`propose_tags`) and pin citekeys
  (`pin_citekey`). On a book's page a person sets the complete category set
  (recorded as an approved proposal by that person) and pins, replaces, or
  unpins the citekey.
- **Complete sets.** An approved proposal is the book's complete set of
  vocabulary tags. `tagPlan` adds and removes vocabulary tags to match; other
  tags are never touched. A book page can preview and apply just that book.
- **Pages.** All on one layout (`src/web/layout.ts`): Dashboard, Books (list
  and detail), Categories, Citekeys, Proposals (formerly `/review`, which now
  redirects), Shelves, Jobs (list and detail; the job page replaced the
  earlier dialog), and Changes.
- **Change log.** `data.db` `changes` records Calibre writes from admin jobs
  (from the scripts' `@@change` lines), changes a refresh sees in Calibre
  (including edits in Calibre-Web; those already logged by a job are
  skipped), proposals and reviews, category edits, and citekey pins and
  unpins.

## Remote access (Claude web)

Claude web reaches the server through Cloudflare. The path is a Cloudflare
Tunnel public hostname pointing at `http://corpus-mcp.localdomain:8000`,
then a self-hosted Access application in front of that hostname, then a
Cloudflare MCP Server object whose URL ends in `/mcp`. The setup mirrors
zotero-mcp's.

- **One connector per server, for now.** Claude connects to corpus-mcp as
  its own custom connector, through its own Access application. A single
  Cloudflare MCP portal bundling several servers can work, but its OAuth
  logins don't yet sync smoothly across servers. Separate connectors avoid
  that.

- **Claude's OAuth callback.** Add `https://claude.ai/api/mcp/auth_callback`
  to **Allowed redirect URIs** in the Managed OAuth section of the
  self-hosted Access application. Cloudflare's Claude instructions put it
  under a portal's *Advanced settings*, but those apply only when Claude
  connects through a portal. Without it the OAuth handshake fails, even
  though the tunnel and origin are healthy.
- **Origin HTTP behavior.** The server answers CORS preflight (`OPTIONS`,
  204) and returns 405 for `GET` and `DELETE`, because a stateless server has
  no stream or session to offer.
- **Tool list changes.** After a deploy that changes the tool list, run
  **Sync** on the MCP Server object, then refresh the Claude connector and
  start a new conversation.

## Living taxonomy (proposed 2026-10-26)

**Status (2026-11-04):** stage 3's subscriber is built: the vocabulary follows
terminology-mcp's `cc-subjects`, `add_provisional_term` proposes terms there,
and stage 1's overlay is gone (see [Categories](docs/categories.md#following-terminology-mcp)).
Concept Clusters retired its push (its PR #322), so the intake and its service
token are gone too. The supported sources are terminology-mcp following, or an
explicit file installation with `CORPUS_TERMINOLOGY_URL=off` (see
[Categories](docs/categories.md#following-terminology-mcp)).

**Historical proposal:** the following stages record the original design, not
a current implementation plan. Stage 1 is retired; its route, service-token
authentication, Access application, and overlay must not be restored.

The taxonomy will keep growing:
missing subcategories now, new fields of knowledge later.

**Where the vocabulary comes from today.** CC's `export-taxonomy.mjs` builds
it from CC's live category registry (`taxonomySnapshot.js`), so a
subcategory can exist before any puzzle uses it. But:

- Domains are code (`DOMAINS` in `puzzles/domains.js`): a new field of
  knowledge needs a CC change and deploy.
- Renames aren't recorded: the export writes `retired: []`, "kept by hand
  until Concept Clusters records subcategory id changes", so the automatic
  re-tag on retire never gets its input.
- `trivia` and `vocabulary` sit in the tree as top-level terms. In CC they
  are deliberately domainless browse homes; puzzle type is CC's separate
  `puzzleKind` field (topic-based | vocabulary-context | trivia-quiz).
- The export reads only *published* category documents (LAN Postgres), and
  publishing is immediately live for players. CC has no provisional state,
  so a subcategory coined during research reaches corpus-mcp only by
  appearing on the public site.

**The workflow this should serve: research before authoring.**

1. Gather: for a topic, pull books, passages, and quotes from corpus-mcp and
   papers and notes from zotero-mcp.
2. Shape: the material suggests structure, sometimes a subcategory that
   doesn't exist yet.
3. Author: `plan_puzzle_references` and the draft, built on sources already
   in hand.

In this historical workflow, step 2 was a detour: define the subcategory in CC,
run the export, explicitly install it with `--vocabulary`, and come back. The term id is
the key that joins every stage: the Calibre tag on books, the tag on saved
quotes, the natural Zotero tag or collection for the topic, and CC's
subcategory. A key every stage uses shouldn't be owned by the last stage
and reach the others by export.

**Destination: a master taxonomy server.** Fields of knowledge maintained
on their own terms, in a service of its own. CC and corpus-mcp both depend
on it and neither depends on the other, which dissolves the conflict
between the dependency direction (CC depends on corpus-mcp, never the
reverse) and "corpus-mcp never edits the vocabulary": that conflict exists
only while one of the two holds the taxonomy. Stages 1 and 2 are stepping
stones, and everything they create carries over. Settled with CC's agent on
2026-10-26 (it read CC's code; nothing changed on either side yet).

**Stage 1 (retired): CC vocabulary push and corpus-mcp overlay.**

This intermediate design was superseded by terminology-mcp following. The local
overlay was removed when stage 3 shipped, and Concept Clusters retired its push
in PR #322. `POST /api/intake/vocabulary` and its service-token authentication
have been removed; the dedicated Access application is no longer part of the
supported architecture. These are historical components, not work to implement.

For a standalone file fallback, disable following with
`CORPUS_TERMINOLOGY_URL=off` and explicitly install the validated vocabulary with
`npm run deploy -- --vocabulary[=file]`. Regular deployment does not install a
vocabulary or re-enable the retired intake.

**Stage 2: CC maps its categories to terms.** An optional master-term id on
CC's category and subcategory documents (CC's proposal). CC slugs stay as
they are; they are in player URLs, catalogue ids, and share links. A move
inside CC is CC's business; a move in the master only updates CC's
mapping. CC's DOMAINS stay CC's own navigation layer, mapped to terms
rather than replaced. CC's cost (its estimate, moderate): a schema field,
create/update/get/list_category, a structured field in the category editor
(no raw-JSON editors), validation, a hosted worker deploy, D1 replication.
Can come any time before stage 3.

**Stage 3: the master taxonomy server** (working name terminology-mcp,
after FHIR-style terminology servers: code systems, value sets, and concept
maps are close to our schemes, concept sets, and stage 2's mapping). Seeded from the overlay and CC's
taxonomy; CC's export (`export-taxonomy.mjs`, `taxonomySnapshot.js`)
retires. CC's authoring, including its remote MCP, runs on the LAN behind
Access, so it can read a master server on the LAN directly. Anything on
CC's public site or in CI still needs a snapshot CC checks in. Design
points:

| Area | Decision |
|---|---|
| Ids | Opaque stable ids, the path a derived alias Calibre tags keep using. A path id breaks every consumer's tags when a term moves. |
| Granularity | Each consumer picks its level; deeper tags roll up to the ancestor. "Depth N" means N, or the leaf if shallower; some consumers want a hand-picked set of terms (a profile). CC shows only terms with content. |
| Changes | A published changelog: added, renamed, moved, split, merged, retired, since version X. Generalizes today's retired-with-one-replacement re-tag. |
| Terms | Scope note, alternative labels, optional links to Wikidata or LCSH. Seed scope notes from the Scope column of the domains table in CC's `docs/TAXONOMY-ROADMAP.md`, not CC's `info` texts (player-facing copy CC keeps). Roughly SKOS, which also gives an export format. |
| Top-level terms | The roadmap's admission test, first condition (a real institutional home) as is; its second ("ten puzzles…") is about CC's content, so the master needs its own, e.g. corpus holdings. |
| Proposals | Consumers propose terms; the owner decides. Fits beside `/admin/proposals`. `vocabulary_report` and tag proposals that found no term are the editor's evidence. |
| Puzzle kinds | Leave `trivia` and `vocabulary` out of the subject tree; CC keeps them as local categories with no mapping. Whether they leave CC's navigation is a separate decision. |

**Stage 3: subscribers, impact, and holds** (brainstorm 2026-10-29). How
the master manages its dependents and shows what a proposed change would
break.

- *Additions are free.* Adding a term to a scheme, adding it to a named
  concept set, adding a relation, or editing a scope note goes out to every
  subscriber at once. Renames, moves, merges, splits, retires, and removed
  relations are the breaking kinds, and only those go through the steps
  below.
- *Subscribers and cursors.* The changelog is numbered. Each consumer (CC,
  corpus-mcp, quote-mcp, a Zotero tag sync) registers and keeps an "applied
  through N" cursor. The server notifies on change, but the log is the
  truth: a subscriber that was down catches up from its cursor, the same
  lesson as CC's drain loop.
- *Usage reports.* Subscribers report which term ids they use and how much
  (puzzles, books, quotes, concepts). A proposed breaking change is shown
  with its impact before it's applied ("retire X: CC 4 puzzles, corpus-mcp
  12 books and 30 quotes"). This is the dependency view; without it, a hold
  or a veto has nothing to go on.
- *Holding delivery* (each subscriber alone, always available). A
  subscriber stops advancing its cursor while it's mid-migration; changes
  queue and replay in order on release. Nobody else waits.
- *Gates* (opt-in per subscriber and per change kind). A breaking change is
  proposed first; gate subscribers answer ok or "blocked because…" (CC:
  "this slug is in 40 player URLs"). A veto with a reason, not a lock.
  Consumers that key on ids mostly see renames as label changes; slug-keyed
  consumers (CC's URLs and catalogue ids) are the ones that need a gate.
- *Edit holds* (rare escape hatch). Scoped to a term or subtree, never the
  whole taxonomy; a lease with an owner and an expiry, renewed while
  needed, logged when it lapses. Edits made under a hold are queued as
  pending, not refused. This reverses stage 1's "an unreachable consumer
  never blocks a write" on purpose, which is why it's opt-in and bounded.
- *Relations, not an ontology.* Schemes (topic hierarchies), collections
  (named concept sets, like quote-mcp's sets), broader/narrower, and
  associative links: `related` plus a small, named set of typed relations
  such as quote-mcp's `opposite`. The server stores and serves them and
  does not reason over them (no OWL, no inference); a new relation type is
  a deliberate addition. Full connectivity through these links is the goal
  for concept terms, and feeds graph views like WorkCreatively's.

**Cautions from CC's roadmap.** Its failure mode: "defining the taxonomy
first and growing content into it produces authoring to fill headings."
Terms coined during research are content-driven and fine; filling in
fields ahead of content is not, and is ongoing classification upkeep for
the editor even when players never see empty terms.

**Topic dossier.** The research phase's working set: a (possibly
provisional) term, the books and Zotero items gathered under it, and the
quotes. Since every system shares the term id, it may need no new storage,
only a view across them filtered by that id, read by the authoring server
when planning references.

**Applied taxonomy.** What corpus-mcp alone can publish: each term with its
book counts, pinned citekeys, and tagged quotes, plus the health feed above
for the taxonomy's owner. First consumer: CC's reference planning ("which
books I own can back a puzzle in Political Behavior?").

Related: the manuscript toolkit plan
(`struggle-against-dehumanization/docs/Manuscript Notes/manuscript-toolkit-plan.md`) would
be another consumer, using these terms for what a passage is *about*
alongside IASP for what it *does*.

## Public catalogue (stage 1 built 2026-10-28)

The library's catalogue can be public while everything else stays private:
titles, authors, year, publisher, ISBN, language, format, subjects (the
vocabulary terms a book carries, and the terms above them), Calibre-Web's
public shelves, and citekeys. Book text, page images, quotes, proposals, the
change log, and `/admin` and `/mcp` are never public. It follows quote-mcp's
public site (its PLAN.md, "The public site" and "Hosting the public site"),
and the two link to each other by a convention, not shared code.

- **Settings.** `CORPUS_PUBLIC` is `none` (the default: nothing changes, and
  `/` redirects to `/admin`) or `catalogue`. `CORPUS_PUBLIC_TITLE` names the
  site, `CORPUS_PUBLIC_URL` is its public base URL, `CORPUS_SITE_LINKS` lists
  other public sites, and `CORPUS_PUBLIC_PORT` starts a second listener that
  serves only the public pages, whatever a proxy sends it.
- **The snapshot** (`src/public/snapshot.ts`). What's public is copied into
  its own SQLite file, `public.db`, renamed into place so a reader never sees
  half of it, and left alone when its content hash hasn't changed. The rules
  for what's public live only here. The server rebuilds it on start and every
  `CORPUS_PUBLISH_INTERVAL_MINUTES` (10), which picks up scans, pins, category
  changes, and Zotero matches; `corpus-mcp publish` rebuilds it by hand.
- **The pages** (`src/public/site.ts`) read only the snapshot, through a small
  async store interface (`src/public/store.ts`), so the same code can run over
  D1 in a Worker. `/` (counts, search, shelves, top-level subjects, linked
  sites), `/books` (by author, or a search over titles, authors, and
  subjects), `/books/<id>`, `/subjects[/<tag>]`, and `/shelves[/<id>]`. Pages
  are cacheable, with the snapshot's hash as their ETag.
- **Linking with quote-mcp** (agreed with its session 2026-10-28).
  `/site.json` gives `{ version: 1, name, kind: "library", url, level,
  citekeys: "/api/public/citekeys" }`. The key list maps each book's citekeys
  and Zotero item keys (`users/<id>/<key>`) to its page. Only real keys go in:
  a pinned or Calibre citekey, and the Zotero item the mirror matched the book
  to, with its citekey; a proposed citekey never does. On each rebuild the
  server fetches the linked sites' `site.json` and key lists and stores them
  in the snapshot; a book page links to the same work there ("Quotes from this
  book"), matched on either key. A site that can't be reached keeps its last
  links.
- **Off the LAN** (built 2026-10-28, copied from quote-mcp). The snapshot's
  changed rows are queued and drained to D1, on concept-clusters' published
  replica: `src/public/drain.ts` compares each row (table, key, hash) with
  what was shipped whenever the snapshot's hash changes, queues new, changed,
  and removed rows in `replica.db` beside the snapshot, and every 15 seconds
  ships them in batches in dependency order (`src/public/replica.ts`; removals
  in reverse, `meta` last). A row is recorded as shipped only if its hash
  still matches; a failure stays queued. D1 is a replica only: nothing else
  writes it.
  - The drain reaches D1 through the proxy Worker (`worker/proxy.ts`,
    `corpus-mcp-d1-proxy`), set by `CORPUS_D1_PROXY_URL` and
    `CORPUS_D1_PROXY_TOKEN`, which deploy copies from `.env`; or Cloudflare's
    REST API (`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`,
    `CORPUS_D1_DATABASE_ID`). `/health` reports its state under `replica`.
  - The public Worker (`worker/index.ts`, `corpus-mcp-public`) serves the same
    pages (`src/public/site.ts`) from D1 through `worker/d1.ts`, on its own
    hostname, and answers 503 until a whole snapshot has arrived.
  - Its own D1 database, `corpus-mcp-public`, never quote-mcp's: both
    snapshots have a `meta` table.
  - `corpus-mcp publish` rebuilds and ships once; `--sql <file>` writes a
    file that loads a local D1 (`npm run worker:load`, then `worker:dev`);
    `--status` shows the queue.

## Calibre downstream (proposed 2026-11-16)

**Goal.** Keep Calibre, Calibre-Web, the desktop app and the converters; Calibre is
not easily replaced and stays a dependency. What changes is that it stops being the
upstream source of truth for what the suite knows about a book. Zotero is the truth
for the edition, corpus-mcp keeps the record it serves and reconciles edits from
every place they are made, and Calibre stays the home of the copy: its files, its
UUID and its shelves. This revises the *Book source* and *Writes* rows in Decisions
once built.

**Why now.** The Calibre UUID is the join key across corpus-mcp (anchors, pinned
citekeys, Zotero links, tag proposals) and quote-mcp (a work's `calibre` origin,
and the book on every checked quote). When a record is trashed in a duplicate merge,
those references are stranded unless each is moved (see
[duplicate merges](docs/dev-briefs/duplicate-merges.md)). Quotes are collected
continually, so the number of such references keeps growing.

**Principle: edit anywhere.** Metadata is edited wherever the interface is best for
the job: Calibre's desktop app, Calibre-Web, Zotero, or corpus-mcp's admin. That
stays the primary consideration. No surface is read-only, and none is silently
overwritten.

Sync is what keeps that principle workable as the suite grows. corpus-mcp already
does things Calibre does not (refusing duplicates on upload, reviewed categories,
metadata repair, citekeys), and each new capability is another place where a book's
record is read or changed. Without sync, every richer interface adds drift, and the
choice of where to edit starts to matter. With it, an edit made in the best place
for the job reaches the others. Sync is therefore a committed part of this plan,
deferred in order only: the identity work below is smaller and finishes the
duplicate merges first.

### 1. Identity

**Decided 2026-11-16: three levels, and no new id authority.**

| Level | Durable identifier | Owner |
|---|---|---|
| Edition (what is cited: pages, ISBN, citekey) | The Zotero item | Zotero |
| Copy (a Calibre record and its files) | The Calibre UUID, as now | Calibre |
| Work (editions of one book, print and ebook) | None; a computed grouping, if wanted | holdings-mcp, derived |

Zotero stays the durable edition identifier. It already holds the bibliographic
record, the Better BibTeX citekeys, and the per-manuscript collections exported as
BibTeX, none of which should be rebuilt elsewhere. Works not yet filed keep their
interim keys (`calibre:<uuid>`, `quote:<id>`), which holdings-mcp's `former_keys`
already carries over on filing; anything quoted has to be filed before it can be
cited, so it ends with a Zotero item.

holdings-mcp does not mint ids. It stays read-only and rebuildable from the other
servers. A registry there would put it in every save path (quote-mcp's add_quote,
corpus-mcp's intake), need backups and merge tooling, and give three stores a
second id to keep in step, which is the Calibre UUID problem again.

**No corpus-owned copy id** (reconsidered the same day). It was proposed when the
aim was to leave Calibre. With Calibre staying, the Calibre UUID is a sound copy
identifier: stable, unique, and already what every table and quote-mcp use. A second
id would mean migrating every table and API for no gain. The two cases where a UUID
stops naming a live record are covered by one small table instead:

- `book_aliases (old_uuid → uuid, reason, at)`. A duplicate merge records the trashed
  record's UUID as an alias of the keeper's. A re-imported or restored record whose
  file hash matches a book that has gone is offered as an alias the same way.
- Every lookup by UUID resolves through aliases: verify, the books feed (each book
  lists its `former_uuids`), anchors, and the reader's call to quote-mcp, which asks
  for the keeper's UUID and each alias.
- References that describe the edition (citekeys, Zotero links, tag proposals) still
  move to the keeper at merge time, as PRs #43 and #44 do. An alias is for outside
  references corpus-mcp cannot rewrite.

### 2. Sync: three-way per field

Each field the corpus record shares with a surface (Calibre: title, authors, date,
publisher, identifiers, tags, series, comments; Zotero, for filed works: title,
creators, date, publisher, ISBN) keeps the last value synced with that surface.
On each refresh or mirror sync, with *surface* the value there now, *synced* the last
synced value and *corpus* the record's:

| Surface vs synced | Corpus vs synced | Result |
|---|---|---|
| same | same | nothing |
| same | changed | push corpus to the surface |
| changed | same | adopt: corpus takes the surface's edit (logged with its source), then pushes it to the other surfaces |
| changed | changed, equal | record as synced |
| changed | changed, different | conflict: keep corpus, list both values for a person to choose |

An edit in any one place therefore spreads to the others without review. Only
genuinely concurrent, different edits ask a question. Calibre edits arrive after the
next mirror pull and refresh (about 10 minutes); Zotero edits after the next mirror
sync.

### 3. Pushes

- To Calibre: the existing metadata and tag jobs, run from the corpus record (the
  tag jobs already work this way).
- To Zotero: corpus-mcp does not write to Zotero today. Until it does, a corpus or
  Calibre edit to a filed work's Zotero fields is listed as pending for Zotero (made
  through the Zotero tools), not pushed. Whether corpus-mcp should write to Zotero is
  an open question.

### 4. Files

Files stay in Calibre's folders, and Calibre stays the way books are added (intake
and upload call it, as now). corpus-mcp already records each indexed file's hash,
which is what lets a re-imported record be recognised and offered as an alias.

### 5. quote-mcp

Nothing is required of quote-mcp. A quote belongs to a work, and a work to its Zotero
item once filed. A checked quote also names the copy it was checked against by Calibre
UUID, and that keeps working after a merge because corpus-mcp resolves the old UUID
to the keeper. The duplicate-merge rebind
([proposal](docs/dev-briefs/duplicate-quote-rebind.md)) is withdrawn.

What remains for a merge is corpus-mcp's own: re-anchor each anchor into the keeper's
text (`relocatedAnchorPlanner`), block on any that need review, and replace
`assertNoBookQuotes` with that check. quote-mcp follows the anchor changes as it does
today. Optional later: quote-mcp reads `former_uuids` from the books feed to refresh
its cached book record under the old UUID.

### Stages

Stages 1 to 4 are built (PR #45, data schema 14).

1. `book_aliases`, and UUID lookups that resolve through it (`resolveUuid`,
   `aliasesOf` in `src/data.ts`; verify and anchors in `src/anchors.ts`).
2. Duplicate merges record an alias and re-anchor into the keeper
   (`planAnchorMoves`, `moveAnchors`), in place of the quote-mcp block.
3. The books feed lists `former_uuids`; the reader asks quote-mcp for aliases too.

Sync, in this order so each stage is useful alone:

4. Baselines. Every job that already pushes to Calibre (metadata, tags) records the
   value it wrote as that field's last synced value (`sync_baselines`). Cheap, and
   it starts the history the later stages compare against. Nothing reads them yet.
5. Drift report. Refresh compares Calibre and the Zotero mirror with the baselines
   and lists what changed where. Read-only: nothing is adopted or pushed yet.
6. Adopt and conflict. A one-sided edit is taken into the record; a two-sided one is
   listed for a person.
7. Pushes to Calibre from the record.
8. Optional: Zotero pushes, or a pending-for-Zotero worklist.

### Open questions

- Which fields corpus-mcp shares with each surface. Covers and series are Calibre's
  alone today; Calibre-Web shelves stay in Calibre-Web.
- Whether corpus-mcp writes to Zotero (stage 8), or Zotero edits stay manual.
- What a conflict looks like in the admin, and whether it blocks pushes for that
  field only (proposed) or the whole book.

## Library health (proposed and stage 1 built 2026-11-16; stage 2 built 2026-12-21)

**Why.** On 2026-11-15 Calibre's `metadata.db` and its folder tree were restored from
a backup after an outage. A duplicate merge then failed on a record whose folder was
not on disk (main:884, apparently from an interrupted rename before the backup), and
`calibredb check_library` found about 43 book folders that no record points to, four
covers Calibre did not record, and corpus-mcp's own `metadata.db.before-*` backups
listed as invalid books. Nothing was watching for any of it.

**What.** A **Library health** page (`/admin/health`), separate from Duplicates: these
are not duplicate records, and the two flows should not share buttons or wording.

- **The check** (`tools/calibre-health.py`, the forced command's `health`): read-only on
  the Calibre-Web host, against the real library, not corpus-mcp's mirror (which copies
  only some formats, so it would misreport records whose files are other formats). It
  lists records whose folder, formats or cover are missing; folders that no record
  points to, classed as leftover, lost or empty by matching their files against every
  record's files (by size, then SHA-256); covers not recorded; stray items; Calibre-Web
  links to ids no record has; and the backups.
- **The report** is kept in `health_reports` (the last 30). The page adds corpus-mcp's
  view: book ids, a broken record's saved references, and the other copies the
  duplicate check pairs it with (884 with 890).
- **When.** Once a day, from a timer in the server, and on demand.
- **Backups** move out of the library to `.corpus-backups/<library>` beside it, pruned
  to the newest 20 plus the last 30 days.

**Stages.**

1. The read-only check and page, and the backup move. Built (PR #46).
2. Actions, each with a preview and apply, a backup, a recheck just before acting, and a
   line on the Changes page; nothing deleted outright. Built: the `repair` job
   (`src/health-repair.ts`, `tools/calibre-health-repair.py`, the forced command's
   `health-repair-apply`), which runs the check again after each apply.
   - a folder no record points to is moved aside to `.corpus-holding/<library>` beside
     the library (leftover and empty folders, and a lost one once its files are dealt
     with);
   - a lost book's files are staged on the Upload page, from the corpus mirror, which
     checks them for duplicates; they are added the usual way;
   - a broken record (its whole folder missing) leaves metadata.db, after its saved
     references are moved to the other copy chosen (as a duplicate merge would) or
     found to be none, and only if Calibre-Web links nothing to it. With no folder,
     Calibre's `remove_books` has nothing to trash; the metadata.db backup is the way
     back. A record missing only some files is not removed here;
   - old backups in the library folder are moved to the backup folder.
   - Not built, by choice: recording a cover Calibre doesn't record. Calibre's own
     *Check library* fixes those (*Fix marked*), and nothing is gained by repeating it.
3. Cross-service checks in holdings-mcp: quote-mcp quotes and corpus-mcp anchors whose
   Calibre UUID no longer resolves (its `docs/cross-service-checks.md` lists these as
   not built).

**Not detectable here.** A Calibre-Web link to an id Calibre has since given to a
different book: `app.db` stores only the id. A restore that rolls ids back makes this
possible; the page says so.

## Scholarly papers (proposed 2026-12-06)

**Why.** Papers belong in Zotero (see *Decisions*: Scope), and corpus-mcp has
no paper handling beyond that. A DOI is read only from EPUB metadata and
Calibre identifiers, and only to find duplicates on upload (`doiKey` in
`src/duplicates.ts`, `recordIdentifier` in `src/upload.ts`). Nothing reads a
DOI in a PDF's text, and nothing looks one up. Three gaps follow from that:

- A paper uploaded to Calibre is taken in as a book.
- `cite_passage` types every item as `book` (`cslItem` in `src/tools.ts`). A
  paper that is in Calibre gets a book citation, with no container title,
  volume, pages, or DOI, and the filing data it returns is a `@book` BibTeX
  entry.
- Nothing searches the text of every paper the way `search_corpus` searches
  every book. zotero-mcp reads one item at a time (`get_item_fulltext`,
  `read_pdf_pages`). In research before authoring (see *Living taxonomy*),
  papers can be read but not searched.

**What.** corpus-mcp stays a books server. It recognizes papers and sends
them to Zotero. The search across papers, and bringing papers in, belong to
a new server, papers-mcp (`~/Workspace/papers-mcp`, its PLAN.md).

1. **Recognize papers at intake.** The Upload page scans a PDF's front pages
   for a DOI or an arXiv id, alongside the printed-ISBN scan it already does
   there. A file with a DOI or arXiv id, no ISBN, and few pages (threshold to
   be set from the library) is marked *looks like a paper*. The marked file
   shows the identifier and a link to papers-mcp's intake for it (until that
   exists, `zotero_add_item`, or CC's `file_zotero_reference`) instead of
   adding it to Calibre. A person can still add it to Calibre. corpus-mcp
   itself still writes nothing to Zotero.
   The indexer runs the same scan on the books already indexed, as it does
   for printed ISBNs and years: a versioned column (`printed_dois`), rescanned
   when its version is bumped. The papers it finds get a filter on the admin
   Books page, and papers-mcp's intake lists them, so the ones already in
   Calibre can be moved to Zotero when someone chooses. Until a paper moves,
   corpus-mcp keeps searching it.
2. **Cite a paper correctly.** When a book has a DOI (Calibre's identifier,
   or a printed one a person has confirmed) and no ISBN, `cite_passage` warns
   that it is probably not a book. Its filing data then offers filing by DOI
   in place of the ISBN or BibTeX. Once the paper is filed in Zotero and its
   citekey pinned, Zotero's record is the citation to use. corpus-mcp does
   not look up journal metadata itself: Zotero's DOI lookup (Crossref) is
   the authority for it.
   To consider: widen `CslItem.type` to `article-journal`, `chapter`,
   `report`, and `thesis` from Calibre data alone. That needs a source for
   the container title, and Calibre doesn't hold one in a standard field, so
   the warning comes first.
3. **Search across papers: papers-mcp.** A full-text search over every
   Zotero PDF, with reading and citing, and intake by identifier, from
   Paperless-ngx scans, and from Calibre. Its stage 0 touches corpus-mcp:
   the PDF extraction, printed page labels, chunking, and the web Reader
   move into a shared package in `packages/`, as `@jmajerus/citekey` did.
   Built 2026-12-06 as `@jmajerus/pdf-text`, and the Reader as
   `@jmajerus/reader` (papers-mcp's stage 3, its papers list and read view). It adds what
   papers need: running heads and folios kept as `margins`, and
   `inferNumbering` reading them over a paper's wider offsets.

**Stages.** 1 and 2 are small, independent, and can ship together.
papers-mcp follows its own plan; it doesn't wait on stage 1's count of
papers, because papers aren't added until they can be searched and cited.

**Open questions.**

- How many papers are in Calibre now? Stage 1's backfill answers this.
- Should holdings' `find_work` hint at a paper held in both Calibre and
  Zotero, once stage 1 can tell?

## Open books (built 2026-12-11; OAPEN 2026-12-12)

**Why.** Research keeps reaching subjects the library is thin on. The Open Textbook Library (OTL) lists
free textbooks for many of them, and OAPEN open-access academic books for more.

**What.** `find_open_books` and `request_open_book`, and `/admin/open-books` for a person
([how it works](docs/admin-ui.md#open-books-adminopen-books)). Decisions:

- **A person adds each book.** A download only stages a file on the Upload page, so corpus-mcp still
  writes to Calibre only through a job a person previews and applies.
- **Refusals are respected.** Many publishers answer an automated request with HTTP 403. The download says what
  it is, doesn't imitate a browser, and hands those books to a person with their links.
- **LAN safety.** Download addresses come from a public catalogue and from web pages, and LAN services trust
  LAN requests. So downloads connect only to public IPv4 addresses, checked at connection time and on every
  redirect (`src/public-fetch.ts`).
- **One catalogue file.** OTL's CSV replaced the 200-page JSON crawl the cover lookup used, which ignored
  the two-minute crawl delay in OTL's robots.txt.

**OAPEN (2026-12-12).** OTL is mostly introductory: a search for "dehumanization" or "moral injury" finds
nothing in it, while OAPEN has 25 books on dehumanization. OAPEN's search API refused this network (HTTP 403),
and its web pages sit behind a bot check (Anubis). Decisions:

- **Its published export, not its search.** The 110 MB CSV export is downloaded every two weeks into a
  SQLite search index beside data.db (`src/oapen.ts`), read a piece at a time and written in small
  transactions, so requests keep being answered (the real export: 36,433 books in 8 s, the event loop held at
  most 31 ms). The download runs in the background; until it is done, searches answer from OTL with a note.
- **The bot check is respected.** Nothing opens OAPEN's pages. A book's files come from OAI-PMH, OAPEN's
  interface for harvesters, and the PDF from `/bitstream/`, which serves files to anyone. The export's own link
  is a fallback: it is usually the PDF's thumbnail, not the PDF.
- **Ids across catalogues.** Books are named `otl:<id>` and `oapen:<handle number>`; the requests table was
  rekeyed (data schema 19). `request_open_book` still takes `otl_id` for one release.

**Next, if wanted.** DOAB (about 80,000 books, a superset of OAPEN) links mostly to publishers' sites, which
brings back OTL's refusals; add it only if OAPEN misses too much. Project Gutenberg suits public-domain primary
sources, as EPUB.

## Search by meaning (proposed 2026-12-14)

`search_corpus` is keyword search: SQLite FTS5 with BM25 ranking, porter stemming (network finds
networks) and English stop words dropped from plain queries (both since 2026-12-14). It finds
the words asked for, not the idea: a search for loneliness misses a passage about isolation that
never uses the word. Agents surveying a subject feel this most.

Current practice is hybrid search: each passage also gets a vector embedding, a query runs
both a keyword search and a nearest-neighbour search, and the two ranked lists are merged
(reciprocal rank fusion). Keyword search stays, because quoting and citing need exact words.

What it would take here:

- **Embeddings** for every passage, by a small open model run on the LXC (CPU) at index time,
  and again for changed books only. The first run over a few million passages is long (hours),
  then incremental.
- **Storage:** a few million vectors at 384 dimensions is several GB as float32; int8 or binary
  quantization cuts that 4–32×. sqlite-vec keeps it in the same database.
- **Query:** embed the query, take the top few hundred by vector and by BM25, merge, then apply
  the same filters, de-duplication and paging as now.
- **Measure first:** a small set of real subject queries with the passages a person would want,
  to check that hybrid beats keyword search on this library before committing to the storage.

Not started; decide after stemming has been in use for a while.

### Stemming errors (proposed 2026-12-14)

Porter stemming goes wrong in two directions, and they need different fixes.

- **Forms that don't meet** (*tie*/*ties*, *mouse*/*mice*, *run*/*ran*, *alumnus*/*alumni*):
  a small override table, applied to the query, maps a word to its other forms and searches
  them ORed (*tie* → `tie OR ties`). FTS5's tokenizers are C, so the override can't sit in the
  stemmer itself; on the query side it needs no reindex and is easy to edit.
- **Words merged that differ** (*university*/*universe*, *organization*/*organ*,
  *policy*/*police*, *news*/*new*): these share a stem in the index, so the query can't pull
  them apart, and quoting doesn't help because quoted words are stemmed too. The fix is a
  second, unstemmed FTS5 index over the same passages, used for quoted words or an `exact`
  option. It costs about the index's size again.

Build either from evidence, not guesses. Every `search_corpus` call writes a `search {…}`
line to the journal (query, the query as searched, dropped stop words, filters, count,
has_more, ms; see docs/operations.md). After a few weeks of stemming, look for searches that
return little or nothing, or whose hits are dominated by the wrong sense of a word.

## Metadata enrichment (proposed 2026-12-20)

**Why.** On 2026-12-20, of the 1,529 indexed books, only 75 had a valid ISBN in
Calibre. Another 1,030 print one that the index has found (`isbn` state `printed`)
but that never reached Calibre. Upload apply gives Calibre only what Calibre reads
from the file itself (`tools/calibre-upload.py`), never an ISBN read from the pages.
So the ISBN lookup that staging gained in PR #72 (Crossref and Open Library, with
editor roles) can't help most of the library. The other gaps:

- year: 173 books have one only from their printed pages, and 55 have none;
- authors: 22 have none, 22 have several people merged into one Calibre author
  record, and 19 have authors only from their title pages;
- citekeys: 112 are blocked by those gaps;
- categories: 1,501 books have none.

Fixing these by hand is the work staging already does for new files, one book at a
time.

**What.** A pass that canonicalizes the library's metadata the way staging does for
new files. It runs again whenever its parts improve, and never makes the same check
twice.

### 1. Collectors, shared with staging

A collector gathers evidence about a book and has its own version number:

| Collector | Reads | Gives |
|---|---|---|
| `printed_isbn` | the index's printed ISBNs (`ownPrintedIsbns`) | the edition's ISBN, confirmed by the catalogue lookup's title where the pages print several (print and ebook) |
| `catalogue` | the ISBN, through `src/isbn-lookup.ts` and its cache | authors, editors, year, publisher, title |
| `split_authors` | a merged Calibre author ("James Gough\| Daniel Bryant") | separate authors |
| later | catalogue subjects (LCSH, LCC), series, language, DOI | category suggestions for the taxonomy, and the rest |

Staging (`src/upload.ts`) and the library pass run the same collectors. A new
collector, or a better version of one, then helps new files and the library alike.

### 2. Version stamps per collector

Each finding is stored in data.db by Calibre UUID: `metadata_findings (calibre_uuid,
collector, version, input, result, ran_at)`. `input` is a fingerprint of what the
collector read, such as the ISBN looked up or the title it was read against. A
collector runs again for a book only when its version is newer or its input has
changed. The index's printed-ISBN, year and title-page scans work this way already.

The stamp is per collector, not one version for the whole pass. With one stamp, a
change to any collector would query every book again. That costs about 25 minutes a
pass at Crossref's rate for clients without a key (one request a second), and the
lookup cache's 30-day miss retry would be wasted.

Findings are evidence, not decisions. They survive a reindex, and a finding that
nothing becomes of costs nothing.

### 3. Proposals

After a pass, each finding is compared with the book's current values, field by
field. For a book filed in Zotero (a confirmed `zotero_links` row), the comparison
is with Zotero's values, which are the edition's truth (*Calibre downstream*). Each
difference becomes a proposal of one of two kinds:

- **Fill.** The field is empty in Calibre: the ISBN identifier, year, authors,
  publisher. Fills are accepted **in bulk**, by kind ("fill 173 years", "add 980
  ISBNs"). The preview lists every book with its new value and where the value came
  from, and any book can be unticked before applying.
- **Conflict.** Calibre already has a different value. Conflicts are reviewed one
  book at a time, with both values and their sources. Nothing is overwritten
  without that review (*edit anywhere*).

Editor roles change only data.db (`creator_roles`), not Calibre, so they are bulk
fills too: Crossref names editors who are among the book's Calibre authors.

A rejected proposal is remembered by book, field and value, so the next pass
doesn't propose it again. A newer collector version that finds a different value
proposes again.

### 4. Apply

Fills go through the `fill` job, beside the one-book correction (`metadata`, which
keeps `tools/calibre-metadata.py`). Like the covers job, it previews here from the
findings, then applies on the Calibre-Web host (`metadata-fill-apply`,
`tools/calibre-metadata-fill.py`), skipping any book whose ISBN, year, authors or
publisher changed since the preview, and setting only fields that are empty. Each
value it writes is recorded as that field's last synced value (`sync_baselines`).
Upload apply gives a new book the reviewed ISBN when Calibre reads none from the
file (`uploadIsbn`), so new books stop arriving without one.

### 5. When it runs

On demand from the admin (**Gather now** on `/admin/enrichment`, the `enrich` job),
for books whose findings are stale (a new collector version, new input, a new
book, or a failed or empty lookup due again). Network collectors are throttled,
stop after 20 minutes a pass, and are switched off by `CORPUS_ISBN_LOOKUP=off`.
Still to come: running it after each refresh. The pass only writes findings;
applying stays a person's job.

### Relation to other plans

- *Calibre downstream*: the pass produces part of the stage 5 drift report
  (Calibre against Zotero, field by field) and uses the same baselines. It is a
  source of proposals for the record, not another surface to sync.
- *Living taxonomy*: catalogue subjects become category suggestions, which go into
  `tag_proposals` for review like an agent's.
- Intake stays a ledger of files on the NAS; it shares the collectors through
  staging, not this pass. *Preprocessing at intake* would run them earlier.

### Stages

1. Built: `metadata_findings` and the collector registry (`src/collectors.ts`).
   The `printed_isbn` and `catalogue` collectors run over the library, with version
   stamps (`src/enrichment.ts`). Staging's ISBN lookup calls the same catalogue
   collector, and its version is part of a staged file's lookup key. The findings
   report is `/admin/enrichment`.
2. Built: fills computed from the findings, the bulk `fill` job for ISBN, year,
   authors and publisher, and editor roles recorded from the same page. Year
   fills also take the Zotero item's year and the year printed on the copyright
   page. Upload apply writes the ISBN.
3. Conflicts reviewed one book at a time, and rejections remembered.
4. `split_authors`, and catalogue subjects as category suggestions.

## Preprocessing at intake (proposed 2026-12-23)

**Why.** Staging a file does most of its work while a person waits, and on the
server's main thread. On 2026-12-23, `POST /api/intake/stage` took 5 to 14 seconds in
the logged slow cases and held the event loop for nearly all of it, so every other
request waited too. Only 2 to 5 seconds of that was CPU. The rest was waiting,
probably on the synchronous read from the NAS and the write into staging.

The scan (`src/intake.ts`) already hashes each file once and skips unchanged ones.
But it reads only a PDF's first kilobyte, and what it reads from an EPUB or Kindle
file is read again at staging.

**What.** Read each candidate once, in the background when asked, and let staging
attach the results. It runs in a worker thread in corpus-mcp's own container, not on
a separate server: that would need its own NAS mount and deployment, and a second
copy of the reading and matching rules.

1. **Staging off the main thread.** Built 2026-12-23 for intake batches and browser
   uploads: `src/upload-worker.ts` reads, hashes and copies each file into
   `uploads-incoming/`, and the server renames it into staging and records it. Still
   on the main thread: staging an open book or a Library health folder. The scan's
   folder walk waits for the NAS without holding the thread, and it reads EPUB and
   Kindle files in the same worker, once each instead of twice.
2. **Check files.** Built 2026-12-23 (`src/intake-check.ts`). A button on the Intake page, separate from the scan,
   which only lists what is there. It runs on the ticked rows, or on every ready file not checked yet, with a
   progress bar and a way to stop it. It reads each file, then asks the catalogues through the same collector and
   cache as staging. It is optional: a small import can be staged straight away and gets its checks on the Upload
   page. It is not a numbered job, since those run one at a time and a long check would hold up a refresh; it
   waits while a scan, a batch or an apply runs.
3. **Findings.** Built. `intake_checks` in `data.db`, keyed by SHA-256 and file name, so a moved file keeps them (a renamed one is
   checked again, since its title may come from its name). They hold what the reader returned, not page text, so they
   are small. They are stamped with `UPLOAD_METADATA_SCAN` and the catalogue collector's version. Staging a checked
   file reuses them and only copies the file.
4. **Row status.** Built. Not checked, checking, checked, or needs attention and why, with filters for these.
   A file with no ISBN takes the one from its other format, so a Kindle EPUB isn't flagged when its PDF has it.
5. **Not built: page samples.** The text of the pages that `extractUploadMetadata` reads, kept so that a better
   reading rule is applied without reading the NAS again (about 37 GB in 2,700 files). They would need their own
   database. Worth it only if the rules keep changing after much of the folder has been checked.
6. **Not built: covers at check.** Staging looks for them in the background, and none is a reason not to stage.

**What is not saved.** Matches against the library and against other staged files.
Both change with every batch, so they are worked out at staging and preview, as now.

**Rules.** Staging still checks the file's hash against the scan's. A file with no
findings yet, or stale ones, is read at staging as today, so preprocessing is never
required. A person's edits live in the staged draft and are never overwritten by
findings. Only `candidate` files are read, and the check pauses for a scan or an
apply. Findings of files that leave the intake folder are deleted after 30 days.

**Each job is a file in and a result out.** The code that reads a file takes the
file and its options, and returns plain JSON. It never opens `corpus.db` or `data.db`
and reads no server state: the server picks the jobs, checks each result against the
file's hash and the scan version, and does all the writing. So the same job can run
in a worker thread now, or later on a worker container elsewhere in the cluster that
asks for jobs over HTTP. Preprocessing doesn't need that, since the NAS link and the
catalogues' rate limits hold it back more than CPU does. OCR, embeddings (*Search by
meaning*) and re-extracting the whole library might.

**Decided 2026-12-23.** The pass starts on demand, with **Check files**, not after every scan.

## Known issues

- **CT 115 ownership.** CT 115 runs as a privileged container, but its root
  filesystem has unprivileged-style ownership (uid 100000), so `sudo` fails
  there. Until it is repaired, the corpus LXC's sync key sits in the
  `authoring` user's `authorized_keys` on CT 115, restricted to
  `restrict,command="/usr/bin/rrsync -ro /mnt/Calibre/main"`. That key
  cannot open a shell, write, or reach outside `main`; all three were tested.
  The key is now forced to `~authoring/.local/bin/corpus-source` (see
  *Shelves* and docs/operations.md, *The pull*), which serves only the library
  Calibre-Web's settings name. The LXC's env has
  `CORPUS_SOURCE=authoring@calibre-web.localdomain`. Once CT 115 is fixed,
  run `--source-setup`, set `CORPUS_SOURCE=corpus-sync@calibre-web.localdomain`
  in `/etc/corpus-mcp/env`, then delete the key line from
  `~authoring/.ssh/authorized_keys` on CT 115.
- **Native build.** `better-sqlite3` 13 has no prebuilt binaries, so the LXC
  needs `build-essential` and `python3`. `provision.sh` installs them.

## Sections within a page (fixed 2026-11-14)

An anchor's `section` used to be its start page's single `section_path`, the
deepest heading starting at or before the page. When a heading starts partway
through a reading location, a passage before it on that location got the later
heading (Reconciliation, main:572, location 47: a subsection given as the
chapter). `sectionAt` (src/anchors.ts) now finds each heading that starts on the
anchor's page in the page's text, by its title at the start of a paragraph
(after at most its numbering, and also without the outline's "Chapter 3: "
prefix), and takes the last one at or before the anchor's `start_offset`. A
heading it can't find counts as starting at the top of the page, as before. No
re-extraction or schema change. Verify, storing, and re-anchoring all use it,
and each scan's re-anchoring corrects the section of anchors stored earlier,
logging a `reanchored` change for quote-mcp. Search hits and `cite_passage`'s
`position.section` still name the page's section: they have no offset.

## Departures from the draft

| Draft | Plan | Why |
|---|---|---|
| Tools keyed by `zotero_key` | Keyed by `<library>:<calibre id>` | Calibre books are not Zotero items. The draft invented `CAL_<md5(title+author)>` keys, which change when a title is edited and look like Zotero keys. |
| Duplicate outline, page reading, page images, and semantic search for Zotero items | Calibre only | zotero-mcp already provides these for Zotero attachments. |
| Fork Audiobookshelf | A small purpose-built scanner | About 600 books. A stat-based rescan is simpler than adopting and stripping a media server. |
| Syncthing from the workstation, or `calibredb` over the network | rsync pull from calibre-web.localdomain | The Calibre server is the source. rsync with `rrsync -ro` gives a read-only, resumable mirror with no daemon on either side. |
| Avoid `metadata.db`; use `metadata.opf` | Read `metadata.db` from an in-memory copy | The OPF backups are stale here. A read-only copy cannot lock or damage Calibre's database. |
| Two-way sync through `calibredb` | Read-only | Nothing in the authoring workflow needs to write to Calibre. |
| Postgres + pgvector | SQLite FTS5 in the LXC | The index is derived data. A file needs no server or migrations. Semantic search can be added later with sqlite-vec. |
| `pdf-parse`, PDF only | MuPDF: PDF, EPUB, MOBI | Most of the library is EPUB or MOBI. `pdf-parse` is unmaintained and reads PDF only. |
| Page numbers for every format | Printed page labels for PDF, chapters for reflowable books | Reflowable page numbers are not citable. |
| Embedding column (1536-d) left null | No embeddings in phase 1 | The draft never computed them. FTS works without them. |

The draft's code also had defects that the rewrite does not carry forward:
`CREATE EXTENSION pgvector` (the extension is named `vector`), a connection
opened for every tool call, an outline table that nothing populated, and the
first `.epub` or `.pdf` in a folder taken in directory order.
