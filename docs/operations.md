# Operations

How corpus-mcp is built, configured, and deployed, and how it changes Calibre.

## How it works

```text
Calibre-Web's library ─ pull (read-only) ─▶ books/<library>/…
                                              │
                        corpus-mcp index      ▼  metadata.db → MuPDF → SQLite FTS5
                                           corpus.db
                                              │  read-only
                        corpus-mcp serve      ▼  Streamable HTTP /mcp, or stdio
                                              │
                                         MCP clients
```

- **Catalogue.** Each library's `metadata.db` is the source of truth for
  books, authors, publishers, ISBNs, and format files. The indexer reads an
  in-memory copy, so it never locks Calibre's database. It doesn't use the
  `metadata.opf` backups, which go stale.
- **Extraction.** The official [`mupdf`](https://www.npmjs.com/package/mupdf)
  WebAssembly package reads all three formats. It provides each page's text,
  printed page labels, and the outline. Running heads and folios are stripped
  from PDFs.
- **Incremental indexing.** A rescan skips files whose size and modification
  time are unchanged, and rehashes the rest. Only changed books are
  re-extracted. Identical files in more than one library are collapsed in
  search results.
- **Exclusions.** Only allowlisted libraries are indexed. Books carrying an
  excluded Calibre tag (by default `private`) are never indexed.
- **The public catalogue.** With `CORPUS_PUBLIC=catalogue`, the server also
  copies the public part of the catalogue into `public.db` and keeps a copy in
  Cloudflare D1, which a Worker serves as a website. Book text never leaves the
  LAN. See [The public catalogue](public-site.md).

## Shelves

Calibre-Web shelves are topic collections, such as *Misinformation*, kept in
Calibre-Web's own `app.db` rather than in the Calibre library. The sync key's
forced command (see [The pull](#the-pull)) has a `shelves` command that prints
the public shelves and their book ids as JSON. `app.db`, which also holds
password hashes, never leaves the Calibre-Web host. Each refresh replaces the
index's `shelves` and `book_shelves` tables from that export. If the export
fails, the previous membership is kept.

## The pull

The library is wherever Calibre-Web's own settings say it is. Nothing in
corpus-mcp names its path. The sync key's forced command,
[`deploy/corpus-source.sh`](../deploy/corpus-source.sh), reads
`config_calibre_dir` from `app.db` on every call. In Calibre-Web's split mode
("Separate Book Files from Library") it also reads `config_calibre_split_dir`.
`metadata.db` is then in the first directory and the book files are in the
second. Each refresh ([`deploy/corpus-sync.sh`](../deploy/corpus-sync.sh)) runs
five steps:

1. `library` asks where the library is. When the answer differs from the
   last run, the refresh log says so, and the dashboard's *Last pull* card
   shows *Library moved* for a week.
2. `catalogue` takes a consistent snapshot of `metadata.db` with SQLite's
   backup API, even while Calibre-Web is writing.
3. rsync, rooted by `rrsync -ro` at the book files directory, copies only the
   formats the indexer reads. The forced command refuses to serve a directory
   that also holds `app.db`.
4. The new `metadata.db` is installed only if the files came through, so the
   catalogue and the files move together. rsync holds its own updates and
   deletions until the transfer completes (`--delay-updates --delete-delay`),
   so a pull that fails partway leaves the previous files.
5. `shelves` fetches the shelf export.

The local mirror is always unsplit, with `metadata.db` beside the book
folders. It goes to `CORPUS_SHELVES_LIBRARY`, or else the first of
`CORPUS_LIBRARIES`. If any step fails, the previous mirror is kept and the
status shows `failed`.

Calibre's own tools (`calibredb`, `calibre-debug`) expect the book files beside
`metadata.db`. In split mode they would put new files in the wrong place, so the
admin's Calibre jobs are refused there with a message saying why. The same goes
for the hand-run scripts (`calibre-import.sh` and the others) when they are
given no library. Run with a library argument, they still use that library.

## Access

The LAN is trusted. A request made directly on the LAN can read and write, as
`/mcp` always could, and the admin pages record its changes under
`CORPUS_LAN_ACTOR`. From outside, the server is reached through a Cloudflare
tunnel, where every write needs a verified Access identity
(`ACCESS_TEAM_DOMAIN`) and is recorded under its
email. Tunnelled requests also arrive from a LAN address, so "on the LAN" means
a private address with none of the headers a CDN or Cloudflare adds. A LAN
request must also name the server by one of its LAN names (`CORPUS_LAN_HOSTS`)
or an IP address, so that a web page can't use DNS rebinding to make changes
from a browser on the LAN. `CORPUS_LAN_EDITS=off` makes direct LAN access
read-only again.

| Address | What it is |
|---|---|
| `http://corpus-mcp.localdomain:8000` | The server, on the LAN: `/` is the dashboard, plus `/mcp` |
| `https://corpus-mcp.majerus.us` | The same server from anywhere, through the tunnel and an Access sign-in |
| `http://corpus-mcp.localdomain:8001` | The public catalogue's own port (`CORPUS_PUBLIC_PORT`): a preview, with D1 |
| `https://corpus.majerus.us` | The published public catalogue: a copy in D1, read-only |

`GET /api/holdings/books` is holdings-mcp's books feed
([dev brief](dev-briefs/holdings-and-quotes.md) §1): every indexed book except
excluded ones, with its valid ISBN, its real citekey and the Zotero item it's
matched to, and a strong ETag, so a poll that finds nothing new is a 304. A book
whose text prints ISBNs that aren't its valid Calibre ISBN also has
`isbn_candidates` (ISBN-13s, front matter first), for holdings-mcp to flag
likely missed matches; never to match on, because editions print each other's
ISBNs. A book that duplicates were merged into has `former_uuids`, the
trashed records' Calibre UUIDs: a reference kept under one of them means this
book, and `/api/verify` and the anchor routes accept them too. A book whose Calibre metadata blocks no citekey also has
`proposed_citekey`, the key `cite_passage` would file it under, for quote-mcp
to cite an unfiled book by; it's never a key to resolve. `POST /api/verify`
names its book the same way. It is served on the LAN only; through the tunnel it is a 403, whoever
signs in.

`GET /api/csl?book=<book id, Calibre UUID, or citekey>` answers
`{ "item": <CSL JSON item>, "warnings": [...] }`: the item `cite_passage`
returns, without a locator, for iasp-mcp to build bibliographies with for books
holdings-mcp reports as not filed in Zotero. Its `id` is the book's citekey
(Calibre's, else the pinned one), else the proposed one when Calibre's metadata
blocks none, else `calibre:<uuid>`. An unknown or excluded book is a 404, a key
naming two different books a 409. LAN only, like the feed.

`pin_citekey` is the commit point of filing a book. After recording the key it
asks holdings-mcp to refresh (`POST /api/refresh` on `CORPUS_ZOTERO_API`'s
host, when that is holdings-mcp), syncs the Zotero mirror, which runs the
matching, and asks holdings-mcp again so it reads the updated books feed. It
answers with `zotero` (`{ library, key, citekey, matched_by }` or null),
`zotero_state` (`matched`, `citekey_differs`, `not_matched`, `not_checked`),
and `zotero_note`. The refresh waits at most 45 s (30 s per holdings-mcp
request); past that, or when it fails, the pin stands and the note says the
match may still be on its way. Concurrent pins share one run. Once the matching
has run it also asks quote-mcp to refresh (`POST /api/refresh` on
`CORPUS_QUOTE_MCP_URL`), so quotes saved from the book before it was filed move
to its Zotero item now. The pin doesn't wait for that; a failure is logged, and
quote-mcp's next import does it instead.

quote-mcp's quotes are checked and anchored here, on the LAN only in the same
way (§2 of the brief; [src/anchors.ts](../src/anchors.ts)):
`POST /api/verify` checks a passage against a book's text without saving
anything (its hint is `file_page`; `page` is still accepted), `POST /api/anchors` stores where a quote-mcp quote is (checked
against the book first), `DELETE /api/anchors/<quote id>` removes one, and
`GET /api/anchors/changes?since=N` numbers every change, including those
each scan makes when it finds anchors again or orphans them. Verify, its anchor,
`closest`, and every anchor in the feed carry `label_source`; for `file` and
`unpaginated` their `page_label` and `locator` are null (see
[Printed pages](tools.md#printed-pages)). A refresh that changes an anchor's labels
or `label_source` on an unchanged file is a `reanchored` change. The feed's `log`
id changes only when the numbering starts over.

Each refresh also records what made each PDF (`books.pdf_producer` and
`pdf_creator`, from the PDF's document info; `''` when it names none), for PDFs
indexed before the index kept them: up to a minute's worth of files per refresh
until all are read ([src/pdf-makers.ts](../src/pdf-makers.ts)). A newly extracted
PDF gets them from its extraction. Unpaginated detection reads them when the PDF
is extracted.

A PDF's page labels are decided when it is extracted (see
[Printed pages](tools.md#printed-pages)). `corpus-mcp labels-backfill` decides
them for the PDFs indexed before that: those still `file` with no
`books.label_decision`. It reads each PDF again with its running heads and folios.
Without `--apply` it is a dry run that changes nothing (both databases opened
read-only): which PDFs a converter made and would be marked `unpaginated`, by
converter and maker; which would get an `inferred` numbering, at offset 0 (the
labels stay) or not (every label moves); which have a numbering too weak to cite
(they stay `file`); and the quotes saved on each, which quote-mcp relabels when a
book's `label_source` changes. With `--apply` it writes each decision as it goes
and relabels the book's anchors (each a `reanchored` change); a book that stays
`file` gets its `label_decision`, so a second run picks up where the first
stopped. Run it gently on the server, as the service user, the dry run first:

```bash
cd /opt/corpus-mcp/current && set -a && . /etc/corpus-mcp/env && set +a
runuser -u corpus -- nice -n 19 ionice -c3 node dist/cli.js labels-backfill --yield-to corpus-refresh.service > /tmp/labels-dry-run.txt
runuser -u corpus -- nice -n 19 ionice -c3 node dist/cli.js labels-backfill --apply --yield-to corpus-refresh.service > /tmp/labels-backfill.txt
```

`--yield-to` waits between books while the refresh runs; `--json` gives the
whole report, `--book <id>` and `--limit <n>` a part of it. `labels-dry-run` is
the dry run under its Phase 2 name.

## Calibre jobs

Calibre changes always run as preview, then apply (see
[Using the admin pages](admin-ui.md#changing-calibre-preview-then-apply)). The
apply runs exactly the previewed plan, backs up `metadata.db`, and refreshes the
index. Jobs run on the Calibre-Web host as named commands of the sync key's
forced command, never as a shell.

Backups go to `.corpus-backups/<library>` beside the library (for example
`/mnt/Calibre/.corpus-backups/main`), which the forced command creates. Inside the
library, Calibre's own `check_library` lists each as an invalid book, and a restore
of the library carries them along. Each apply prunes the folder first, a backup and
its `.files` folder together: the newest 10 stay, and older ones only while under 30
days old and while the total, newest first, is within 1 GB (`CORPUS_BACKUP_MAX_MB`).

A backup holds only what the change can damage. Adding a format saves just the book's
`metadata.opf`. Metadata corrections, author fills and duplicate merges, which move or
remove book folders, save the folder, but book files of 1 MB or more are hard links:
they take no space while the library has the file, and keep it if the library loses it.
A linked file is not a separate copy, so a later edit made in place (Calibre embedding
metadata in a file, say) changes the backup's too; Proxmox backups cover that.

After pruning, an apply stops before changing anything in the library if its disk still
has under 512 MB free (`CORPUS_MIN_FREE_MB`). Pruning comes first, even if the apply then
stops, because it may be what frees the space. A health repair is exempt, since moving old backups
out of the library is how they come to be pruned. If the folder can't be created (the login
can't write beside the library), the forced command says so and backs up into the
library as before. Older backups already in the library are left where they are;
the Library health page counts them. `calibre-import.sh`, run by hand, backs up into
the library unless `CORPUS_BACKUP_DIR` is set.

The `health` command runs `calibre-health.py`, a read-only comparison of
`metadata.db`, the library's folders and Calibre-Web's `app.db`, for the Library
health page. Being read-only, it also checks a library Calibre-Web keeps split, and it
only names the backup folder, without creating it. The server starts it once a day (when the last report is over a day
old and no other job is running), and the page's **Check now** starts it at once.

Applying an approved category set adds and removes vocabulary tags to match,
and never touches other tags.

## Bulk imports

Bulk imports are not a job. The library's owner runs
`calibre-import.sh [--apply] [--tags kindle] <folder>` on the Calibre-Web
host, which every deploy installs beside the job scripts. Without
`--apply` it lists the files. With it, it backs up `metadata.db`, adds one
file at a time, and sorts each into `_done/`, `_duplicates/`, or `_failed/`
inside the folder. Kindle `.kfx-zip` archives need calibre's DeDRM plugin,
with the account's keyfile imported, and KFX Input; one still encrypted after
the add is removed again and counts as failed. The convert job then gives
every book without an EPUB or PDF one: an EPUB from MOBI, AZW, AZW3, PRC or KFX
(for chapter locators), or the PDF inside a print-replica KFX. For browser uploads, use `/admin/upload` (`upload-preview` / `upload-apply`, backed by `tools/calibre-upload.py`), which checks for duplicates first, attaches missing formats to existing records, and converts MOBI/AZW/KFX files automatically. A new book whose cover would be a plain title page gets the cover found for it (an image beside it in the intake folder, or the Open Textbook Library); the covers job (`covers-apply`, `tools/calibre-covers.py`) does the same for books already in the library.

## Master ebook directory

A read-only scan of a master ebook tree lives at `/admin/intake`. It is separate
from `calibre-import.sh`: the scan does not call `calibredb add`, and it does not
move files into `_done/`. Mount the directory read-only on the Corpus host and set
`CORPUS_INTAKE_ROOT`. Prefer a Proxmox host mount of the NFS or CIFS share, then a
read-only bind into the container, with `nosuid` and `nodev`. Leave the variable
unset until that mount exists; intake stays off, and the server does not start a
scan on its own.

Do not point the mount at the Calibre library or at `CORPUS_BOOKS_ROOT`. The scan
refuses a root that resolves inside the book mirror, or that contains it, and it
ignores a symlink that leaves the mount. The ledger belongs to that one directory:
pointing `CORPUS_INTAKE_ROOT` somewhere else clears it. A file whose bytes match any
format in a Calibre library on the mirror, including a book the index leaves out, is already in the library. A file that was already in the library is offered again after that copy leaves Calibre and the index is refreshed. A file that disappears and later returns is hashed again.
Hashing and the upload matcher run on the
Corpus host. DeDRM and conversion still happen only in `upload-apply` on the
Calibre host. Staging copies a review-sized batch (100 files, 500 MB) into the
Upload page; Apply is that page's existing preview and apply. The NAS files stay
where they are. Removing a staged file on the Upload page (one, or Remove all staged)
records its NAS path as left on the NAS, so the next batch does not stage it again;
the Intake page's "Left on the NAS" list can offer it again.

On the current setup the master directory is the Synology's `/volume1/Calibre/upload-book`, through the
Proxmox NFS storage `CorpusIntake` and a read-only bind into the Corpus container
(`mp0: /mnt/pve/CorpusIntake/upload-book,mp=/mnt/corpus-intake,ro=1`), with `CORPUS_INTAKE_ROOT=/mnt/corpus-intake`.
Its sibling `upload-paper` is papers-mcp's intake: files there are papers by the owner's say-so, and corpus-mcp
never sees them. Files in `upload-book` are books by the same say-so. The folder was `upload` until 2026-12-07;
it was renamed in place, so every ledger path stayed the same.

If the container cannot see the share, a later step can mount it read-only on the
Calibre host and add a forced command that only walks that one root. Copying the
tree over SSH into the staging area is not viable.

## Configuration

EPUB re-extraction uses [Pandoc](dev-briefs/pandoc-extraction.md) as the preferred candidate backend.
Install Pandoc 3.1 or later separately on the indexing host before activating that profile. Serving
the index does not require the executable. Existing books keep their extraction profile during
normal refresh; changing backends or Pandoc versions requires staging and anchor validation.

| Variable | Default | Meaning |
|---|---|---|
| `CORPUS_PANDOC_PATH` | `pandoc` | Pandoc executable path for EPUB profile 3; no shell arguments |
| `CORPUS_BOOKS_ROOT` | `/srv/corpus/books` | Directory containing one folder per Calibre library |
| `CORPUS_INTAKE_ROOT` | unset | Read-only mount of the master ebook directory. Unset leaves `/admin/intake` off |
| `CORPUS_OPEN_BOOKS` | `on` | `off` removes the open-book tools (Open Textbook Library and OAPEN) and turns `/admin/open-books` off |
| `CORPUS_LIBRARIES` | `main` | Comma-separated library folders to index |
| `CORPUS_EXCLUDE_TAGS` | `private` | Calibre tags that keep a book out of the index |
| `CORPUS_DB` | `/var/lib/corpus-mcp/corpus.db` | Index file (derived; can be rebuilt) |
| `CORPUS_DATA_DB` | `/var/lib/corpus-mcp/data.db` | Primary data such as pinned citekeys (never rebuilt) |
| `CORPUS_BACKUP_DIR` | `/var/lib/corpus-mcp/backups` | Where `corpus-mcp backup` writes daily copies of `data.db` (14 kept) |
| `CORPUS_HOST` / `CORPUS_PORT` | `0.0.0.0` / `8000` | HTTP listen address |
| `CORPUS_LAN_EDITS` | `on` | `off` makes direct LAN access read-only |
| `CORPUS_LAN_ACTOR` | `LAN` | The name changes made directly on the LAN are recorded under, such as your email |
| `CORPUS_LAN_HOSTS` | the host name, and it with `.localdomain` | Comma-separated names the server is reached by on the LAN; IP addresses always work |
| `CORPUS_PUBLIC` | `none` | `catalogue` turns on the public catalogue; its other settings are in [The public catalogue](public-site.md#setting-it-up) |
| `CORPUS_TERMINOLOGY_URL` | `http://terminology-mcp.localdomain:8000` | terminology-mcp on the LAN, whose `cc-subjects` the vocabulary follows and where `add_provisional_term` proposes terms; `off` keeps the vocabulary as installed from a file ([categories](categories.md#installing-from-a-file)) |
| `CORPUS_TERMINOLOGY_INTERVAL_SECONDS` | `30` | How often the follower reads terminology-mcp's changes; anything under 5 falls back to 30 |
| `CORPUS_QUOTE_MCP_URL` | `http://quote-mcp.localdomain:8000` | quote-mcp on the LAN, which keeps the reader's quotes, is told when `pin_citekey` files a book, and is where `/admin/quotes` leads; `off` turns that off |
| `CORPUS_HOLDINGS_URL` | `http://holdings-mcp.localdomain:8000` | holdings-mcp on the LAN: its worklist items waiting for corpus-mcp show on `/admin` and on each book's page, and `/admin/holdings-worklist` leads to its worklist, where they're dismissed; `off` turns that off |
| `CORPUS_D1_PROXY_URL` / `CORPUS_D1_PROXY_TOKEN` | unset | The D1 proxy the public catalogue uploads through; deploy copies them from `.env` |

On the server, these live in `/etc/corpus-mcp/env`. That file is systemd's
`EnvironmentFile`, not a shell script, so put a value with spaces or parentheses
in double quotes. It holds secrets (the Zotero key and the D1 proxy's token), so
every deploy keeps it readable only by root and the `corpus` group.

The server also answers `GET /health`. It reports what's deployed, under
`deployed`, and the public catalogue's upload queue, under `replica`.

If a probe times out, compare its timestamp with `sudo journalctl -u corpus-mcp`
on the server. An `event loop held` entry reports the delay, main-thread CPU time
since the previous timer tick, and any recorded MCP calls, HTTP routes, or
background tasks that overlapped the delay. Low CPU time during a long delay
points toward time spent waiting or off CPU. On Linux, the service's
`io.pressure` cgroup file can help identify disk I/O waits. Overlapping work
can include requests awaiting a network reply.

Searches are ranked in two worker threads, each with its own read-only connection
to the index, so a slow one doesn't hold up `/health`, the admin pages, or other
requests. One that takes longer than 90 seconds, counted once a worker starts it,
fails with an error. SQLite can't be interrupted while it sorts, so the thread
may stay busy a little longer. A search is slowest just after a restart of the container, when the
index has to come from disk; memory for the file cache helps most.

Every `search_corpus` call writes one `search {…}` line to the same journal: the
query as given and as searched (`match`), any stop words dropped, the filters,
`count`, `has_more`, the cap used (`per_book`), the books on the page (`books`), and the time taken in `ms` (including any wait for a worker); a search that fails has its `error` instead of the results. It's the evidence for tuning
search (see "Stemming errors" in PLAN.md). To list searches that found nothing:

```sh
sudo journalctl -u corpus-mcp --since -30d -o cat | grep '^search ' | grep '"count":0'
```

`books` maps each book id to `[shown, uncapped, matches]`: its passages on the
page, those it would have had with no per-book cap, and all its matches. A book
whose `uncapped` is often high is one that crowds results. To total them:

```sh
sudo journalctl -u corpus-mcp --since -30d -o cat | sed -n 's/^search //p' \
  | jq -r '.books // {} | to_entries[] | "\(.key) \(.value[1])"' \
  | awk '{n[$1]+=$2; s[$1]++} END {for (b in n) print n[b], s[b], b}' | sort -rn | head -20
```

The columns are uncapped passages, searches, and book id.

## Deployment

[`deploy/`](../deploy/) holds systemd units, the rsync pull script, and the setup
scripts. [`tools/deploy.mjs`](../tools/deploy.mjs) provisions a Debian LXC,
installs releases with a health check, and rolls back on failure. Both are
written for the author's own Proxmox network (`*.localdomain` hosts), so adapt
the hostnames before using them elsewhere. `npm run deploy` and
`npm run tags:apply` read their settings from a gitignored `.env` (see
[`.env.example`](../.env.example)). `npm run deploy` installs this
checkout; `npm run deploy -- --pr <number>` installs an open pull request's head
commit instead, built and tested in a temporary worktree, so the server can try a
change before it merges, and `npm run deploy -- --main` switches back to
`origin/main`. Each deploy records its source on the server in
`/var/lib/corpus-mcp/deployed.json`, and `npm run deploy -- --current` redeploys
the latest commit of that same pull request or branch. `GET /health` returns that record as `deployed`, and
[`tools/corpus-status.mjs`](../tools/corpus-status.mjs) turns it into a status-bar
item for the Status Probe extension: the branch or pull request the server runs,
and how far it is behind origin. A second item,
[`tools/replica-status.mjs`](../tools/replica-status.mjs), shows the public
catalogue's upload queue (see [The public catalogue](public-site.md#day-to-day)).

In VS Code, the Deploy Corpus status-bar button (the Task Buttons extension)
runs each of these deploys, pushes the Zotero settings, and, with the
`$(cloud-upload)` items, deploys the public catalogue's two Cloudflare Workers.
Those Workers aren't part of the LAN deploy: deploy the public Worker after
changing the public pages. [PLAN.md](../PLAN.md) records the design decisions,
the facts about the corpus, and the known issues.

## Shared authoring Access applications

The private HTTP listener validates Cloudflare Access JWT assertions before
serving MCP, administration pages or private API reads/writes. Configure the
following in the server's `/etc/corpus-mcp/env`:

```dotenv
ACCESS_TEAM_DOMAIN=https://your-team.cloudflareaccess.com
```

Cloudflare Managed OAuth supplies client authorization and forwards
`Cf-Access-Jwt-Assertion`; the origin verifies the signature, issuer, expiry
and subject. It does not check the audience (which Access application issued
the token): every application in the team admits only the owner, so
recreating or merging applications needs no change here. Protect the UI's API
and asset routes in an Access application too. Missing/invalid tokens fail
closed.

Direct requests from a private peer naming the service's LAN hostname/IP,
without Cloudflare proxy headers, retain their existing LAN behavior. Separate
public snapshot listeners and Workers are unaffected.

`ACCESS_TEAM_DOMAIN` takes precedence over the legacy `CORPUS_ACCESS_TEAM_DOMAIN` setting.
