/**
 * Metadata collectors (PLAN.md, Metadata enrichment): each gathers evidence about a book and has its own
 * version. Staging (src/upload.ts) and the library pass (src/enrichment.ts) run the same ones, so a better
 * collector helps new files and the library alike. A collector's version goes up whenever what it gives
 * for the same input would change; findings made by an older version are then gathered again.
 */
import type { DataStore } from "./data.js";
import { type IsbnCandidate, isbn13, ownPrintedIsbns, validIsbn } from "./isbn.js";
import { type IsbnRecord, lookUpIsbn } from "./isbn-lookup.js";
import { normalizedTitle } from "./zotero.js";

export const COLLECTORS = {
  /** The ISBNs a book's own pages print for itself (ownPrintedIsbns), from the index. */
  printed_isbn: 1,
  /** What Crossref and Open Library say about the book's ISBN (src/isbn-lookup.ts). */
  catalogue: 1,
} as const;
export type CollectorName = keyof typeof COLLECTORS;

/** The most ISBNs one book is looked up by. */
export const MAX_LOOKUP_ISBNS = 3;

/** The printed ISBNs that can be the book's own, as ISBN-13, once each, in page order. */
export function printedIsbnEvidence(found: readonly IsbnCandidate[]): string[] {
  const out: string[] = [];
  for (const x of ownPrintedIsbns(found)) {
    const valid = validIsbn(x.isbn13 ?? x.isbn);
    const isbn = valid ? isbn13(valid) : null;
    if (isbn && !out.includes(isbn)) out.push(isbn);
  }
  return out;
}

/** Whether a catalogue's title is this book's: the same main title (before any subtitle), or one extends the other. */
export function titlesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = normalizedTitle(a), y = normalizedTitle(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `);
}

/** How the catalogue record was tied to the book. */
export type CatalogueBasis =
  /** The ISBN Calibre already has. */
  | "calibre"
  /** A printed ISBN whose catalogue title is the book's. */
  | "title"
  /** Staging only: the first ISBN a catalogue knew, the title unchecked (a staged file's title is often a guess). */
  | "first";

export interface CatalogueEvidence {
  chosen: { isbn: string; basis: CatalogueBasis; record: IsbnRecord } | null;
  /** Every ISBN asked about, and the title the catalogues gave it. */
  tried: { isbn: string; found: boolean; title: string | null; error?: string }[];
  /** Set when a lookup failed (or a source answered only in part): asked again after a while. */
  error?: string;
}

const useful = (r: IsbnRecord | null): r is IsbnRecord => !!r && !!(r.authors.length || r.editors.length || r.year || r.title);

/**
 * The catalogue collector: looks the ISBNs up in order (at most three) and picks the record that is the
 * book's. `calibreIsbn` (the ISBN Calibre has) is trusted as the edition; a printed one only when its
 * catalogue title matches `title`. With `firstFound` (staging), the first record found stands when no
 * title matches.
 */
export async function catalogueEvidence(data: DataStore, isbns: string[], opts: { calibreIsbn?: string | null; title?: string | null; firstFound?: boolean } = {}): Promise<CatalogueEvidence> {
  const tried: CatalogueEvidence["tried"] = [];
  let first: { isbn: string; record: IsbnRecord } | null = null;
  let failure: string | undefined;
  for (const isbn of [...new Set(isbns)].slice(0, MAX_LOOKUP_ISBNS)) {
    let record: IsbnRecord | null;
    try {
      record = await lookUpIsbn(data, isbn);
    } catch (e) {
      failure = (e as Error).message;
      tried.push({ isbn, found: false, title: null, error: failure });
      continue;
    }
    tried.push({ isbn, found: !!record, title: record?.title ?? null });
    if (!useful(record)) continue;
    // A partial answer (one source failed) is still an answer; the lookup cache asks again later.
    if (record.incomplete) failure ??= record.incomplete;
    // A failure is kept with a choice too, so the finding is gathered again once the failure is due.
    const failed = failure ? { error: failure } : {};
    if (opts.calibreIsbn && isbn === opts.calibreIsbn) return { chosen: { isbn, basis: "calibre", record }, tried, ...failed };
    if (opts.title && titlesMatch(record.title, opts.title)) return { chosen: { isbn, basis: "title", record }, tried, ...failed };
    first ??= { isbn, record };
  }
  if (opts.firstFound && first) return { chosen: { ...first, basis: "first" }, tried, ...(failure ? { error: failure } : {}) };
  return { chosen: null, tried, ...(failure ? { error: failure } : {}) };
}
