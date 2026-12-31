# Using the admin pages

The admin pages are corpus-mcp's web interface, served by the corpus server
at `/admin`. They show the current state of the corpus, and anything an MCP agent
can change, a person can change here too. Every page shares one navigation bar:
Dashboard, Books, Upload, Intake, Open books, Duplicates, Quotes, Categories, Taxonomy,
Citekeys, Zotero, Proposals, Shelves, Jobs, Changes, and About.

## Where to find them

The admin pages, and everything they change, live on the corpus server on
your LAN. There are two ways to reach them, both to the same server and data:

| Address | From | Editing |
|---|---|---|
| `http://corpus-mcp.localdomain:8000/admin` | Home, on the LAN | Yes, recorded as `CORPUS_LAN_ACTOR` |
| `https://corpus-mcp.majerus.us/admin` | Anywhere, through a Cloudflare tunnel and an Access sign-in | Yes, recorded as your Access email |

`/` on either address opens the dashboard. The public catalogue is something
else: a published copy, at its own address and read-only (see
[The public catalogue](public-site.md)).

## Signing in

The top right of every page says who your changes are recorded as:

- **On the LAN, as you@example.com**: you're on the LAN directly. The name is
  the server's `CORPUS_LAN_ACTOR`, and every button works.
- **Signed in as you@example.com**: you came through Cloudflare Access, and
  every button works.
- **Read-only**: you came through Cloudflare without an Access sign-in, or LAN
  editing is turned off (`CORPUS_LAN_EDITS=off`). Hover over it for the reason.
  You can browse everything, but editing buttons are disabled.

