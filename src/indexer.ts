import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type BookMetadata, type CatalogueEntry, readCatalogue } from "./calibre.js";
import { chunkPage } from "@jmajerus/pdf-text";
import type { Change, ChangeKind } from "./data.js";
import { type PresetName, proposeCitekey } from "./citekey.js";
import { ISBN_SCAN_VERSION, findPrintedIsbns } from "./isbn.js";
import { scanPaperIds } from "./papers.js";
import { YEAR_SCAN_VERSION, findPrintedYears, printedYear } from "./years.js";
import { TITLE_PAGE_SCAN_VERSION, scanTitlePage } from "./titlepage.js";
import type { Config } from "./config.js";
import { type DB, setMeta } from "./db.js";
import { type BookFormat, EXTRACTOR_VERSION, FORMAT_PREFERENCE, extractBook, sectionPaths } from "./extract.js";
import { decidePdfLabels, storedDecision } from "./label-decision.js";
import { PANDOC_ADAPTER_VERSION, PANDOC_EXTRACTOR_VERSION } from "./pandoc.js";
import { metadataPages, PANDOC_METADATA_WINDOW_VERSION } from "./metadata-window.js";

export interface ScanSummary {
  scanned: number;
  extracted: number;
  unchanged: number;
  noFile: number;
  failed: number;
  removed: number;
  excluded: number;
  unreadableLibraries: string[];
  /** Shelves loaded from the export, or why they were left as they were. */
  shelves: number | string;
}

interface ExistingRow {
  title: string;
  tags: string;
  format: string | null;
  file_path: string | null;
  file_size: number | null;
  file_mtime: number | null;
  sha256: string | null;
  extractor_version: number | null;
  status: string;
}

type Log = (message: string) => void;

/** The preferred ebook file that exists on disk, or null when the book has none. */
export function chooseBookFile(libraryRoot: string, files: Record<string, string>): { file: string; format: BookFormat } | null {
  for (const format of FORMAT_PREFERENCE) {
    const rel = files[format];
    if (rel && fs.existsSync(path.join(libraryRoot, rel))) return { file: path.join(libraryRoot, rel), format };
  }
  return null;
}

