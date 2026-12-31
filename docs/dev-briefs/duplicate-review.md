# Duplicate review and resolution

The duplicate screen supports exact selected-file matches and candidate metadata
matches, grouped by connected pairs, and resolves groups singly or as a batch. It
never auto-deletes a candidate. Keep-both decisions are primary data in
`data.db`'s `duplicate_decisions` table (schema 11), tied to each pair's fingerprint.
Candidate generation buckets books by selected-file hash/format, normalized
identifier, and normalized title/author keys. Only books sharing a key are paired;
overlapping evidence is combined into one result per pair. Large actual duplicate
groups still produce one result per matching pair. Unchanged mirrored catalogue
metadata is cached by file identity/size/nanosecond modification and change times,
including the WAL signature. Indexed records, decisions and grouped reference
counts are read fresh on every request. Quotes and anchors pin a record as the
keeper. A tag proposal, a pinned citekey and Zotero filing (a confirmed link, or an
item whose Extra names the record's UUID, including old items with active merged
survivors) move to the keeper after the trash instead; see
[duplicate-merges.md](duplicate-merges.md) for the rules and the merges still planned.

A change invalidates that decision; cross-library pairs are reviewable but cannot be
merged or trashed by this workflow.

Browser reloads do not trigger source synchronization. The duplicate API includes
`last_scan`, the configured Calibre-Web URL and writable library. The screen can
start the existing authorized refresh job, wait for completion and reload candidates;
it also reloads index data when returning from another tab or browser history.
Calibre's native trash does not touch Calibre-Web's `app.db`, so the helper moves the
group's shelf links to its keeper itself. One `BEGIN IMMEDIATE` transaction per group
spans the last reference check, the moves and Calibre's trash, and commits only after
the trash succeeds: nothing can link to a duplicate in between (Calibre-Web's writes
wait), and a failed trash rolls the moves back. The plan is computed for the whole group
in its order, by the same function in preview and apply, so two duplicates on a shelf
the keeper lacks keep only the first one's link. A link is re-pointed (keeping its
order and date added) or deleted where the keeper is already on that shelf, and the
shelf's `last_modified` is set, as Calibre-Web's own shelf edits do (Kobo sync reads
it). The apply backs up `app.db` into the batch's `.files/app.db` first. Every other
Calibre-Web table that references the duplicate, and an orphaned shelf link, still
blocks. Corpus ranks keepers with the public shelves it mirrors, each cover's colourfulness
(Hasler–Süsstrunk), and a profile of each copy's mirrored EPUB and PDF
(`src/duplicate-contents.ts`: words, navigation, page list, links, images and fonts;
pages, text layer, bookmarks and page labels; and a bottom-k sketch of 256 hashed
five-word sequences for estimating shared text), all cached by file identity. A size
gap becomes an explanatory note only when every copy shares at least 90% of the
reference copy's text and the counts match; sketches stay server-side. None is
part of a fingerprint, so keep-both decisions survive them. The source helper still
compares only sizes; a preview stores corpus's content findings beside the plan
(`params.contents`, never sent to the source), and its page shows them.

## Batches

The plan sent to the source is `{"groups": [{keep, remove: [...], discard_conflicts}]}`.
The corpus checks each book's own fingerprint from the review screen (not the pair or
group, so regrouping does not matter), that every book appears once, and that each
trashed record pairs directly with its keeper, is writable and is unreferenced. The
source reviews each group under one write lock and fingerprints its members and its
conflict choice. Apply
re-reviews every group first; groups that changed or gained blockers are skipped
before the single `metadata.db` backup. Each remaining group then backs up its own
folders into `…/.files/<keeper id>/` and resolves in turn. A group whose files change
during its backup is skipped. Any error after a group's first change stops the whole
batch, leaving the later groups untouched. The helper exits non-zero when any group was
skipped, naming each one, so the job is marked failed while recording what changed.

## Apply and recovery

The admin uses its existing Access authorization and single-job runner. Apply
reuses a successful source preview no older than one hour. The source checks UUIDs,
metadata and complete non-OPF file hashes again, verifies reference blockers, and
backs up metadata.db plus both full book folders before copying or trashing anything.
Native `add_format(..., replace=False, run_hooks=False)` preserves unique formats
without replacing keeper files. The native `remove_books(..., permanent=False)`
operation runs only after format verification and a second source-reference check.
The helper runs through Calibre's installed Python environment, via `calibre-debug`.
Only explicitly raised `DuplicateReviewError` validation failures receive concise
stderr output. Unexpected native, programming, OS, and database exceptions propagate
with their tracebacks; invalid JSON and malformed book identities are explicitly
validated before opening Calibre.

