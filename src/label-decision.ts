import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type ExtractedPage, type LabelDecision, type LabelSource, type PdfMetadata, type PrintedNumbering, decideLabels, extractDocument,
} from "@jmajerus/pdf-text";
import type { DB } from "./db.js";
import { EXTRACTOR_VERSION } from "./extract.js";

/**
 * A PDF's page labels, decided when it is extracted (quote-mcp docs/dev-briefs/unpaginated-locators.md §5.3,
 * §9b): pdf-text's decideLabels over the pages with their running heads and folios (margins), which the
 * inference needs and the index doesn't keep. The PDF's own labels, else a numbering inferred well enough to
 * cite (INFERRED_BAR), else unpaginated if a converter made it (tier 1, on unless CORPUS_AUTO_UNPAGINATED is
 * off), else its file positions ("file"). A pin isn't part of it: the refresh applies pins over it
 * (src/printed-pages.ts). The labels go into pages.label, the source into books.label_source, and what was
 * found into books.label_decision, which get_book_outline reports.
 */

/** books.label_decision: what the decision found, besides the labels. */
export interface StoredDecision {
  source: LabelSource;
  /** The numbering the contents and folios suggest: cited when source is "inferred", else a pin to check. */
  inferred: PrintedNumbering | null;
  /** Unpaginated detection: tier 1 (a converter made it) or 2 (an ambiguous maker), and the maker. */
  detected: { tier: 1 | 2; producer: string | null } | null;
  unpaginated_hint: boolean;
  notes: string[];
}

export const storedDecision = (d: LabelDecision): StoredDecision =>
  ({ source: d.source, inferred: d.inferred, detected: d.detected, unpaginated_hint: d.unpaginated_hint, notes: d.notes });

export function readStoredDecision(json: string | null | undefined): StoredDecision | null {
  if (!json) return null;
  try { return JSON.parse(json) as StoredDecision; } catch { return null; }
}

/** The decision for an extracted PDF's pages (with margins). */
export function decidePdfLabels(pages: ExtractedPage[], metadata: PdfMetadata | undefined, autoUnpaginated: boolean): LabelDecision {
  return decideLabels(
    pages.map((p) => ({ page_index: p.index, label: p.label, text: p.paragraphs.join("\n\n"), margins: p.margins })),
    { metadata, autoUnpaginated },
  );
}

/**
 * The decision for an indexed PDF, reading its file again with margins; null when the file can't be read
 * or isn't the one indexed (its sha256 changed: the refresh extracts it again and decides then).
 */
export function decideFromFile(
  booksRoot: string, book: { file_path: string | null; sha256: string | null }, autoUnpaginated: boolean,
): { decision: LabelDecision; metadata: PdfMetadata | undefined } | null {
  if (!book.file_path) return null;
  let bytes: Buffer;
  try { bytes = fs.readFileSync(path.join(booksRoot, book.file_path)); } catch { return null; }
  if (book.sha256 && createHash("sha256").update(bytes).digest("hex") !== book.sha256) return null;
  // The extraction the index stores for PDFs, so the decision reads the same text it labels.
  const doc = extractDocument(bytes, "pdf", { version: EXTRACTOR_VERSION, margins: true });
  return { decision: decidePdfLabels(doc.pages, doc.metadata, autoUnpaginated), metadata: doc.metadata };
}

/**
 * Writes a decision into the index: the labels that differ, books.label_source, and books.label_decision.
 * Returns how many pages' labels changed. The caller relabels the book's anchors after.
 */
export function writeDecision(db: DB, bookId: string, d: LabelDecision): number {
  const current = db.prepare<[string], { page_index: number; label: string | null }>("SELECT page_index, label FROM pages WHERE book_id = ? ORDER BY page_index").all(bookId);
  const changed = current.filter((p) => (d.labels[p.page_index] ?? null) !== p.label);
  const setLabel = db.prepare("UPDATE pages SET label = ? WHERE book_id = ? AND page_index = ?");
  db.transaction(() => {
    for (const p of changed) setLabel.run(d.labels[p.page_index] ?? null, bookId, p.page_index);
    db.prepare("UPDATE books SET label_source = ?, label_decision = ? WHERE id = ?").run(d.source, JSON.stringify(storedDecision(d)), bookId);
  })();
  return changed.length;
}

/** What a decision did, for the change log: "inferred: file_page = printed page + 10 (folios 362/362)". */
export function decisionDetail(d: LabelDecision): string {
  if (d.source === "inferred" && d.inferred) {
    const e = d.inferred.evidence;
    return `inferred: file_page = printed page ${d.inferred.offset >= 0 ? "+" : "−"} ${Math.abs(d.inferred.offset)} (contents ${e.contents_entries}/${e.contents_entries_checked}, folios ${e.folios}/${e.folios_checked})`;
  }
  if (d.source === "unpaginated") return `unpaginated: made by ${d.detected?.producer ?? "a converter"}, no printed page numbers found`;
  return d.source;
}
