/**
 * Metadata enrichment (PLAN.md): the library pass runs the collectors (src/collectors.ts) over the books
 * of the writable Calibre library and keeps what they found in data.db (metadata_findings), stamped with
 * each collector's version and a fingerprint of what it read, so the same check never runs twice. Findings
 * are evidence; compared with each book's current values they become proposals. A fill (the field is
 * empty in Calibre) is accepted in bulk through the "fill" job; a conflict waits for review (stage 3).
 */
import { createHash } from "node:crypto";
import type { Config } from "./config.js";
import { type CatalogueEvidence, type CollectorName, COLLECTORS, catalogueEvidence, printedIsbnEvidence, titlesMatch } from "./collectors.js";
import { bookEditors, editorsAmong, setBookEditors } from "./creator-roles.js";
import { recordChanges } from "./data.js";
import { type IsbnCandidate, isbn13, validIsbn } from "./isbn.js";
import { MISS_RETRY_MS } from "./isbn-lookup.js";
import { type BookRow, type Corpus, ToolError, authorState } from "./tools.js";
import { filedZotero } from "./zotero.js";

/** A catalogue lookup that failed is tried again after this long. */
const ERROR_RETRY_MS = 10 * 60_000;
/** How long one pass looks books up before it stops; the next pass carries on where it left off. */
export const PASS_BUDGET_MS = 20 * 60_000;
/** The most books one fill job changes. */
export const MAX_FILL_BOOKS = 2000;

interface FindingRow { calibre_uuid: string; collector: CollectorName; version: number; input: string; result: string | null; error: string | null; ran_at: string }

const fingerprint = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const calibreIsbn = (b: Pick<BookRow, "isbn">) => { const v = validIsbn(b.isbn ?? ""); return v ? isbn13(v) : null; };
const printedOf = (b: Pick<BookRow, "printed_isbns">) => b.printed_isbns ? printedIsbnEvidence(JSON.parse(b.printed_isbns) as IsbnCandidate[]) : [];

/** What each collector reads for a book, as the fingerprint its finding is stamped with; null when it has nothing to read. */
const INPUTS: Record<CollectorName, (b: BookRow) => string | null> = {
  // The index's printed-ISBN scan: null until the book is scanned.
  printed_isbn: (b) => b.printed_isbns === null ? null : fingerprint(b.printed_isbns),
  catalogue: (b) => {
    const isbns = catalogueIsbns(b);
    return isbns.length ? JSON.stringify({ isbns, calibre: calibreIsbn(b), title: b.title }) : null;
  },
};

/** The ISBNs the catalogue collector asks about: Calibre's, then those the book prints. */
function catalogueIsbns(b: BookRow): string[] {
  const own = calibreIsbn(b);
  return [...new Set([...(own ? [own] : []), ...printedOf(b)])];
}

function isStale(row: FindingRow | undefined, collector: CollectorName, input: string, now: number): boolean {
  if (!row || row.version !== COLLECTORS[collector] || row.input !== input) return true;
  const age = now - Date.parse(row.ran_at);
  if (row.error) return age > ERROR_RETRY_MS;
  if (collector === "catalogue" && !(JSON.parse(row.result ?? "null") as CatalogueEvidence | null)?.chosen) return age > MISS_RETRY_MS;
  return false;
}

function libraryBooks(c: Corpus, library: string, ids?: string[]): BookRow[] {
  if (ids) {
    const get = c.db.prepare<[string, string], BookRow>("SELECT * FROM books WHERE id = ? AND library = ? AND uuid IS NOT NULL");
    return ids.flatMap(id => { const b = get.get(id, library); return b ? [b] : []; });
  }
  return c.db.prepare<[string], BookRow>("SELECT * FROM books WHERE library = ? AND uuid IS NOT NULL ORDER BY calibre_id").all(library);
}

function findingsByUuid(c: Corpus): Map<string, Partial<Record<CollectorName, FindingRow>>> {
  const out = new Map<string, Partial<Record<CollectorName, FindingRow>>>();
  for (const r of c.data.prepare("SELECT * FROM metadata_findings").all() as FindingRow[]) {
    const key = r.calibre_uuid.toLowerCase();
    out.set(key, { ...out.get(key), [r.collector]: r });
  }
  return out;
}

function saveFinding(c: Corpus, uuid: string, collector: CollectorName, input: string, result: unknown, error?: string): void {
  c.data.prepare(`INSERT INTO metadata_findings (calibre_uuid, collector, version, input, result, error, ran_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (calibre_uuid, collector) DO UPDATE SET version = excluded.version, input = excluded.input, result = excluded.result, error = excluded.error, ran_at = excluded.ran_at`)
    .run(uuid, collector, COLLECTORS[collector], input, JSON.stringify(result), error ?? null, new Date().toISOString());
}