The snapshots are `metadata.db.before-duplicates-TIMESTAMP` and its matching `.files`
directory. The latter has one folder per group, named by the keeper's Calibre ID, with
a folder per member record and `review.json` holding the reviewed fields, paths and
file hashes. Both snapshots and `/.caltrash/` are
excluded from sync to the corpus mirror. Snapshots are pruned as
[operations](../operations.md#calibre-jobs) describes. Book files of 1 MB or more are
hard-linked into the snapshot, so a resolution needs space only for small files and
copied unique formats. Backup failure stops before mutations.

This is not an atomic multi-record operation. An error after copying a format may
leave that format in the keeper while both records remain. The job reports an
interrupted resolution, retains the backup paths and attempts an index refresh.
Inspect Calibre and the job before retrying; a new preview recognizes completed
copies and will not replace existing keeper formats. If trash itself reports an
error, inspect its actual state before retrying.

To undo a completed trash, restore the removed book from Calibre's trash before its
retention period expires, then refresh corpus. Merged additions to the keeper are
retained; restoring the duplicate does not automatically reverse those additions.
Use the snapshot and `review.json` for any selective operator restoration. The
metadata-correction recovery tool's manifest is different: do not pass a duplicate
backup to `calibre-metadata-recover.py`, and do not replace the live database alone.

Saved references are held for manual review instead of silently remapped. Existing
corpus writes are paused for the apply, and source references are checked twice.
Separate applications/operators can still change the library concurrently: perform
reviewed resolution without simultaneous external edits to either selected book.
No distributed transaction or reference migration across services is claimed.

## Source-host validation, 2026-11-07

The committed `tools/validate-calibre-duplicates.py` ran as `authoring` (UID 1000)
on calibre-web.localdomain using Calibre 8.5 and a new disposable library on the
same ext4 filesystem as production. Evidence is retained privately in:

`/mnt/Calibre/.corpus-duplicate-operator-z3QMuEg4`

It passed:

- Explicit review of different PDF bytes and preservation of a unique EPUB.
- A successful, reviewable preview showing public-shelf membership and conflicting
  formats together. It explains when the keeper already belongs to that shelf.
- Refusal after a new Calibre-Web shelf link appeared following preview, without
  an expected-reference-error traceback.
- Refusal after source metadata changed following preview.
- Preview blockers for a damaged EPUB that would survive the resolution.
- An injected native failure immediately after copying a format retained its
  unexpected OSError traceback while an expected shelf blocker stayed concise. Both records
  remained, an interrupted-resolution event was emitted, and retry succeeded.
- Merging tags, comments, a missing cover, and supplementary content, trashing the duplicate, and
  restoring it through Calibre's native trash API.
- Retention of both pre-mutation snapshots from the interrupted attempt and retry.

The source helper SHA-256 was:
`8569fbd3b623593e65292248b34ec052c9357e4b5bab204abb2081d2a41891b9`.
Read-only fingerprints of production books/authors/author links/formats matched
before and after the exercise. No production helper was installed, no real book
was merged or deleted, and no production service was restarted.

To repeat, copy the helper and validator into a new
`.corpus-duplicate-operator-*` directory outside the live library, owned by its
operator, supply synthetic `seeds/operator.pdf`, `seeds/operator.epub`, and `seeds/cover.png`, then run:

```sh
python3 /mnt/Calibre/.corpus-duplicate-operator-NEW/validate-calibre-duplicates.py \
  /mnt/Calibre/.corpus-duplicate-operator-NEW
```

The validator refuses a reused `library` directory, isolates config/cache, and
retains its logs and JSON report. Live-library fingerprints were separate operator
checks, outside the committed validator. An app deployment and updated source setup
are both required before the new screen can execute resolutions.

## Batch validation, 2026-11-13

The batch helper ran the same validator on calibre-web.localdomain (Calibre 8.5, as
`authoring`) in a new disposable library,
`/mnt/Calibre/.corpus-duplicate-operator-MTqajYxJ`. All earlier checks passed under the
batch plan format. The new checks also passed:

- A plan previewed with conflicting formats kept, then sent to apply with
  `discard_conflicts` turned on, was refused as changed since preview: the conflict
  choice is part of each group's fingerprint.
- Two duplicates with different EPUB files, and a keeper without one, stayed blocked
  with or without `discard_conflicts`: that choice only keeps the keeper's own
  version, so it never picks between duplicates.

- A three-group batch preview reviewed each group: a keeper with an identical copy and
  an EPUB-only record, a second pair, and a third pair.
- After the third group changed, apply resolved the first two (trashing 4, 5 and 7),
  skipped the third without changes, and exited non-zero naming it. It made one
  `metadata.db` backup, with folders for the two resolved groups only.
- The keeper gained the EPUB and the duplicates' tags, and all three trashed records
  restored from Calibre's trash.

Helper SHA-256: `cca1ab1b18850287fd1e3e1b57ce42d0636989f443e81e24afb87d6198a72f41`.
No production book was changed.

## Shelf moves, 2026-11-13

The helper ran the validator on calibre-web.localdomain (Calibre 8.5, as `authoring`)
in `/mnt/Calibre/.corpus-duplicate-operator-K8H5UKk4`, with Calibre-Web's own `shelf`,
`book_shelf_link` and `bookmark` columns. All 17 checks passed, including:

- A preview with the duplicate on a shelf the keeper shares and on a private shelf
  reported a drop and a move, with no blocker and no private name.
- A bookmark added after preview still skipped the group at apply.
- After apply, the keeper held both links with their original order and date, the
  duplicate held none, both shelves were marked modified, and the batch backup's
  `app.db` still had the duplicate's links.
- A trash made to fail inside Calibre-Web's lock left every shelf link as it was and
  both records in place.
- Two duplicates on a shelf the keeper lacked: the preview showed one move and one
  drop, and the keeper ended with the first duplicate's link (its order) only.
- Copies whose PDFs differ 2× or 12.5% in size were flagged in the preview without a
  blocker; a 5% difference was not.

Helper SHA-256: `40343bd94bb805c8f0e1c1590e353a6c65b03b7f9ad966913f3a26ad5ae0cf3a`.
No production book or shelf was changed.