Every change is recorded with that name, on the [Changes](#changes) page and
wherever the change shows up.

## Dashboard (`/admin`)

The dashboard is the place to start. Along the top, up to three rows show
other services. They refresh every 30 seconds.

- **Uses:** the services corpus-mcp is set up to use, read from the same
  settings it uses them by: Calibre-Web (`CORPUS_CALIBRE_WEB_URL`), the Zotero
  API (`CORPUS_ZOTERO_API`), terminology-mcp (`CORPUS_TERMINOLOGY_URL`),
  quote-mcp (`CORPUS_QUOTE_MCP_URL`) and holdings-mcp (`CORPUS_HOLDINGS_URL`). Each is green when it answers, with its
  response time; hover for the address and the setting. A service that's turned
  off isn't shown. The row ends with the running corpus-mcp version.
- **Subscribers:** the other services subscribed to the terminology log (Concept
  Clusters, quote-mcp, iasp-mcp…), as terminology-mcp lists them. Green means
  it reported progress in the last 15 minutes. Amber means it's been quiet longer,
  or a change is blocking it. A subscriber with changes left to apply shows how
  many ("· 3 behind"); one that's up to date shows nothing extra. A new
  subscriber appears here on its own.
- **Also:** anything else named in `CORPUS_NEIGHBORS` (`name=url;name=url`),
  probed like the services in the first row. It's empty by default, and the row
  is hidden then.

**Waiting for corpus-mcp.** When holdings-mcp's checks have items that need a
person here, a panel lists them below the service rows: what's wrong, the book
(linked), and what to do on its page, such as confirming a Zotero item under
Citekey › Zotero or pinning its citekey. A book's own page shows its items at
the top. Items are dismissed on holdings-mcp's worklist, which the panel links
to. The panel is hidden when nothing waits; if holdings-mcp can't be read, one
line says so. The list is read at most once a minute.

**Corpus cards.** Each number links to the books or page behind it:

| Card | What to look for |
|---|---|
| Books indexed | Counts by format, plus books that failed, have no text layer, or have no outline |
| Categories | Uncategorized books, proposals pending, approved sets not yet in Calibre, suspect tags |
| Citekeys | Pinned keys, books ready to file, books blocked from a key |
| Quotes | A link to quote-mcp's admin pages, where quotes are kept |
| Zotero | Books found in Zotero, possible matches, citekey mismatches, possible duplicates |
| ISBNs | Books whose only ISBN is printed inside them |
| Years | Books whose only publication year is printed on their copyright page |
| Authors | Books with no author in Calibre whose pages print one, books with none found, books with several people in one author record, and titles that are file names |
| Last refresh / Last pull | When the index was rebuilt and Calibre last copied; amber when stale |
| Data / Disk free | Database sizes, backups (amber when the newest is over 36 hours old), free space |

Amber and red numbers are the ones that need attention.

**Actions.** One card per job:

| Job | Runs as |
|---|---|
| Refresh now (pull from Calibre-Web, then index) | Run at once; normally every 10 minutes on a timer |
| Back up data.db | Run at once |
| Apply approved tags to Calibre | Preview, then apply |
| Remove non-subject tags from Calibre | Preview, then apply; type extra tags to remove in the box |
| Convert books that have no EPUB or PDF | Preview, then apply |
| Find covers for books with plain title-page covers | Preview, then apply |
| Sync from Zotero now | Run at once; normally every 30 minutes |
| Scan the master ebook directory | Opens Intake. The scan runs only when you start it there |

The convert job covers books with neither an EPUB nor a PDF. It reads each file
rather than trusting its extension. MOBI, AZW, AZW3, PRC and reflowable KFX
books get an EPUB. A print-replica KFX (a fixed-layout textbook wrapping the
publisher's PDF) gets that PDF through KFX Input's command line, and an EPUB if
no PDF comes out. DRM-encrypted files (a KFX `DRMION` container, even one named
`.azw`, or an encrypted MOBI) are listed as not converted: download them again
and add them through DeDRM. Each conversion stops after `CONVERT_TIMEOUT`
seconds (default 600). Apply converts only the books the preview listed, and
skips any whose record, formats or file bytes changed since. Its card links to **Books with no readable file**, the
Books page filtered to `problem=no_file`.

The covers job is for books whose cover is a plain page of text on white, or missing. Calibre makes a
PDF's cover from its first page, and most Pressbooks and LaTeX textbooks start with a plain title page and
keep their cover art on the publisher's site. The preview looks every cover in the library over and, for
each plain one, looks the book up in the Open Textbook Library's public catalogue (one file, downloaded weekly
beside data.db). A book matches only by ISBN, or by its title (ignoring edition statements such as "2e") with an
author's surname in common; anything weaker matches nothing, so a book never gets another book's cover. The
preview shows each current cover beside the one found. Apply (`covers-apply`, `tools/calibre-covers.py`)
backs up `metadata.db`, saves each replaced cover.jpg beside that backup, and skips any book whose cover
changed since the preview. Set `CORPUS_COVER_LOOKUP=off` to turn lookups off.

Starting a job opens its page. Below the actions are the recent jobs and the
refresh history.

## Changing Calibre: preview, then apply

Jobs that change Calibre never run directly:

1. Press **Preview**. The job page lists every book that *would* change, with
   tags to add (+) and remove (−).
2. Read the list. If it's right, press **Apply this preview** and confirm.
3. The apply runs exactly that list, nothing newer. It backs up Calibre's
   `metadata.db` first and refreshes the index afterwards. Backups go to a
   `.corpus-backups/<library>` folder beside the library, not inside it, and
   each apply prunes that folder: the newest 10 backups stay, and older ones
   while under 30 days old and within 1 GB in all. An apply stops before
   changing the library if its disk still has under 512 MB free after that.

A preview with nothing to do says *Nothing to apply*. An applied job links to
its entries in the change log.

## Books (`/admin/books`)

Every book in the index. Search by title, author, id, ISBN, or citekey, and
narrow by library, shelf, or category/tag. Sort by title, newest, or Calibre id.
The filter buttons below the search (Categories, Citekey, ISBN, Problems,
Format, Status) show counts; press one to filter, press it again to clear.

Each row shows badges for the book's state. Every badge has a sign as well as a
colour:

- **Categories:** ○ Uncategorized · ? Proposal pending · ↻ Approved, not in Calibre · ✓ Categorized
- **Citekey:** ✓ Set in Calibre · ✓ Pinned · → Ready to file · ! Blocked
- **ISBN:** ✓ ISBN · ! Invalid ISBN · ? Printed ISBN only · ○ No ISBN
- **Problems:** ! Extraction failed · ! No readable file · ! No text layer · ○ No outline

The URL keeps your filters, so a filtered list can be bookmarked or shared.
The dashboard's links are such URLs.

## A book's page (`/admin/books/<id>`)

Everything about one book, with **Read** and **Open in Calibre-Web** links at
the top.

**Categories.** Shows the book's categories in Calibre, any pending agent
proposal and its rationale, and an editor:

1. Under **Set categories**, remove a category with × or type one (title or slug;
   suggestions appear) and press **Add**. Only vocabulary terms are accepted.
2. Press **Save**. This records the set as the book's approved, *complete* set.
   Calibre doesn't change yet.
3. The card now lists what Calibre lacks (+) and has extra (−). Press **Preview
   and apply this book** to run the tags job for this book alone.

**Citekey.** Shows the key's state, any key set in Calibre, the pinned key, the
proposed key, and what blocks one (no author, no year, an author record naming
several people). A complete generated key can already be used for citations and
filing; pinning is not a required metadata-correction step. Under **Pin an
established key (optional)**, enter the key the book got in your reference manager
or one already used in citations and press **Pin** (or **Replace**). Pinning freezes
that key against later metadata changes even if it exactly matches today's rule.
**Unpin** removes the pin.

The **Zotero** row shows the matched Zotero item, and how it matched. When a
Zotero item only *looks* like this book, press **This book** to link it (which pins
its citekey if the book has none) or **Not this book** to dismiss it.

**Authors and editors.** Calibre lists an edited volume's editors among its
authors. Tick the names that edited the book: the heading marks them "(ed.)", and
`cite_passage` gives them as CSL and BibTeX `editor`. This changes only data.db,
not Calibre, and is logged as **Editors marked**.

The other cards show shelves and non-vocabulary tags (⚠ marks tags the cleanup
job would remove), ISBNs (including ones printed in the book), the publication year and the title
page (the years, authors, and title the book prints, where each was found), the file, and the
outline. At the bottom are a link to the book's quotes in quote-mcp (found by
its Zotero item, or by its title when it has none) and its recent changes.

## Reading and saving quotes (`/admin/books/<id>/read`)