function sha256(data: Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/**
 * Scans the libraries into the index. `record` receives what changed in Calibre since the last scan
 * (new, re-extracted, failed, and removed books, and tags added or removed), for the change log.
 */
export function scanLibraries(config: Config, db: DB, {
  force = false, log = (() => {}) as Log, record = (() => {}) as (changes: Change[]) => void,
} = {}): ScanSummary {
  const changes: Change[] = [];
  const startedAt = new Date();
  const summary: ScanSummary = { scanned: 0, extracted: 0, unchanged: 0, noFile: 0, failed: 0, removed: 0, excluded: 0, unreadableLibraries: [], shelves: "no export" };
  const seen = new Set<string>();

  const getExisting = db.prepare<[string], ExistingRow>(
    "SELECT title, tags, format, file_path, file_size, file_mtime, sha256, extractor_version, status FROM books WHERE id = ?",
  );

  for (const library of config.libraries) {
    const libraryRoot = path.join(config.booksRoot, library);
    if (!fs.existsSync(libraryRoot)) {
      log(`library "${library}" not found at ${libraryRoot}`);
      continue;
    }
    let catalogue: CatalogueEntry[];
    try {
      catalogue = readCatalogue(libraryRoot);
    } catch (error) {
      // Keep this library's existing rows: a sync may have caught metadata.db mid-write.
      log(`library "${library}": cannot read metadata.db (${(error as Error).message}); keeping its previous index`);
      summary.unreadableLibraries.push(library);
      for (const id of db.prepare("SELECT id FROM books WHERE library = ?").pluck().all(library) as string[]) seen.add(id);
      continue;
    }
    for (const { metadata, folder, files } of catalogue) {
      if (metadata.tags.some((tag) => config.excludeTags.includes(tag.toLowerCase()))) {
        summary.excluded++;
        continue;
      }
      const relFolder = path.join(library, folder);
      const id = `${library}:${metadata.calibreId}`;
      seen.add(id);
      summary.scanned++;
      const existing = getExisting.get(id);
      const change = (kind: ChangeKind, detail: string | null) =>
        changes.push({ kind, source: "calibre", book_id: id, calibre_uuid: metadata.uuid, title: metadata.title, detail });
      if (existing) {
        // Tags edited in Calibre or Calibre-Web since the last scan.
        const before = new Set((JSON.parse(existing.tags) as string[]).map((t) => t.toLowerCase()));
        const after = new Set(metadata.tags.map((t) => t.toLowerCase()));
        for (const tag of metadata.tags) if (!before.has(tag.toLowerCase())) change("tag_added", tag);
        for (const tag of JSON.parse(existing.tags) as string[]) if (!after.has(tag.toLowerCase())) change("tag_removed", tag);
      }

      const choice = chooseBookFile(libraryRoot, files);
      if (!choice) {
        db.transaction(() => {
          clearContent(db, id);
          writeBook(db, config.citekeyPreset, id, library, relFolder, metadata, { status: "no_file", extractor_version: existing?.extractor_version ?? EXTRACTOR_VERSION });
        })();
        if (!existing) change("book_added", "no readable file");
        summary.noFile++;
        continue;
      }

      const relFile = path.relative(config.booksRoot, choice.file);
      const stat = fs.statSync(choice.file);
      const mtime = Math.floor(stat.mtimeMs);
      // Only an explicitly staged/promoted EPUB uses the source profile. Other books retain the
      // legacy extractor; ordinary refreshes must not downgrade an opted-in book back to version 1.
      const sourceEpub = choice.format === "epub" && existing?.extractor_version === 2;
      const pandocEpub = choice.format === "epub" && existing?.extractor_version === PANDOC_EXTRACTOR_VERSION;
      const extractorVersion = pandocEpub ? PANDOC_EXTRACTOR_VERSION : sourceEpub ? 2 : EXTRACTOR_VERSION;
      const sameVersion = existing?.extractor_version === extractorVersion && existing.status === "indexed";
      const file = { format: choice.format, file_path: relFile, file_size: stat.size, file_mtime: mtime };

      if (!force && sameVersion && existing.file_path === relFile && existing.file_size === stat.size && existing.file_mtime === mtime) {
        updateMetadata(db, config.citekeyPreset, id, metadata, relFolder);
        summary.unchanged++;
        continue;
      }

      const data = fs.readFileSync(choice.file);
      const hash = sha256(data);
      if (!force && sameVersion && existing.format === choice.format && existing.sha256 === hash) {
        updateMetadata(db, config.citekeyPreset, id, metadata, relFolder);
        db.prepare("UPDATE books SET file_path = ?, file_size = ?, file_mtime = ? WHERE id = ?").run(relFile, stat.size, mtime, id);
        summary.unchanged++;
        continue;
      }

      try {
        const book = extractBook(data, choice.format, pandocEpub ? { epubParagraphs: "pandoc" } : sourceEpub ? { epubParagraphs: "source" } : {});
        if (pandocEpub) {
          const pinned = db.prepare("SELECT value FROM meta WHERE key = ?").pluck().get(`pandoc:${id}`);
          if (pinned !== book.pandocVersion) throw new Error("Pandoc version changed or is unpinned; stage re-extraction before refreshing this book.");
          const adapter = db.prepare("SELECT value FROM meta WHERE key = ?").pluck().get(`pandoc_adapter:${id}`);
          if (adapter !== String(PANDOC_ADAPTER_VERSION)) throw new Error("Pandoc adapter changed; stage re-extraction before refreshing this book.");
        }
        const sections = sectionPaths(book.outline, book.pages.length);
        // A PDF's labels are decided now, from its pages with their margins (src/label-decision.ts); pins go over them later in the refresh.
        const decision = choice.format === "pdf" ? decidePdfLabels(book.pages, book.metadata, config.autoUnpaginated !== false) : null;
        db.transaction(() => {
          clearContent(db, id);
          writeBook(db, config.citekeyPreset, id, library, relFolder, metadata, {
            ...file, sha256: hash, status: "indexed", reflowable: book.reflowable ? 1 : 0, page_count: book.pages.length, extractor_version: extractorVersion,
            // What made the PDF, for unpaginated detection (src/pdf-makers.ts): '' when it names nothing.
            ...(book.metadata ? { pdf_producer: book.metadata.producer ?? "", pdf_creator: book.metadata.creator ?? "" } : {}),
            ...(decision ? { label_source: decision.source, label_decision: JSON.stringify(storedDecision(decision)) } : {}),
          });
          if (pandocEpub) db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)")
            .run(`pandoc_auxiliary_covers:${id}`, JSON.stringify(book.auxiliaryCovers ?? []));
          const insertOutline = db.prepare(
            "INSERT INTO outline (book_id, ord, level, title, path, start_page) VALUES (?, ?, ?, ?, ?, ?)",
          );
          for (const e of book.outline) insertOutline.run(id, e.ord, e.level, e.title, e.path, e.startPage);
          const insertPage = db.prepare(
            "INSERT INTO pages (book_id, page_index, label, section_path, text, separator_before) VALUES (?, ?, ?, ?, ?, ?)",
          );
          const insertPassage = db.prepare("INSERT INTO passages (book_id, page_index, ord, text) VALUES (?, ?, ?, ?)");
          for (const page of book.pages) {
            insertPage.run(id, page.index, decision ? decision.labels[page.index] ?? null : page.label, sections[page.index], page.paragraphs.join("\n\n"), page.separatorBefore ?? null);
            chunkPage(page.paragraphs).forEach((text, ord) => insertPassage.run(id, page.index, ord, text));
          }
        })();
        summary.extracted++;
        if (!existing) change("book_added", choice.format);
        else if (existing.status !== "indexed") change("book_reextracted", `${existing.status.replace("_", " ")} → indexed (${choice.format})`);
        else if (existing.format !== choice.format) change("book_reextracted", `${existing.format} → ${choice.format}`);
        else if (!force) change("book_reextracted", "file changed");
        log(`indexed ${id} ${metadata.title} (${choice.format}, ${book.pages.length} pages)`);
      } catch (error) {
        // A missing/upgraded Pandoc must not erase the previously indexed canonical text.
        // Changing writer versions requires the same staged migration as changing backends.
        if (pandocEpub) {
          summary.failed++;
          log(`failed ${id} ${metadata.title}: ${(error as Error).message}; retained previous Pandoc text`);
          continue;
        }
        db.transaction(() => {
          clearContent(db, id);
          writeBook(db, config.citekeyPreset, id, library, relFolder, metadata, { ...file, sha256: hash, status: "failed", extractor_version: extractorVersion, error: String((error as Error).message ?? error) });
        })();
        summary.failed++;
        // A failing book is retried every scan; log it once per file.
        if (existing?.status !== "failed" || existing.sha256 !== hash) change("extraction_failed", String((error as Error).message ?? error));
        log(`failed ${id} ${metadata.title}: ${(error as Error).message}`);
      }
    }
  }

  summary.shelves = loadShelves(config, db);
  fillDerivedColumns(db, config.citekeyPreset);

  const stale = (db.prepare("SELECT id FROM books").pluck().all() as string[]).filter((id) => !seen.has(id));
  const staleRow = db.prepare<[string], { title: string; uuid: string | null }>("SELECT title, uuid FROM books WHERE id = ?");
  db.transaction(() => {
    for (const id of stale) {
      const row = staleRow.get(id);
      changes.push({ kind: "book_removed", source: "calibre", book_id: id, calibre_uuid: row?.uuid ?? null, title: row?.title ?? null, detail: null });
      clearContent(db, id);
      db.prepare("DELETE FROM books WHERE id = ?").run(id);
    }
  })();
  summary.removed = stale.length;
  const finishedAt = new Date();
  setMeta(db, "last_scan", finishedAt.toISOString());
  db.prepare("INSERT INTO scan_runs (started_at, finished_at, seconds, summary) VALUES (?, ?, ?, ?)")
    .run(startedAt.toISOString(), finishedAt.toISOString(), (finishedAt.getTime() - startedAt.getTime()) / 1000, JSON.stringify(summary));
  db.prepare("DELETE FROM scan_runs WHERE id NOT IN (SELECT id FROM scan_runs ORDER BY id DESC LIMIT 500)").run();
  record(changes);
  return summary;
}