/**
 * The library pass: runs every collector whose finding for a book is missing or stale (a newer version,
 * new input, or a failed or empty lookup due again). Network lookups stop after `budgetMs`; the next pass
 * carries on. Returns what it did.
 */
export async function runEnrichment(c: Corpus, config: Config, log: (text: string) => void, opts: { budgetMs?: number } = {}) {
  const started = Date.now(), budget = opts.budgetMs ?? PASS_BUDGET_MS;
  const books = libraryBooks(c, config.shelvesLibrary);
  const findings = findingsByUuid(c);
  const done = { printed_isbn: 0, catalogue: 0, chosen: 0, failed: 0, remaining: 0 };
  log(`Gathering metadata evidence for ${books.length} books in ${config.shelvesLibrary}…\n`);
  for (const b of books) {
    const input = INPUTS.printed_isbn(b);
    if (input === null || !isStale(findings.get(b.uuid!.toLowerCase())?.printed_isbn, "printed_isbn", input, started)) continue;
    saveFinding(c, b.uuid!, "printed_isbn", input, { isbns: printedOf(b) });
    done.printed_isbn++;
  }
  log(`Printed ISBNs: ${done.printed_isbn} book${done.printed_isbn === 1 ? "" : "s"} read again from the index.\n`);
  if (!config.isbnLookup) {
    log("Catalogue lookups are off (CORPUS_ISBN_LOOKUP=off).\n");
    return done;
  }
  const due = books.flatMap(b => {
    const input = INPUTS.catalogue(b);
    return input !== null && isStale(findings.get(b.uuid!.toLowerCase())?.catalogue, "catalogue", input, started) ? [{ b, input }] : [];
  });
  log(`Catalogue: ${due.length} book${due.length === 1 ? "" : "s"} to look up (Crossref and Open Library, about a second each).\n`);
  for (const [i, { b, input }] of due.entries()) {
    if (Date.now() - started > budget) {
      done.remaining = due.length - i;
      break;
    }
    const evidence = await catalogueEvidence(c.data, catalogueIsbns(b), { calibreIsbn: calibreIsbn(b), title: b.title });
    saveFinding(c, b.uuid!, "catalogue", input, evidence, evidence.error);
    done.catalogue++;
    if (evidence.chosen) done.chosen++;
    if (evidence.error) done.failed++;
    if (done.catalogue % 50 === 0) log(`… ${done.catalogue} of ${due.length} looked up, ${done.chosen} found.\n`);
  }
  log(`Catalogue: looked up ${done.catalogue}, found ${done.chosen}` + (done.failed ? `, ${done.failed} failed (asked again in ten minutes)` : "") + ".\n");
  if (done.remaining) log(`${done.remaining} still to look up: run the pass again to carry on.\n`);
  return done;
}

export type FillKind = "isbn" | "year" | "authors" | "publisher" | "editors";
export const FILL_KINDS: FillKind[] = ["isbn", "year", "authors", "publisher", "editors"];
/** The fills the fill job writes to Calibre; editors are kept in data.db only. */
export const CALIBRE_FILLS = ["isbn", "year", "authors", "publisher"] as const;
export type CalibreFill = (typeof CALIBRE_FILLS)[number];

/** Where a proposed value comes from: a catalogue, the Zotero item the book is filed as, or the book's own pages. */
export type FillSource = "crossref" | "openlibrary" | "zotero" | "printed";

export interface Fill<T = unknown> {
  value: T;
  source: FillSource;
  /** The ISBN the catalogue record is for. */
  isbn?: string;
  /** Other evidence worth seeing before accepting, such as a different year the book prints. */
  note?: string;
  /** With authors: the names among them the catalogue gives as editors. */
  editors?: string[];
}

export interface BookFills {
  book_id: string; uuid: string; calibre_id: number; title: string;
  current: { isbn: string | null; year: number | null; authors: string[]; publisher: string | null };
  fills: { isbn?: Fill<string>; year?: Fill<number>; authors?: Fill<string[]>; publisher?: Fill<string>; editors?: Fill<string[]> };
}

/** A name Calibre can take as one author. */
const calibreName = (n: string) => !!n.trim() && n.length <= 300 && !/[\x00-\x1f|&]/.test(n);
const displayNames = (b: BookRow) => (JSON.parse(b.authors) as string[]).map(n => n.replaceAll("|", ","));

function zoteroYear(c: Corpus, uuid: string): number | null {
  const key = filedZotero(c, uuid).key;
  return key ? (c.data.prepare("SELECT year FROM zotero_items WHERE key = ?").pluck().get(key) as number | null) ?? null : null;
}

