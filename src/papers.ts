import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import { holdingsBookRows } from "./holdings.js";
import { validIsbn } from "./isbn.js";
import { type BookRow, type Corpus, printedIsbns } from "./tools.js";
import { zoteroMatch } from "./zotero.js";

/**
 * Calibre records that look like scholarly papers, for papers-mcp to file in Zotero (papers-mcp PLAN.md,
 * stage 6). Metadata can't tell a paper from a book, so the text is scanned for the identifiers papers print:
 * a DOI or an arXiv id on the first pages, where a paper prints its own, or on the last page.
 */

/** Pages scanned: the first three and the last. A DOI further in is a reference, not the paper's own. */
const FIRST_PAGES = 3;
/** Raise to rescan every book: the scan reads stored text only, so it takes minutes, not a re-index. */
export const PAPER_SCAN_VERSION = 2;
/** A PDF this short with no ISBN anywhere may be a paper even without an identifier. */
export const SHORT_PAGES = 60;

/** `page` is 1-based; null for one from a Calibre identifier. */
export interface PaperIds { dois: { doi: string; page: number | null }[]; arxiv: { id: string; page: number | null }[] }

const DOI = /\b10\.\d{4,9}\/[^\s"'<>]+/gi;
const BOOK_DOI = /^10\.\d{4,9}\/97[89]/;
const ARXIV = [
  /\barXiv:\s*(\d{4}\.\d{4,5})(?:v\d+)?/gi,
  /\barxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})(?:v\d+)?/gi,
  // Identifiers before 2007: archive/YYMMNNN.
  /\barXiv:\s*([a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?/gi,
];

/** A DOI as printed, without the sentence punctuation after it; a closing bracket stays when the DOI opened it. */
function trimDoi(raw: string): string {
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  const count = (s: string, c: string) => s.split(c).length - 1;
  let doi = raw;
  for (;;) {
    const last = doi.at(-1) ?? "";
    if (/[.,;:'"]/.test(last)) doi = doi.slice(0, -1);
    else if (pairs[last] && count(doi, pairs[last]) < count(doi, last)) doi = doi.slice(0, -1);
    else return doi;
  }
}

/** The DOIs and arXiv ids on these pages, each once (DOIs compared without case), at the first page it's on. */
export function findPaperIds(pages: { page_index: number; text: string }[]): PaperIds {
  const dois = new Map<string, { doi: string; page: number }>();
  const arxiv = new Map<string, { id: string; page: number }>();
  for (const p of pages) {
    for (const m of p.text.matchAll(DOI)) {
      const doi = trimDoi(m[0]);
      // A book's own DOI is often its ISBN (Springer's 10.1007/978-…): a book, not a paper.
      if (!/\/./.test(doi) || BOOK_DOI.test(doi)) continue;
      if (!dois.has(doi.toLowerCase())) dois.set(doi.toLowerCase(), { doi, page: p.page_index + 1 });
    }
    for (const re of ARXIV) for (const m of p.text.matchAll(re)) if (!arxiv.has(m[1])) arxiv.set(m[1], { id: m[1], page: p.page_index + 1 });
  }
  return { dois: [...dois.values()], arxiv: [...arxiv.values()] };
}

/** Scans every indexed book not yet scanned at PAPER_SCAN_VERSION; the indexer calls it after each run. */
export function scanPaperIds(db: DB): number {
  const books = db.prepare(`SELECT id, page_count FROM books
    WHERE status = 'indexed' AND (paper_ids_version IS NULL OR paper_ids_version != ?)`).all(PAPER_SCAN_VERSION) as { id: string; page_count: number }[];
  const pages = db.prepare("SELECT page_index, text FROM pages WHERE book_id = ? AND (page_index < ? OR page_index = ? - 1) ORDER BY page_index");
  const update = db.prepare("UPDATE books SET paper_ids = ?, paper_ids_version = ? WHERE id = ?");
  db.transaction(() => {
    for (const b of books) update.run(JSON.stringify(findPaperIds(pages.all(b.id, FIRST_PAGES, b.page_count) as { page_index: number; text: string }[])), PAPER_SCAN_VERSION, b.id);
  })();
  return books.length;
}

export interface PaperCandidate {
  calibre_uuid: string;
  book_id: string;
  title: string;
  authors: string[];
  year: number | null;
  page_count: number | null;
  /** The PDF's own hash, as the books feed gives it. */
  sha256: string | null;
  dois: PaperIds["dois"];
  arxiv: PaperIds["arxiv"];
  /** Calibre's ISBN when its check digit holds, as digits. */
  isbns: string[];
  /** Why it looks like a paper. */
  signals: string[];
  zotero: { library: string; key: string; citekey: string | null; matched_by: string } | null;
}

export interface CandidatesFeed { version: number; candidates: PaperCandidate[] }

/** Why a book looks like a paper, and its identifiers; null when nothing says so. PDFs with a UUID only. */
export function paperSignals(b: BookRow): { signals: string[]; ids: PaperIds } | null {
  if (b.format !== "pdf" || b.status !== "indexed" || !b.uuid) return null;
  const scanned: PaperIds = b.paper_ids ? JSON.parse(b.paper_ids) : { dois: [], arxiv: [] };
  const ids: PaperIds = {
    dois: [...(b.calibre_doi ? [{ doi: b.calibre_doi, page: null }] : []), ...scanned.dois.filter((d) => d.doi.toLowerCase() !== b.calibre_doi?.toLowerCase())],
    arxiv: [...(b.calibre_arxiv ? [{ id: b.calibre_arxiv, page: null }] : []), ...scanned.arxiv.filter((a) => a.id !== b.calibre_arxiv)],
  };
  // Only an ISBN whose check digit holds, as the candidate's isbns field reports it: a placeholder in Calibre isn't one.
  const noIsbn = !(b.isbn && validIsbn(b.isbn)) && !printedIsbns(b).length;
  const short = !!b.page_count && b.page_count <= SHORT_PAGES;
  // Where a paper prints its own identifiers; one only on the last page is most likely a reference.
  const own = (page: number | null) => page !== null && page <= FIRST_PAGES;
  const frontDoi = scanned.dois.some((d) => own(d.page)), frontArxiv = scanned.arxiv.some((a) => own(a.page));
  const lastOnly = !frontDoi && !frontArxiv && (scanned.dois.length > 0 || scanned.arxiv.length > 0);
  const signals = [
    ...(b.calibre_doi ? ["calibre-identifier-doi"] : []),
    ...(b.calibre_arxiv ? ["calibre-identifier-arxiv"] : []),
    ...(frontDoi ? ["doi-in-text"] : []),
    ...(frontArxiv ? ["arxiv-in-text"] : []),
    ...(lastOnly ? ["doi-on-last-page"] : []),
    ...(noIsbn ? ["no-isbn"] : []),
    ...(short ? ["pages<=60"] : []),
  ];
  // A Calibre identifier was set on purpose. Printed identifiers count only without an ISBN: books print
  // DOIs too (their own, or a chapter's), and a paper has none.
  const identified = !!b.calibre_doi || !!b.calibre_arxiv || (noIsbn && (frontDoi || frontArxiv));
  return identified || (short && noIsbn) ? { signals, ids } : null;
}

export function paperCandidates(c: Corpus, o: { excludeTags: string[]; zoteroLibrary?: string }): CandidatesFeed {
  const candidates: PaperCandidate[] = [];
  for (const b of holdingsBookRows(c, o.excludeTags, "status = 'indexed' AND format = 'pdf' AND uuid IS NOT NULL")) {
    const found = paperSignals(b);
    if (!found) continue;
    const match = o.zoteroLibrary ? zoteroMatch(c, b).match : null;
    const isbn = b.isbn ? validIsbn(b.isbn) : null;
    candidates.push({
      calibre_uuid: b.uuid!, book_id: b.id, title: b.title, authors: JSON.parse(b.authors) as string[], year: b.year,
      page_count: b.page_count, sha256: b.sha256, dois: found.ids.dois, arxiv: found.ids.arxiv, isbns: isbn ? [isbn] : [],
      signals: found.signals,
      zotero: match && o.zoteroLibrary ? { library: o.zoteroLibrary, key: match.key, citekey: match.citekey, matched_by: match.matched_by } : null,
    });
  }
  return { version: 1, candidates };
}

/** The feed's body and its strong ETag, a hash of the body. */
export function paperCandidatesResponse(c: Corpus, o: { excludeTags: string[]; zoteroLibrary?: string }): { body: string; etag: string } {
  const body = JSON.stringify(paperCandidates(c, o));
  return { body, etag: `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"` };
}