interface ShelfExport { exported_at: string; shelves: { id: number; name: string; books: { book_id: number; order: number | null }[] }[] }

/**
 * Replaces the shelf tables from Calibre-Web's export (deploy/corpus-source.sh). Shelf book ids are
 * Calibre ids in the library Calibre-Web serves. A missing or malformed export leaves the tables as they were.
 */
function loadShelves(config: Config, db: DB): number | string {
  let data: ShelfExport;
  try {
    data = JSON.parse(fs.readFileSync(config.shelvesFile, "utf8")) as ShelfExport;
    if (!Array.isArray(data.shelves)) throw new Error("no shelves array");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "no export" : `unreadable export: ${(error as Error).message}`;
  }
  const insertShelf = db.prepare("INSERT INTO shelves (id, name) VALUES (?, ?)");
  const insertLink = db.prepare("INSERT OR IGNORE INTO book_shelves (book_id, shelf_id, ord) VALUES (?, ?, ?)");
  db.transaction(() => {
    db.prepare("DELETE FROM book_shelves").run();
    db.prepare("DELETE FROM shelves").run();
    for (const shelf of data.shelves) {
      insertShelf.run(shelf.id, shelf.name);
      for (const book of shelf.books) insertLink.run(`${config.shelvesLibrary}:${book.book_id}`, shelf.id, book.order);
    }
    setMeta(db, "shelves_exported_at", data.exported_at);
  })();
  return data.shelves.length;
}