/** The empty fields of one book that its findings can fill. */
function bookFills(c: Corpus, b: BookRow, found: Partial<Record<CollectorName, FindingRow>> | undefined): BookFills["fills"] {
  const fills: BookFills["fills"] = {};
  const printed = (JSON.parse(found?.printed_isbn?.result ?? "null") as { isbns: string[] } | null)?.isbns ?? [];
  const cat = JSON.parse(found?.catalogue?.result ?? "null") as CatalogueEvidence | null;
  const own = calibreIsbn(b), chosen = cat?.chosen;
  // The catalogue's record counts only while it is still this book's: for Calibre's ISBN as it is now, or for
  // a printed ISBN whose catalogue title is the book's title as it is now (perhaps another format's ISBN when
  // Calibre has one the catalogues don't know: the same work, so its year, authors and publisher still hold).
  const record = chosen && ((chosen.basis === "calibre" && chosen.isbn === own) || (chosen.basis === "title" && titlesMatch(chosen.record.title, b.title)))
    ? chosen.record : null;
  const from = record ? { source: record.source, isbn: chosen!.isbn } : null;

  if (!b.isbn) {
    if (record && chosen!.basis === "title") fills.isbn = { value: chosen!.isbn, ...from!, note: "Printed in the book; the catalogue gives it the book's title." };
    else if (printed.length === 1) {
      // One ISBN printed for the book itself, unless a catalogue says it is another book's.
      const asked = cat?.tried.find(t => t.isbn === printed[0]);
      if (!(asked?.found && asked.title && !titlesMatch(asked.title, b.title))) fills.isbn = { value: printed[0], source: "printed" };
    }
  }
  if (!b.year) {
    const zotero = zoteroYear(c, b.uuid!);
    const differs = (y: number) => b.printed_year && b.printed_year !== y ? `The book prints ${b.printed_year}.` : undefined;
    if (zotero) fills.year = { value: zotero, source: "zotero", ...(differs(zotero) ? { note: differs(zotero) } : {}) };
    else if (b.printed_year) {
      const other = record?.year && record.year !== b.printed_year ? `${record.source === "crossref" ? "Crossref" : "Open Library"} gives ${record.year}.` : undefined;
      fills.year = { value: b.printed_year, source: "printed", ...(other ? { note: other } : {}) };
    } else if (record?.year) fills.year = { value: record.year, ...from! };
  }
  const state = authorState(b);
  if (record && (state === "none" || state === "printed")) {
    const names: string[] = [];
    for (const n of [...record.authors, ...record.editors]) if (!names.some(x => x.toLowerCase() === n.toLowerCase())) names.push(n);
    if (names.length && names.length <= 100 && names.every(calibreName)) {
      const editors = editorsAmong(names, record.editors);
      fills.authors = { value: names, ...from!, ...(editors.length ? { editors } : {}) };
    }
  }
  if (record?.publisher && !b.publisher?.trim() && record.publisher.length <= 300 && !/[\x00-\x1f]/.test(record.publisher)) fills.publisher = { value: record.publisher, ...from! };
  if (record?.editors.length && state === "calibre" && !c.data.prepare("SELECT 1 FROM creator_roles WHERE calibre_uuid = ?").get(b.uuid)) {
    const editors = editorsAmong(displayNames(b), record.editors);
    if (editors.length && !bookEditors(c.data, b.uuid, displayNames(b)).length) fills.editors = { value: editors, ...from! };
  }
  return fills;
}

/** Every book with something to fill, or just the books named. */
export function libraryFills(c: Corpus, config: Config, ids?: string[]): BookFills[] {
  const findings = findingsByUuid(c);
  return libraryBooks(c, config.shelvesLibrary, ids).flatMap(b => {
    const fills = bookFills(c, b, findings.get(b.uuid!.toLowerCase()));
    if (!Object.keys(fills).length) return [];
    return [{ book_id: b.id, uuid: b.uuid!, calibre_id: b.calibre_id, title: b.title,
      current: { isbn: b.isbn, year: b.year, authors: displayNames(b), publisher: b.publisher }, fills }];
  });
}