The reader shows the book four pages at a time. Use **Previous**/**Next**, type a
page number, or pick a chapter. Each page's heading gives its printed page label
and section. For EPUB and MOBI books the numbers are *locations*, reading
positions rather than page numbers.

The book's quotes, kept in quote-mcp, are highlighted; hover over one for its
comment and tags. Click a highlight, then **Open**, to open that quote in quote-mcp's
admin pages, where it can be edited or deleted (without sign-in, a click opens it directly). A quote anchored on an earlier file of
the book isn't highlighted until its place is found in the new one.

To save a quote:

1. Select a passage (up to 2,000 characters; it may cross pages).
2. In the bar that appears, add an optional note and tags. Typing a tag
   suggests the ones on this book's quotes, so a theme keeps one spelling.
3. Press **Save as quote**.

The quote is saved in quote-mcp, recorded under your name, after it's checked
against the book here. Small differences in quote marks, dashes, spacing, or
case are fine, and the book's exact wording is stored. If the passage isn't
found, nothing is saved, and the bar tells you which pages were closest.
Pressing **Save** again for the same selection doesn't save it twice.

To lengthen a saved quote, or trim it, click its highlight and choose **Adjust**.
Drag the handle at either end, or use the arrow keys, then press **Save**. The new
words are checked against the book, and the quote keeps its number, tags, and
comment; quote-mcp's history keeps the words it had. A quote with marks added by
hand (brackets, emphasis, an ellipsis) can't be adjusted, and the bar says so.

## Quotes

Quotes are kept in quote-mcp. The **Quotes** item in the menu opens its admin
pages: `quote-mcp.localdomain:8000/admin/quotes` on the LAN, or
`quote-mcp.majerus.us` when this page came through the tunnel. Search, edit,
and delete quotes there.

## Proposals (`/admin/proposals`)

Category sets proposed by agents through `propose_tags`, in three tabs: Pending,
Approved, Rejected. Each card shows the book, its shelves and current tags, the
agent's rationale, the proposed set, and what approving would change in Calibre.

- Edit the set with × and **Add**, then **Approve**. The approved set becomes
  the book's complete set of categories.
- **Reject** dismisses the proposal.
- **Reopen**, on an approved or rejected proposal, sends it back to Pending.

Approving doesn't write to Calibre. Afterwards, run **Apply approved tags to
Calibre** from the dashboard (all books), or apply from a book's page (one book).

## Categories (`/admin/categories`)

The vocabulary as a tree, with how many books sit under each term (and how
many directly at it). Click a count to list those books. Below it:

- **Against the vocabulary:** the vocabulary's version, then retired terms
  still in Calibre (automatic when the term has one replacement; otherwise
  review on each book's page), unknown terms, and books tagged only at a broad
  term.
- **Other tags:** tags outside the vocabulary. Edit those in Calibre-Web; the
  cleanup job removes the ones flagged ⚠.

Nothing on this page is edited here: the vocabulary comes from terminology-mcp
(see the Taxonomy page).

## Taxonomy (`/admin/taxonomy`)

Where the vocabulary comes from. The cards show the vocabulary (terms, retired
tags, version, any problem) and how far corpus-mcp follows terminology-mcp's
`cc-subjects` (its change number, when it last synced and reported, any
problem). A link opens terminology-mcp's editor, where terms are added, renamed,
moved, and retired.

**Provisional terms** are those proposed in terminology-mcp and not yet
confirmed there, with how many books carry each. They can be used for tagging
now. Nothing is edited on this page.

## Citekeys (`/admin/citekeys`)

Counts of books pinned, set in Calibre, ready to file, and blocked, each
linking to those books. Below is every pinned key, with who pinned it and,
when it differs, the key this server would have proposed. Pin, replace, or unpin
on a book's page.

## Zotero (`/admin/zotero`)

How Calibre's books stand against a read-only mirror of the Zotero library. The
summary shows when it last synced. **Sync now** runs a sync job.

- **Possible matches:** same title, first author, and year, or the only item
  with an ISBN printed in the book (marked, since it may be another edition's),
  but nothing ties them. **This book** links it and pins its citekey; **Not this
  book** dismisses it. `/admin/zotero?book=<book id>` highlights that book's row
  and scrolls to it, or says it has nothing to confirm.
- **Citekey mismatches:** the book's key differs from Zotero's. Fix whichever
  is wrong; corpus-mcp never changes a pin on its own.
- **Possible duplicates in Zotero:** perhaps a second copy filed by mistake.
  Merge them in Zotero, keeping the item whose key you cite, or press **Not a
  duplicate** (another edition, say).
- **Matched, without a citekey.**

If Zotero isn't configured, the page explains what to set.

## Metadata (`/admin/enrichment`)

Evidence about each book in the writable library, and the empty fields it can
fill. Two checks gather the evidence: the ISBNs a book's pages print for itself,
and what Crossref and Open Library say about the book's ISBN (Calibre's, else a
printed one). Each finding is stamped with its check's version and what it read,
so **Gather now** looks only at books whose evidence is missing, out of date, or
due again (a failed lookup after ten minutes, an unknown ISBN after thirty
days). Lookups run at about one a second; a pass stops after 20 minutes, and the
next carries on. `CORPUS_ISBN_LOOKUP=off` leaves only the printed ISBNs.

A catalogue's answer counts for a book only for the ISBN Calibre has, or for a
printed ISBN whose catalogue title is the book's title. Below the evidence, the
fills it allows, one kind at a time:

- **ISBN:** a book with none in Calibre: the printed ISBN the catalogue confirmed
  by title, else the only one printed (unless a catalogue says it is another
  book's).
- **Publication year:** a book with none: the Zotero item it is filed as, else
  the year printed on its copyright page, else the catalogue's. A different year
  from another source is shown beside it.
- **Authors:** a book whose author is Unknown: the catalogue's, with its editors
  recorded as editors.
- **Publisher:** a book with none.
- **Editors:** names already among the book's authors that the catalogue lists
  as its editors. **Record editors** saves them in corpus-mcp at once; Calibre is
  unchanged.

Every book is ticked; untick any you don't want, then **Preview filling**. The
preview is a fill job listing each book and its new values; **Apply this preview**
sends it to the Calibre-Web host (`metadata-fill-apply`, `tools/calibre-metadata-fill.py`),
which backs up `metadata.db` (and the folders of books whose authors change),
skips any book whose ISBN, year, authors or publisher changed since the preview,
and only ever fills an empty field. Each value written is recorded as the field's
last synced value, and the change log shows it as *Empty fields filled*. A field
that already has a different value is never changed here.

## Search (`/admin/search`)

How many passages of one book `search_corpus` ranks at full strength before the
book's further matches go after every other book's. Nothing is dropped: those
matches are on later pages, or on the first when few books match. The default
starts at 3; 0 means no cap. A saved change applies to the next search, with no
restart, and an agent can still choose its own `per_book` for a query.

**Try a query** runs one with any cap and shows, for each book on the first page,
its passages with that cap, without a cap, and all its matches. **Save as
default** keeps the cap tried. Trial searches aren't written to the search log.

## Shelves (`/admin/shelves`)

Calibre-Web's public shelves, with book counts, refreshed with every pull.
Click one to list its books. Edit shelves in Calibre-Web.

## Jobs (`/admin/jobs`)

Every job, newest first: its kind, mode (preview or apply), status, who ran it,
and when. A job's page shows the books it changed (or would change), its live
output, and for a successful preview, **Apply this preview**.

## Changes (`/admin/changes`)

The history behind the other pages: every change, when, from where, and by
whom. Filter by time range, source (admin jobs, admin pages, command line,
seen in Calibre, review, agents), book, tag, job number, or person. Press a
change type to show only that type. The chart shows changes per day.

## About (`/admin/about`)

What the server runs and how it stands: the same as the two VS Code status-bar
items, for when VS Code isn't at hand. It refreshes every minute.

- **Running:** the branch or pull request the server was deployed from, its
  commit, when it was deployed, and how many commits it's behind origin. It also
  notes a merged or closed pull request, or a deploy from a local checkout, and
  says what to do about it.
- **Server:** the version, Node, when it started, the books indexed, and the
  last scan.
- **Editing:** whether edits work on the LAN and who they're recorded as, and
  whether Cloudflare Access is set up.
- **Public catalogue:** the public site and whether it answers as published,
  the LAN preview, and the upload queue (waiting rows, the last upload, and any
  error).

How far behind origin, and whether the public site answers, come from GitHub's
API and from the site itself, checked every few minutes. While the Internet is
down they show as unknown or unreachable, and the rest of the page is current.


### Correcting missing authors and filename titles

Use **Books → Correct authors, title, or year** to list books needing review. The book's Title page card has an editable title, one author per line, and publication year, prefilled
from its title page when available. It shows the cover beside the correction;
PDFs can render the first page when no Calibre cover image has been mirrored yet.
The correction form displays a generated citekey preview and updates it as the
title, authors or year changes. Existing author sort values are reused; a new name
uses estimated sorting and is explicitly marked provisional until Calibre confirms
it. Missing fields are shown beside the preview, and an existing assigned key is
shown separately so it is not mistaken for the draft key. Previewing does not save
metadata, create a job, or pin a key.
Compare the values with the book and key preview, then choose **Apply to Calibre**.
The completed job displays the confirmed generated key after the refresh verifies
the saved UUID, title, authors and year. Existing assigned keys are reported separately.
The single action checks the same reviewed plan on the source host, backs up
`metadata.db` and the book’s files, changes title/authors/year and regenerates sort fields for changed titles or authors through Calibre’s metadata API, records the change,
and refreshes the index. The refresh regenerates the proposed citekey from the
corrected metadata; it is available for citation output and filing without a separate pin action. Generated
keys continue to follow later metadata changes. Existing Calibre-assigned or pinned
keys retain their precedence and remain stable.
An unchanged-file move caused by Calibre renaming the
book's folder preserves extracted text and saved anchors. Resolved citekey blockers
then clear normally; other missing fields can still block a citekey.

If metadata changed since the form loaded, reload and review it again. Extracted
names remain suggestions until Apply; they do not silently become citation authors.
The source host's named `metadata-preview` and `metadata-apply` commands are
installed by every deploy, from the same commit as the app. These commands use
`tools/calibre-metadata.py`; the existing tag and conversion commands are unchanged.

The source writer uses `calibre-debug` from the same Calibre installation as the existing source tools. The metadata API accepts ordered author lists directly, preserving author order and comma-containing names, and recomputes title/author sort values. See the [Calibre database API](https://manual.calibre-ebook.com/db_api.html).

Publication year defaults to Calibre's current year, falling back to the extracted
publication/copyright year when Calibre has none. It can be edited or left unknown.
The review filter includes books missing only a Calibre year. Saving a new year
writes a year-only publication date (January 1 at noon UTC); an unchanged year
preserves the full existing date. The refresh recomputes the proposed citekey,
while pinned or Calibre-assigned citekeys retain their usual precedence.


If an Apply fails after some fields were written, the job records the actual partial
change and attempts a refresh before reporting failure. Keep both the database
backup and its matching `.files` directory. Restoring only the database cannot undo
Calibre's folder renames. The operator-only `calibre-metadata-recover.py`, installed
alongside the writer, previews and restores that book through Calibre's API.
See [operator validation and recovery](dev-briefs/metadata-operator-validation.md)
for the tested procedure and its limits. File snapshots are excluded from corpus
mirrors; they are retained on the source host until an operator removes them.

### Uploading books (`/admin/upload`)

**Upload** (`/admin/upload`, also linked from `/admin/books` and the dashboard) replaces
Calibre-Web's upload button so duplicate books are intercepted before being added to
Calibre:

1. Choose or drop one or more `.epub`, `.pdf`, `.mobi`, `.azw`, `.azw3`, `.prc`, `.kfx`,
   or `.kfx-zip` files.
2. Each staged file is checked against the library by SHA-256 file hash (across all
   existing format files), ISBN/ASIN identifiers, and normalized title and authors, and
   candidate matches are compared by EPUB/PDF content profile:
   - **Exact file match:** blocked immediately, linking to the existing Calibre record.
   - **Matches an existing book that lacks the uploaded format:** defaults to **Add
     format to existing book** (`add_format` with `replace=False`), attaching the new
     format (and its converted EPUB/PDF for MOBI/AZW/KFX) to the existing record instead
     of creating a duplicate.
   - **Matches an existing book that already has the format:** defaults to **Skip** and
     displays the side-by-side **Compare contents** table; you can explicitly select
     **Add as separate book (another edition)** if it is a distinct edition to keep.
   - **No match:** defaults to **Add as new book**, with editable title, authors,
     editors, publication year, tags, and a live generated citekey preview.
     Editors are added to Calibre as authors (Calibre has no other place for
     them), and their role is kept in data.db, so citations name them as editors.
     An EPUB that marks its editors (`opf:role="edt"`, or an EPUB 3 `refines`
     role) fills the Editors field itself.
   - **ISBN lookup:** a file with an ISBN is looked up in Crossref and Open Library
     in the background. Only empty fields are filled: authors and editors, the
     year, and a title that was only guessed from the file name. When the file
     names its own authors and Crossref says some of them edited the book, they
     are moved to Editors. The card says what was filled and from where, so it can
     be checked. Answers are kept in data.db; one source failing is retried after
     ten minutes, and an ISBN neither knows after thirty days. Preview waits for a
     lookup in progress. Set `CORPUS_ISBN_LOOKUP=off` to turn lookups off. The new
     book gets an ISBN in Calibre when Calibre reads none from the file: the one the
     catalogues answered for, else the file's own, else the only one printed in it,
     never a guess among several.
   - **Cover:** a new book whose first page is a plain title page is looked up in the
     Open Textbook Library in the background, the same way as the covers job. An image
     saved next to the file in the intake folder whose name includes the title (such as
     `OER-Textbook-Cover-General-Microbiology-350x453.png`) is used first. The card shows
     the cover found with **Use this cover**; untick it to keep Calibre's own.
3. Choose **Preview selected** to verify the batch against the live Calibre database on
   the source host (`upload-preview`), then **Apply this preview** (`upload-apply` via
   `tools/calibre-upload.py`) to back up `metadata.db`, run DeDRM and EPUB/PDF
   conversion for MOBI/AZW/KFX files, write the new books or formats, remove the applied
   staged files, and refresh the Corpus index. Files are already checked, up to the
   250 MB preview limit. Anything past that stays unchecked for the next preview, and
   the bar shows the selected size.

### Open books (`/admin/open-books`)

**Open books** searches two catalogues of free books for a subject this library is thin on:

- the [Open Textbook Library](https://open.umn.edu/opentextbooks) (OTL): about 1,900 openly licensed college
  textbooks, most of them introductory;
- [OAPEN](https://library.oapen.org): about 36,000 open-access academic books, most from university presses,
  in English (about 27,000), German, Italian and other languages. These are monographs and edited volumes, so
  OAPEN covers research subjects OTL doesn't: 25 of its books mention dehumanization, and none of OTL's do.

Search both catalogues or one, and choose a language for OAPEN's (OTL doesn't give one; its books are almost
all English). Each catalogue's best results take turns, those with all your words first. OAPEN lists some books
twice; only the first copy is shown. An agent does the same with `find_open_books` and `request_open_book`, and its
requests show here.

**Download** fetches a book's PDF and puts it on the Upload page under its catalogue's title, authors, and year.
Nothing is added to Calibre until you preview and apply it there, with the usual duplicate check. The card warns
when the file looks wrong: under 40 pages (perhaps one chapter), or its first pages don't print the title.

Where the PDF comes from:

- **OTL** doesn't hold the books. It links to publishers' sites, and only about 40% of those give a PDF to a
  program (24 of 60 books picked at random, December 2026).
- **OAPEN** holds most of its books' files itself. Its web pages ask a browser to prove it isn't a bot, so
  corpus-mcp never opens them. It asks OAI-PMH, OAPEN's interface for harvesters, which files a book has, and
  downloads the PDF from OAPEN's file store. About 930 of its books (most from Routledge) have no file there.

Downloads that don't succeed stay under **Requested**:

- **Needs a manual download:** the publisher refuses automated downloads (most Pressbooks sites do), the book is
  in several PDFs (parts or volumes), OAPEN has only an EPUB or no file at all, or no PDF was found. Open a link,
  save the PDF, and press **Choose the PDF…** to put it on the Upload page under the catalogue's details. Add an
  EPUB on the Upload page itself.
- **Failed:** the site couldn't be reached or had a problem on its side, or the server restarted. Press **Try
  again**. OAPEN's file store sometimes answers HTTP 503 for a while.

**Dismiss** takes a book off the list, and an agent can't request it again. Downloads run one at a time, up to
the 250 MB upload limit. They connect only to public addresses, never the LAN.

The catalogues are kept beside `data.db`. OTL's (`otl-catalogue.json`, 3 MB) is downloaded again weekly. OAPEN's
110 MB export is downloaded every two weeks, in the background, into a search index (`oapen-catalogue.db`,
about 90 MB). The first OAPEN search after a deploy starts that download and answers from OTL alone; OAPEN can
be searched a few minutes later. Set `CORPUS_OPEN_BOOKS=off` to turn all of this off.

### Intake from the master directory (`/admin/intake`)

**Intake** scans a read-only mount of a master ebook directory (`CORPUS_INTAKE_ROOT`)
and offers files that are not already in Calibre. It is not `calibre-import.sh`. That
script calls `calibredb add` and moves each file into `_done/`, `_duplicates/`, or
`_failed/`. Intake never writes to the NAS, and it does not add a book until you
apply a batch on the Upload page.

**Scan directory** walks the mount, skipping directories whose names start with `_`,
and ignoring a symlink whose target leaves the mount. It records each ebook in
`data.db` (path, size, modification time, and SHA-256). A later scan hashes a file
again only when its path, size, or modification time changed. A file whose bytes
match a hash of any format in a Calibre library on the mirror (including a book the index leaves out, and not only the format the index selected) is **Already in the library** and is not offered. After that copy is removed from Calibre and the index is refreshed, the next scan offers the file again.
EPUB and MOBI headers are read so the list can show a title. PDF title pages are
left for the Upload page, which is where ISBN, title, and author matching decides
add format or add book.

While a scan or a batch runs, the Intake page shows a progress bar, the number of files done, and the file being
read. Any tab shows it, whoever started the work, and the list is refreshed when it ends. A scan's job page shows it
too. The number of files in a batch is worked out beforehand, so it can change if a file turns out to be damaged.

On the Upload page, each staged file says whether its background checks (ISBN lookup, cover, comparison of contents)
are still running, are complete, or failed. A failed lookup is tried again when the page is loaded ten minutes or
more later. The contents check fails when this file, or the library's copy, can't be read; a warning says which.

The scan job's log ends with the totals by status, including files already
**staged on the Upload page**, and a line saying what changed since the previous
scan: how many files are new and how many changed (size or modification time),
each by the status they got, or "No new or changed files since the last scan." A
file that was staged earlier is not new on a rescan; it waits on the Upload page.
A file still being copied to the NAS during a scan is checked again on the next
scan and counts as changed there.

**Check files** is optional. It reads the ticked files, or every ready file not checked yet, and looks up their
ISBNs, without staging anything. Each row then says **Checked** or **Needs attention**, with the reason: no author,
no ISBN, a catalogue title or names that disagree with the file's, or a lookup that failed. It also names a library
book with the same ISBN, or the same title and authors. A file with no ISBN takes the one found in its other format
(an EPUB's from the PDF of the same title and authors, once both are checked), and the row names the file it came from. This
is for the check only: staging doesn't write that ISBN to the book. The buttons above the list show only the files not checked,
needing attention, or checked. A file found damaged or with DRM moves to **Damaged or DRM**.

A check runs in the background, and any tab shows its progress. It waits
while a scan, a batch or an upload runs. **Stop checking** ends it after the current file. Findings are kept by the
file's contents and name, so stopping, rescanning or moving a file doesn't lose them (a renamed one is checked
again), and staging a checked file uses them.
Covers and comparison with the library's copies are still worked out on the Upload page. A small import can skip
the check: files staged unchecked are read then, as before.

**Stage next batch** copies ready files into the Upload staging area until this
batch reaches what one preview can hold (250 MB), and until the staging area
holds 100 files or 500 MB. Folder names become suggested tags (generic names such as
`ebooks` and `downloads` are dropped) and are not used to identify the book.
Tick files to stage just those: the button then reads **Stage 3 selected**, with their size, and the same limits
apply. The box in the table's heading ticks every file shown. **Leave selected on the NAS** marks files so the next scan does not offer them
again until the file itself changes. A file that is gone on the next scan is
**No longer on the NAS** and drops out of the ready list. A file that comes back is hashed again. Changing
`CORPUS_INTAKE_ROOT` clears the ledger, because the same relative path would
otherwise be treated as the same file. Damaged and DRM-blocked files stay on the
list and are not copied until you deal with them. Apply is the Upload apply: when
it succeeds, those NAS paths are recorded as added and the NAS copies stay put.

### Library health (`/admin/health`)

**Library health** compares Calibre's catalogue (`metadata.db`) with the folders
on disk and Calibre-Web's links. The check runs on the Calibre-Web host and only
reads; it changes nothing, and unlike Calibre's own `calibredb check_library` it
does not vacuum the database. It runs once a day, and whenever you choose
**Check now**. The page shows the latest report:

- **Records with missing files.** Calibre lists the book, but its folder, a
  format file or its cover is not on disk. Each row shows the book's saved
  references (what removing it would strand) and any other copy the duplicate
  check pairs it with.
- **Folders with no record.** Book folders that no record points to, classed by
  their files: *leftover* (every book file is the same as a file of a book in
  the library, usually a folder Calibre left behind), *lost* (a book file that
  matches nothing in the library: a book Calibre no longer lists), or *no book
  files*. Each row says which book each file matches, and which record now has
  the folder's id, if any.
- **Covers not recorded.** A `cover.jpg` that Calibre says the book lacks.
  Calibre fixes these itself (*Library maintenance → Check library*, then
  *Fix marked*), so the page has no action for them.
- **Calibre-Web links to books that are gone.** Shelf memberships, reading
  status, bookmarks and the like for ids no record has. Calibre-Web stores only
  the id, so a link to an id Calibre has since given to a newer book points at
  the wrong book; the check can't see that case.
- **Other items in the library folder**, and **backups**: corpus-mcp backups
  still in the library folder from before they moved beside it, and the backup
  folder's size.

**Repairs.** Each is previewed as a job first; the apply checks every item
again on the Calibre-Web host just before acting, leaves alone anything that
changed since the check, writes a line on the Changes page, and then runs the
check again. Nothing is deleted:

- **Move old backups out of the library** (the Backups section): corpus-mcp's
  `metadata.db.before-*` backups at the top of the library move to the backup
  folder beside it. Only the backups the check listed move, and only if their
  size and time are unchanged; a backup and its `.files` folder move together.
  That folder keeps the newest 10, and older ones up to 30 days and 1 GB, so the next
  write job prunes the older ones.
- **Move folders aside** (Folders with no record): the ticked folders move to
  `.corpus-holding/<library>/<time>/` beside the library, keeping their paths.
  A folder moves only if no record points to it now (asked of `metadata.db`
  while holding its write lock through the move), neither it nor its author
  folder is a link, nothing in it changes while it is checked, and its book files are the
  ones the check listed; a leftover folder also only if every book file still
  matches a book in the library. Leftover and empty folders start ticked, lost
  ones unticked. Empty author folders left behind are removed.
- **Stage on Upload** (a lost folder): its book files that the library doesn't
  have go to the Upload page, from corpus-mcp's copy of the library, and get its
  duplicate check like any other file. That copy keeps only PDF, EPUB, MOBI and
  AZW3 files, so a KFX is listed as left out.
- **Remove broken records** (Records with missing files): only a record whose
  whole folder is missing. Choose another copy to move its saved references to
  (quote anchors, citekey, Zotero filing, tag proposal), as a duplicate merge
  moves them; its old UUID then leads to that copy. With no other copy, a record
  that has saved references or quote-mcp quotes is left as it is. Two records
  filed differently (citekey or Zotero item) can't move to the same copy in one
  repair. The apply
  backs up `metadata.db`, and skips a record Calibre-Web still links to (a
  shelf, reading status) or whose folder is back.

### Reviewing duplicates

**Duplicates** (`/admin/duplicates`, also linked from the dashboard) lists groups of
records linked by identical selected-file hashes, matching identifiers, or matching
normalized titles and authors. An ASIN matches whether Calibre holds it as `asin`,
`mobi-asin`, or a Kindle upload's `bookid: urn:asin:…`; ISBNs match across `isbn`,
`EbookISBN`, `isbn-id` and `urn:isbn:` in ISBN-10 or ISBN-13 form. Each group lists
its individual matches. It shows covers, formats, file sizes, index health, identifiers,
years, and saved corpus references. Different publication years are highlighted as
possible editions. Matching metadata is a review candidate, not proof of identical
content; the hash evidence covers the format selected for indexing.

Comparing contents means reading each copy's EPUB and PDF, which can take a while, and
MuPDF can spend many minutes on a damaged PDF. The server does it in a background
worker thread, so the page opens at once: a group still being read says so, its cells
show "checking…", it can't be picked yet, and the page updates every 10 seconds until
the check is done. A file that takes longer than two minutes is stopped and shown as
unreadable. Results are kept in `data.db` by file, size and modification time, so a
restart or deploy doesn't read the files again. A preview refuses a group whose contents
are still being checked. Covers rendered from a PDF's first page, and `render_page`,
run in a worker of their own with a 30-second limit.

Each writable-library record has a direct **Open this record in Calibre-Web** link,
so identical titles can be distinguished by the exact record URL. Preview jobs also
link both the keeper and duplicate.

Browser reloads read the existing corpus index; they do not pull changes from
Calibre. The screen shows the last catalogue refresh time. After deleting books in
Calibre-Web, choose **Refresh from Calibre**: the existing authenticated refresh job
pulls and indexes the library, then the screen reloads its groups. A failed job is
reported with a link to its log. The normal timer also refreshes automatically
(10 minutes after the previous run finishes in the supplied deployment).

Under a group's matches, choose **Keep both** to dismiss one pair (another edition,
say). Include reviewed pairs to reopen it. A changed fingerprint (including metadata, indexed-file hash, available
formats, or reference counts) makes the pair appear again automatically.

To resolve a group, choose its **Keep** record; every record that matches the keeper
directly is marked **Trash**. Untick any you want to leave alone. A record that only
matches another duplicate (A–B–C, where C does not match A) cannot merge into that
keeper, a record with quotes in corpus-mcp's old quote store can only be the keeper,
and a record in another library than the keeper cannot be trashed into it.

A trashed record's quotes (those quote-mcp checked against it) move to the keeper.
Each one is found again in the keeper's text, and moves only when its wording occurs
exactly once there. If a quote's wording is missing from the keeper or occurs more
than once, the record cannot be trashed into that keeper: the card names the quotes,
and you can keep that record instead or fix the quotes in quote-mcp. A quote whose
place was already lost goes to the keeper as lost, and the next refresh looks for it
there. The trashed record's UUID is remembered as an alias of the keeper, so quote-mcp
and old links still reach the book. The Changes page logs this as "Quotes moved from a
duplicate".

A trashed record's pinned citekey and Zotero filing move to the keeper when the copies
are one edition: they share a selected file or an identifier (ISBN, ASIN and the like),
or you tick **These records are the keeper's edition** on the card. A Zotero item filed
with the trashed record's UUID becomes the keeper's confirmed link; rejected Zotero
candidates carry over. A record still blocks when it and the keeper are cited by
different citekeys or match different Zotero items, since they may be different
editions. So do two records marked Trash that are filed differently from each other,
even when the keeper has no citekey or Zotero item: the card leaves the second one
unticked and says why. Trash one of them at a time, or make one the keeper. The Changes page logs each move as "Citekey or Zotero link moved from a
duplicate".

A tag proposal does not hold a record: it is about the work, not one copy's file. When
a record is trashed, its proposal moves to the keeper. If the keeper has one too, a
rejected proposal gives way to the other; two approved proposals become one approved
proposal with both sets of tags; any other pair is combined and goes back to the review
page as pending. The Changes page logs each move as "Proposal moved from a duplicate".

Each card's **Compare contents** table sets the copies' EPUBs and PDFs side by side:
how much of their text they share (estimated from a sample of hashed five-word
sequences, against the copy with the most words), words, table-of-contents entries, print pages mapped (an EPUB page list, which lets
a passage be cited by its printed page), internal links, images, fonts and markup, and
for a PDF its pages, pages with a text layer, bookmarks and printed page numbers.
Where one copy falls well short of another, the card warns and names it: 5% fewer
words, under half the contents entries, print pages, links or images, a PDF that is
mostly scanned images, an EPUB or PDF whose last pages read like a store sample, or
one that cannot be read. Copies sharing under 70% of their text are warned about as
possibly different editions, translations or books, without counting against either. Copies whose EPUB or PDF sizes differ by 10% or more are compared the
same way. Only if they share at least 90% of their text and their counts match does
the card explain the gap (images, fonts or markup) in a note instead of warning. The count above the groups says how
many groups have a warning, and the preview repeats them.

The suggested keeper is a record with old corpus-mcp quotes, then the copy that falls
short least, then one with quotes anchored in its text, then one with a citekey or
Zotero link, then one with a colour cover rather than a black-and-white or missing
one, then one on a public Calibre-Web shelf, then an indexed one, then the one with
the most formats, then the one added to Calibre first. The keeper's own files and
cover are what survive, and older MOBI-era records often carry greyscale covers;
shelf memberships move to the keeper either way. Each card lists its public shelves
and whether its cover is colour, black and white, or missing, and the suggested
keeper says why it was chosen. Explicitly choose whether the keeper's versions should win for conflicting
formats, then **Preview this group**. That choice only keeps the keeper's own version:
when two duplicates have different files in a format the keeper lacks, the group stays
blocked until you make one of them the keeper or resolve one separately. **Keepers’
files win in every group**, beside the batch buttons, sets that choice for all groups.

To resolve many groups at once, tick them (or **Select identical-file groups**, the
safest set, or **Select all shown**) and choose **Preview selected**. The source
preview compares every book's files and metadata and reports each group with its
blockers. **Apply N of M groups** resolves the groups without blockers in one job,
after one `metadata.db` backup, and skips the others without changing them. A group
whose sources changed since the preview is also skipped; the job then ends as failed
and lists the skipped groups. Previews saved before batch resolution must be
previewed again.

Calibre-Web shelf memberships do not block. The preview lists, for each duplicate,
the shelves it is on and whether its link moves to the keeper or is dropped because
the keeper is already there; public shelf names are shown, private ones stay hidden.
Apply backs up Calibre-Web's `app.db` once per batch. For each group it then takes
Calibre-Web's write lock, checks the duplicates' references one last time, moves their
shelf links to the keeper (keeping each link's order and date added; where two
duplicates share a shelf the keeper lacks, the first one's link moves and the other's
is dropped, as the preview shows), marks those shelves modified, as Calibre-Web does,
trashes the duplicates, and only then commits. If the trash fails, the shelf moves
roll back. An
orphaned shelf link, and any other Calibre-Web link to a duplicate (bookmarks, reading
status, archive or download history), still blocks. Source metadata and
file hashes must still match the reviewed plan, and previews expire after an hour.

Resolution copies unique formats and supplementary files, unions tags, fills missing
identifiers/descriptive fields and a missing cover, verifies file hashes, then moves
the duplicates to Calibre's trash. With several duplicates in a group, a missing format
or field comes from the first that has it. Each record marked Trash says which of its
formats are added to the keeper, and warns when a file would go to the trash with it (the
keeper has a different file in that format) or block the merge. corpus-mcp has a digest
only of each record's indexed file, so for other formats of equal or unknown size the
warning says "if the two files differ"; the preview compares the files themselves.
The keeper's UUID and existing formats remain stable.
The index refreshes after success or a partial failure. The change log records review
choices, format/tag changes, resolutions, and interrupted resolutions.

Records with corpus quotes, anchors, citekeys, Zotero links or filed item UUIDs
(including merged records), or tag proposals are held for manual reference
resolution. quote-mcp is also checked for unanchored quotes
when configured; an unavailable quote service blocks resolution. Calibre annotations,
Calibre-Web bookmark/reading/archive/download links, orphaned shelf links, differing identifiers or populated custom
fields, conflicting supplementary files, and damaged surviving EPUBs also block
resolution. References are not automatically reassigned to different file offsets or
editions. Browser writes and MCP proposal/citekey writes pause while an apply runs.

The source helper is `tools/calibre-duplicates.py`, invoked by `duplicates-preview`
and `duplicates-apply`. Every deploy (`npm run deploy`, `--main`, `--pr`, `--current`)
installs it and the other Calibre-side scripts from the same commit as the app, so the
two never disagree about a plan's format.

See [duplicate-resolution operations](dev-briefs/duplicate-review.md) for backups,
recovery limits and the native validation evidence.