/**
 * Columns computed from the stored page text, filled for books extracted since the last scan or
 * computed by older rules, so the server never scans page text to answer a status request.
 */
function fillDerivedColumns(db: DB, preset: PresetName): void {
  // Window changes invalidate only Pandoc-derived metadata; PDFs and legacy EPUBs keep their caches.
  if (db.prepare("SELECT value FROM meta WHERE key = 'pandoc_metadata_window_version'").pluck().get() !== PANDOC_METADATA_WINDOW_VERSION) {
    db.prepare(`UPDATE books SET printed_isbns_version = NULL, printed_years_version = NULL,
      title_page_version = NULL WHERE extractor_version = ?`).run(PANDOC_EXTRACTOR_VERSION);
  }
  db.prepare(`
    UPDATE books SET text_chars = (SELECT COALESCE(SUM(LENGTH(text)), 0) FROM pages p WHERE p.book_id = books.id)
    WHERE status = 'indexed' AND text_chars IS NULL`).run();
  const books = db.prepare(`
    SELECT id, page_count, extractor_version FROM books
    WHERE status = 'indexed' AND (printed_isbns_version IS NULL OR printed_isbns_version != ?)`)
    .all(ISBN_SCAN_VERSION) as { id: string; page_count: number; extractor_version: number | null }[];
  const update = db.prepare("UPDATE books SET printed_isbns = ?, printed_isbns_version = ? WHERE id = ?");
  db.transaction(() => {
    for (const book of books) {
      update.run(JSON.stringify(findPrintedIsbns(metadataPages(db, book))), ISBN_SCAN_VERSION, book.id);
    }
  })();

  // DOIs and arXiv ids on the first pages and the last: what marks a scholarly paper (src/papers.ts).
  scanPaperIds(db);

  // The year the copyright page prints, scanned the same way.
  const unscanned = db.prepare(`
    SELECT id, page_count, extractor_version FROM books
    WHERE status = 'indexed' AND (printed_years_version IS NULL OR printed_years_version != ?)`)
    .all(YEAR_SCAN_VERSION) as { id: string; page_count: number; extractor_version: number | null }[];
  const updateYears = db.prepare("UPDATE books SET printed_years = ?, printed_year = ?, printed_years_version = ? WHERE id = ?");
  db.transaction(() => {
    for (const book of unscanned) {
      const text = metadataPages(db, book);
      const years = findPrintedYears(text);
      updateYears.run(JSON.stringify(years), printedYear(years, book.extractor_version === PANDOC_EXTRACTOR_VERSION ? text : undefined)?.year ?? null, YEAR_SCAN_VERSION, book.id);
    }
  })();

  // Author and title candidates, from the front matter, the last pages, and any "About the author(s)"
  // section wherever the outline puts it (O'Reilly's are at the back).
  const unread = db.prepare(`
    SELECT id, title, page_count, extractor_version FROM books
    WHERE status = 'indexed' AND (title_page_version IS NULL OR title_page_version != ? OR json_extract(title_page, '$.for_title') IS NOT title)`)
    .all(TITLE_PAGE_SCAN_VERSION) as { id: string; title: string; page_count: number; extractor_version: number | null }[];
  const updateTitlePage = db.prepare("UPDATE books SET title_page = ?, title_page_version = ? WHERE id = ?");
  db.transaction(() => {
    for (const book of unread) {
      const text = metadataPages(db, book, true);
      updateTitlePage.run(JSON.stringify({ ...scanTitlePage(text, book.title), for_title: book.title }), TITLE_PAGE_SCAN_VERSION, book.id);
    }
  })();

  // A book Calibre has no year for gets its proposed citekey from the printed year. Every scan rewrites
  // the proposal from Calibre's metadata first, so this runs each time, after it.
  const noYear = db.prepare(`
    SELECT id, title, authors, author_sorts, publisher, printed_year FROM books WHERE year IS NULL AND printed_year IS NOT NULL`)
    .all() as { id: string; title: string; authors: string; author_sorts: string; publisher: string | null; printed_year: number }[];
  const updateProposal = db.prepare("UPDATE books SET proposed_citekey = ?, citekey_blockers = ? WHERE id = ?");
  db.transaction(() => {
    for (const b of noYear) {
      const proposal = proposeCitekey({
        title: b.title, authors: JSON.parse(b.authors) as string[], authorSorts: JSON.parse(b.author_sorts) as string[], publisher: b.publisher, year: b.printed_year,
      }, preset);
      updateProposal.run(proposal.key, JSON.stringify(proposal.blockers), b.id);
    }
  })();
  setMeta(db, "pandoc_metadata_window_version", PANDOC_METADATA_WINDOW_VERSION);
}