/** The findings report on /admin/enrichment: each collector's coverage, and the fills waiting by kind. */
export function enrichmentReport(c: Corpus, config: Config) {
  const books = libraryBooks(c, config.shelvesLibrary);
  const findings = findingsByUuid(c);
  const now = Date.now();
  const collectors = (Object.keys(COLLECTORS) as CollectorName[]).map(name => {
    const s = { name, version: COLLECTORS[name], applicable: 0, current: 0, stale: 0, found: 0, errors: 0, last_run: null as string | null };
    for (const b of books) {
      const input = INPUTS[name](b);
      if (input === null) continue;
      s.applicable++;
      const row = findings.get(b.uuid!.toLowerCase())?.[name];
      if (isStale(row, name, input, now)) s.stale++; else s.current++;
      if (!row) continue;
      if (row.error) s.errors++;
      const result = JSON.parse(row.result ?? "null") as { isbns?: string[]; chosen?: unknown } | null;
      if (name === "catalogue" ? result?.chosen : result?.isbns?.length) s.found++;
      if (!s.last_run || row.ran_at > s.last_run) s.last_run = row.ran_at;
    }
    return s;
  });
  const books_with_fills = libraryFills(c, config);
  const counts = Object.fromEntries(FILL_KINDS.map(k => [k, books_with_fills.filter(b => b.fills[k]).length])) as Record<FillKind, number>;
  return { library: config.shelvesLibrary, books: books.length, lookups: !!config.isbnLookup, collectors, counts, fills: books_with_fills };
}

export interface FillSelection { book_id: string; fields: string[] }

export interface FillPlanBook {
  calibre_id: number; uuid: string; title: string;
  /** The fields as the index has them; the apply skips a book whose fields in Calibre are no longer these. */
  before: { isbn: string | null; year: number | null; authors: string[]; publisher: string | null };
  set: { isbn?: string; year?: number; authors?: string[]; publisher?: string };
  sources: Partial<Record<CalibreFill, FillSource>>;
  /** With authors: the names to record as editors once they are in Calibre. */
  editors?: string[];
}
export interface FillPlan { library: string; books: FillPlanBook[] }

/**
 * The fill job's plan: for each selected book, the selected fields it can still fill, with the values
 * worked out here again (never taken from the request).
 */
export function fillPlan(c: Corpus, config: Config, selections: FillSelection[]): FillPlan {
  if (!Array.isArray(selections) || !selections.length) throw new ToolError("Choose the books to fill.");
  if (selections.length > MAX_FILL_BOOKS) throw new ToolError(`Fill at most ${MAX_FILL_BOOKS} books at a time.`);
  const wanted = new Map<string, Set<string>>();
  for (const s of selections) {
    if (!s || typeof s.book_id !== "string" || !Array.isArray(s.fields)) throw new ToolError("Invalid fill selection.");
    wanted.set(s.book_id, new Set([...(wanted.get(s.book_id) ?? []), ...s.fields.map(String)]));
  }
  const books: FillPlanBook[] = [];
  for (const p of libraryFills(c, config, [...wanted.keys()])) {
    const fields = wanted.get(p.book_id)!;
    const set: FillPlanBook["set"] = {}, sources: FillPlanBook["sources"] = {};
    for (const k of CALIBRE_FILLS) {
      const fill = p.fills[k];
      if (!fill || !fields.has(k)) continue;
      (set as Record<string, unknown>)[k] = fill.value;
      sources[k] = fill.source;
    }
    if (!Object.keys(set).length) continue;
    const row = c.db.prepare("SELECT authors FROM books WHERE id = ?").pluck().get(p.book_id) as string;
    const editors = set.authors ? p.fills.authors?.editors : undefined;
    books.push({ calibre_id: p.calibre_id, uuid: p.uuid, title: p.title,
      before: { isbn: p.current.isbn, year: p.current.year, authors: JSON.parse(row) as string[], publisher: p.current.publisher },
      set, sources, ...(editors?.length ? { editors } : {}) });
  }
  if (!books.length) throw new ToolError("None of the chosen books has those fields to fill any more. Reload the page.");
  return { library: config.shelvesLibrary, books };
}

/** Records the editors the catalogues name among the chosen books' authors (data.db only; Calibre is unchanged). */
export function applyEditorFills(c: Corpus, config: Config, bookIds: string[], actor: string | null): { marked: number } {
  if (!Array.isArray(bookIds) || !bookIds.length || bookIds.some(id => typeof id !== "string")) throw new ToolError("Choose the books whose editors to record.");
  let marked = 0;
  for (const p of libraryFills(c, config, bookIds)) {
    const fill = p.fills.editors;
    if (!fill) continue;
    setBookEditors(c.data, p.uuid, fill.value, fill.source, actor);
    recordChanges(c.data, [{ kind: "editors_set", source: "admin", book_id: p.book_id, calibre_uuid: p.uuid, title: p.title,
      detail: `${fill.value.join("; ")} (from ${fill.source === "crossref" ? "Crossref" : "Open Library"})`, actor }]);
    marked++;
  }
  return { marked };
}
