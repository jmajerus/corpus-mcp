import { type LabelRange, pinnedLabels } from "@jmajerus/pdf-text";
import { type DataStore, resolveUuid } from "./data.js";
import type { DB } from "./db.js";
import type { BookRow } from "./tools.js";

/**
 * Where a book's page labels come from, as verify, the anchors, and cite_passage send it
 * (quote-mcp docs/dev-briefs/unpaginated-locators.md §3; the same enum as papers-mcp):
 *
 *   pinned        a printed numbering someone checked (pin_page_labels)
 *   pdf           the PDF's own page-label metadata
 *   inferred      read from the contents and folios (not decided here yet; papers-mcp has it)
 *   zotero_pages  Zotero's page range (papers-mcp only)
 *   file          the PDF has no labels, so its stored labels are file positions
 *   unpaginated   no printed pages to cite: an EPUB or MOBI, or a PDF pinned unpaginated: true
 *
 * pages.label keeps the file positions for a "file" PDF, so read_book, search, and the Reader can name a
 * page by them; only what goes to quote-mcp and cite_passage's locator drops them (labelToSend), so a
 * file position is never cited as a printed page.
 */
export type LabelSource = "pinned" | "pdf" | "inferred" | "zotero_pages" | "file" | "unpaginated";

/** Sources whose labels are printed page numbers, which a citation can give as "p. N". */
export const PRINTED_SOURCES: readonly LabelSource[] = ["pinned", "pdf", "inferred", "zotero_pages"];

const SOURCES: readonly string[] = [...PRINTED_SOURCES, "file", "unpaginated"];

/** The page label to send for a page with this label: null unless the source is printed numbering. */
export const labelToSend = (label: string | null, source: LabelSource): string | null =>
  PRINTED_SOURCES.includes(source) ? label : null;

/**
 * A pin (data.db page_label_pins): a printed numbering (ranges), or that the PDF has none (unpaginated).
 * Neither is a clear waiting for the refresh, which undoes the pin and then drops the row.
 */
export interface PageLabelPin {
  calibre_uuid: string; book_id: string; title: string; ranges: LabelRange[]; unpaginated: boolean; sha256: string | null;
  pinned_at: string; pinned_by: string | null;
}

type PinRow = Omit<PageLabelPin, "ranges" | "unpaginated"> & { ranges: string; unpaginated: number };

export const pinFromRow = (row: PinRow): PageLabelPin => ({ ...row, ranges: JSON.parse(row.ranges) as LabelRange[], unpaginated: !!row.unpaginated });

export function pageLabelPin(data: DataStore, uuid: string | null): PageLabelPin | undefined {
  if (!uuid) return undefined;
  const row = data.prepare("SELECT * FROM page_label_pins WHERE calibre_uuid = ?").get(resolveUuid(data, uuid)) as PinRow | undefined;
  return row ? pinFromRow(row) : undefined;
}

/** A pin waiting for the refresh to undo it. */
export const isClear = (pin: PageLabelPin) => !pin.ranges.length && !pin.unpaginated;

/** Whether a numbering or unpaginated pin holds for this file: it was checked on it, or on no file in particular. */
export const pinHolds = (pin: PageLabelPin, sha256: string | null) => !isClear(pin) && (!pin.sha256 || pin.sha256 === sha256);

type LabelBook = Pick<BookRow, "id" | "uuid" | "sha256" | "reflowable"> & { page_count?: number | null; label_source?: string | null };

/**
 * What the stored labels alone say: a PDF any of whose labels isn't its file position has page-label
 * metadata. One query that stops at the first such page; it never reads the pages' text.
 */
export function storedLabelSource(db: DB, book: LabelBook): "pdf" | "file" | "unpaginated" {
  if (book.reflowable) return "unpaginated";
  const printed = db.prepare("SELECT EXISTS (SELECT 1 FROM pages WHERE book_id = ? AND label IS NOT NULL AND label <> CAST(page_index + 1 AS TEXT))").pluck().get(book.id);
  return printed ? "pdf" : "file";
}

/** The refresh's decision, once the pins are in the index: a pin that holds, else what the labels say. */
export function decideLabelSource(db: DB, data: DataStore, book: LabelBook): LabelSource {
  if (book.reflowable) return "unpaginated";
  const pin = pageLabelPin(data, book.uuid);
  if (pin && pinHolds(pin, book.sha256)) return pin.unpaginated ? "unpaginated" : "pinned";
  return storedLabelSource(db, book);
}

/** A book's label source and its pages' labels, as quote-mcp and a citation are given them. */
export interface LabelView {
  source: LabelSource;
  /** The label to send for a 0-based page index: null unless source is printed numbering. */
  label(pageIndex: number): string | null;
}

/**
 * The labels as verify, the anchors, and cite_passage give them. A pin that holds for the book's file
 * counts at once, before the refresh writes it into the index (read-only here), so a quote saved just
 * after a pin gets the pinned page. A pin being cleared sends no labels until the refresh has restored
 * the PDF's own: the stored ones may be the pin's. Otherwise books.label_source, which the refresh
 * writes, or (an index from before it) what the stored labels say.
 */
export function labelView(db: DB, data: DataStore, book: LabelBook): LabelView {
  const none: LabelView = { source: "unpaginated", label: () => null };
  if (book.reflowable) return none;
  const pin = pageLabelPin(data, book.uuid);
  if (pin && pinHolds(pin, book.sha256)) {
    if (pin.unpaginated) return none;
    const count = book.page_count ?? (db.prepare("SELECT COUNT(*) FROM pages WHERE book_id = ?").pluck().get(book.id) as number);
    const labels = pinnedLabels(pin.ranges, count);
    return { source: "pinned", label: (i) => labels[i] ?? null };
  }
  if (pin && isClear(pin)) return { source: "file", label: () => null };
  const source = book.label_source && SOURCES.includes(book.label_source) ? book.label_source as LabelSource : storedLabelSource(db, book);
  if (!PRINTED_SOURCES.includes(source)) return { source, label: () => null };
  const stored = db.prepare<[string, number], string | null>("SELECT label FROM pages WHERE book_id = ? AND page_index = ?").pluck();
  return { source, label: (i) => stored.get(book.id, i) ?? null };
}

/** Sets books.label_source for these books (all indexed ones whose source isn't known yet, by default). */
export function updateLabelSources(db: DB, data: DataStore, bookIds?: string[]): number {
  const books = bookIds
    ? bookIds.map((id) => db.prepare("SELECT id, uuid, sha256, reflowable, label_source FROM books WHERE id = ? AND status = 'indexed'").get(id) as LabelBook | undefined)
      .filter((b): b is LabelBook => !!b)
    : db.prepare("SELECT id, uuid, sha256, reflowable, label_source FROM books WHERE status = 'indexed' AND label_source IS NULL").all() as LabelBook[];
  const set = db.prepare("UPDATE books SET label_source = ? WHERE id = ?");
  let n = 0;
  for (const book of books) {
    const source = decideLabelSource(db, data, book);
    if (source !== book.label_source) { set.run(source, book.id); n++; }
  }
  return n;
}