/** Refresh text-derived catalogue fields without reading library files or re-extracting books. */
export { fillDerivedColumns as refreshDerivedMetadata };

function clearContent(db: DB, id: string): void {
  db.prepare("DELETE FROM passages WHERE book_id = ?").run(id);
  db.prepare("DELETE FROM pages WHERE book_id = ?").run(id);
  db.prepare("DELETE FROM outline WHERE book_id = ?").run(id);
}

function metadataColumns(m: BookMetadata, preset: PresetName) {
  const proposal = proposeCitekey(m, preset);
  return {
    calibre_id: m.calibreId, uuid: m.uuid, title: m.title, authors: JSON.stringify(m.authors),
    author_sorts: JSON.stringify(m.authorSorts), publisher: m.publisher, year: m.year, added: m.added, language: m.language,
    isbn: m.isbn, calibre_citekey: m.citekey, calibre_doi: m.doi ?? null, calibre_arxiv: m.arxiv ?? null, proposed_citekey: proposal.key,
    citekey_blockers: JSON.stringify(proposal.blockers), tags: JSON.stringify(m.tags), description: m.description,
  };
}

function writeBook(db: DB, preset: PresetName, id: string, library: string, folder: string, m: BookMetadata, fields: Record<string, unknown>): void {
  const row: Record<string, unknown> = {
    id, library, folder, ...metadataColumns(m, preset),
    format: null, file_path: null, file_size: null, file_mtime: null, sha256: null,
    // label_source is decided again by the refresh (src/label-source.ts) for the new file's labels.
    extractor_version: EXTRACTOR_VERSION, reflowable: null, page_count: null, error: null, label_source: null, label_decision: null, pdf_producer: null, pdf_creator: null,
    printed_isbns: null, printed_isbns_version: null, printed_years: null, printed_years_version: null, printed_year: null, title_page: null, title_page_version: null, paper_ids: null, paper_ids_version: null, text_chars: null,
    indexed_at: new Date().toISOString(), ...fields,
  };
  const columns = Object.keys(row);
  db.prepare(`INSERT OR REPLACE INTO books (${columns.join(", ")}) VALUES (${columns.map((c) => `@${c}`).join(", ")})`).run(row);
}

function updateMetadata(db: DB, preset: PresetName, id: string, m: BookMetadata, folder: string): void {
  const row = { id, folder, ...metadataColumns(m, preset) };
  const sets = Object.keys(row).filter((k) => k !== "id").map((k) => `${k} = @${k}`);
  db.prepare(`UPDATE books SET ${sets.join(", ")} WHERE id = @id`).run(row);
}
