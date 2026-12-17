import {
  type LabelDecision, type LabelPage as PageText, type LabelRange, type PrintedNumbering, inferNumbering, labelStyle, pinnedLabels, printedContents, textQuality,
} from "@jmajerus/pdf-text";
import { decideFromFile, decisionDetail, readStoredDecision, storedDecision } from "./label-decision.js";
import { relabelAnchors } from "./anchors.js";
import { type DataStore, recordChanges, resolveUuid } from "./data.js";
import type { DB } from "./db.js";
import { type LabelSource, isClear, labelView, pageLabelPin, pinFromRow, pinHolds, updateLabelSources } from "./label-source.js";
import { type BookRow, type Corpus, ToolError, getBook, getBookOutline } from "./tools.js";

/**
 * What a PDF's own pages say about themselves, beyond its metadata: how clean its extracted text is, the
 * contents it prints, and the page numbers it prints. A PDF with no page-label metadata gets its file
 * positions as labels, which are wrong whenever the printed numbering doesn't start on the first page, so
 * the printed numbers are inferred from the contents and the folios the text kept, and a person (or an
 * agent) can pin the numbering. Pins live in data.db, keyed by Calibre UUID, and the refresh writes them
 * into the index and into quote-mcp's anchors, since the server reads the index read-only.
 */

// The inference is shared with papers-mcp through @jmajerus/pdf-text; pins and the index stay here.
export {
  type LabelRange, type PrintedContentsEntry, type PrintedNumbering, type TextQuality,
  inferNumbering, labelStyle, pinnedLabels, printedContents, textQuality,
} from "@jmajerus/pdf-text";

export { type PageLabelPin, pageLabelPin } from "./label-source.js";

interface PinnedBook { id: string; uuid: string; title: string; sha256: string | null; file_path: string | null; page_count: number; reflowable: number | null }

/**
 * The refresh's step: writes each pin's labels into the index, with the book's label_source, and the labels
 * of quote-mcp's anchors on those books, each a change quote-mcp follows. A pin made against another file of
 * the book (its sha256 differs) is left alone: the numbering may differ. An unpaginated pin takes every
 * label away. A cleared pin (no ranges, not unpaginated) gets the labels the book would have without it,
 * decided again from the file (src/label-decision.ts), and is then removed. Then every book whose
 * label_source isn't known yet gets it.
 */
export function applyPageLabelPins(
  db: DB, data: DataStore, booksRoot: string, { autoUnpaginated = true } = {},
): { books: number; pages: number; anchors: number; stale: string[] } {
  const counts = { books: 0, pages: 0, anchors: 0, stale: [] as string[] };
  const pins = (data.prepare("SELECT * FROM page_label_pins").all() as Parameters<typeof pinFromRow>[0][]).map(pinFromRow);
  const books = db.prepare<[string], PinnedBook>("SELECT id, uuid, title, sha256, file_path, page_count, reflowable FROM books WHERE uuid = ? COLLATE NOCASE AND status = 'indexed' AND NOT reflowable");
  const current = db.prepare<[string], { page_index: number; label: string | null }>("SELECT page_index, label FROM pages WHERE book_id = ? ORDER BY page_index");
  const setLabel = db.prepare("UPDATE pages SET label = ? WHERE book_id = ? AND page_index = ?");
  const settle = (book: PinnedBook, source: LabelSource) => {
    db.prepare("UPDATE books SET label_source = ? WHERE id = ?").run(source, book.id);
    counts.anchors += relabelAnchors(db, data, book.id);
  };
  for (const pin of pins) {
    // A clear's books, restored, with their decision; and whether one couldn't be (its file unreadable), so the clear stays for the next refresh.
    const restored: { book: PinnedBook; decision: LabelDecision }[] = [];
    let unrestored = false;
    for (const book of books.all(pin.calibre_uuid)) {
      if (!isClear(pin) && !pinHolds(pin, book.sha256)) { counts.stale.push(book.id); continue; }
      let wanted: (string | null)[];
      let decision: LabelDecision | null = null;
      if (pin.unpaginated) wanted = Array.from({ length: book.page_count }, () => null);
      else if (pin.ranges.length) wanted = pinnedLabels(pin.ranges, book.page_count);
      else {
        // A file that can't be read or extracted leaves the clear for a later refresh, rather than stopping this one.
        try { decision = decideFromFile(booksRoot, book, autoUnpaginated)?.decision ?? null; } catch { decision = null; }
        if (!decision) { unrestored = true; continue; }
        wanted = decision.labels;
      }
      const changed = current.all(book.id).filter((p) => (wanted[p.page_index] ?? null) !== p.label);
      if (changed.length) {
        db.transaction(() => { for (const p of changed) setLabel.run(wanted[p.page_index] ?? null, book.id, p.page_index); })();
        counts.books++;
        counts.pages += changed.length;
        recordChanges(data, [{ kind: "page_labels_applied", source: "cli", book_id: book.id, calibre_uuid: book.uuid, title: book.title,
          detail: pin.unpaginated ? "unpaginated: no printed page numbers" : pin.ranges.length ? pin.ranges.map((r) => `file_page ${r.file_page} = ${r.page_label}`).join("; ") : `cleared: ${decisionDetail(decision!)}` }]);
      }
      if (decision) restored.push({ book, decision });
      else settle(book, pin.unpaginated ? "unpaginated" : "pinned");
    }
    // A clear is done once every copy has its decided labels back (a copy not indexed gets them when it is
    // extracted again). In this order, so an interrupted refresh leaves something the next one finishes: the
    // books' source and decision first (while the clear row stands, labelView sends no labels for the book, and
    // the next refresh does the clear again); then the row; then the anchors, which read the book's own source
    // once the row is gone (and which every refresh's reanchorAnchors brings up to date if this one stops first).
    if (isClear(pin) && !unrestored) {
      const setDecision = db.prepare("UPDATE books SET label_source = ?, label_decision = ? WHERE id = ?");
      db.transaction(() => { for (const { book, decision } of restored) setDecision.run(decision.source, JSON.stringify(storedDecision(decision)), book.id); })();
      data.prepare("DELETE FROM page_label_pins WHERE calibre_uuid = ? AND ranges = '[]' AND unpaginated = 0").run(pin.calibre_uuid);
      for (const { book, decision } of restored) settle(book, decision.source);
    }
  }
  updateLabelSources(db, data);
  return counts;
}

// --- The tools' side -----------------------------------------------------------------------------

function allPages(c: Corpus, bookId: string): PageText[] {
  return c.db.prepare("SELECT page_index, label, text FROM pages WHERE book_id = ? ORDER BY page_index").all(bookId) as PageText[];
}

export interface PageLabelsReport {
  /**
   * Where page_label comes from, as verify, quote-mcp's anchors, and cite_passage have it now
   * (src/label-source.ts): pdf (the PDF's own labels), inferred (a printed numbering read from its contents
   * and folios), file (none known: page_label in read_book and search is the file position, and none is
   * cited), pinned (a pinned numbering), or unpaginated (pinned so, or made by a converter: no printed page
   * numbers).
   */
  source: LabelSource;
  /** Unpaginated detection: tier 1 (a converter made it), 2 (a maker that makes both kinds), and which. */
  detected?: { tier: 1 | 2; producer: string | null };
  /** The source is file and the PDF may print no page numbers at all: check a page before pinning either way. */
  unpaginated_hint?: boolean;
  /**
   * The pin, if any. state: applied (in the index), pending (read_book and search show it after the next
   * refresh; verify and cite_passage use it already), or for_other_file (pinned against a file since
   * replaced, so not applied).
   */
  pin?: { ranges: LabelRange[]; unpaginated: boolean; pinned_at: string; pinned_by: string | null; state: "applied" | "pending" | "for_other_file" };
  /**
   * The printed numbering read from the book's contents and folios (with its running heads and folios, when
   * it was extracted), when it can be: cited when source is inferred, else the pin to check.
   */
  inferred?: PrintedNumbering;
  note?: string;
}

const PIN_ADVICE = "Check a page with render_page, then pin the printed numbering with pin_page_labels (file_page and page_label), or pin_page_labels unpaginated: true if the PDF prints no page numbers (one converted from an e-book or a web page), so its quotes are cited by chapter.";

function labelsReport(c: Corpus, book: BookRow, pages: PageText[], numbering: PrintedNumbering | null): PageLabelsReport {
  const pin = pageLabelPin(c.data, book.uuid);
  // What the label decision found reading the PDF with its margins, over what the index's text alone gives.
  const stored = readStoredDecision(book.label_decision);
  if (stored) numbering = stored.inferred;
  const inferred = numbering ? { inferred: numbering } : {};
  const { source } = labelView(c.db, c.data, book);
  if (pin && !isClear(pin)) {
    const pinInfo = (state: "applied" | "pending" | "for_other_file") => ({ pin: { ranges: pin.ranges, unpaginated: pin.unpaginated, pinned_at: pin.pinned_at, pinned_by: pin.pinned_by, state } });
    if (!pinHolds(pin, book.sha256)) {
      return { source, ...pinInfo("for_other_file"), ...inferred, note: `The ${pin.unpaginated ? "unpaginated mark was" : "numbering was"} pinned for another file of this book, so it isn't applied. Check the printed numbers and pin again with pin_page_labels.` };
    }
    const wanted = pin.unpaginated ? pages.map(() => null) : pinnedLabels(pin.ranges, pages.length);
    const pending = !pages.every((p) => p.label === wanted[p.page_index]);
    const what = pin.unpaginated
      ? "Pinned as unpaginated: the PDF has no printed page numbers, so its pages have no page_label and quotes from it are cited by chapter. pin_page_labels clear: true undoes it."
      : null;
    const later = "read_book and search_corpus show it after the next refresh, within about ten minutes; verify and cite_passage use it already.";
    return { source, ...pinInfo(pending ? "pending" : "applied"), ...(what || pending ? { note: [what, pending ? later : null].filter(Boolean).join(" ") } : {}) };
  }
  if (pin) return { source, ...inferred, note: "The pin was cleared: the next refresh, within about ten minutes, decides the pages' labels again as if it had never been pinned. Until then no page_label is sent for this book." };
  if (source === "inferred") {
    return {
      source, ...inferred,
      note: "The PDF has no page-label metadata; its page_label values are the printed page numbers, inferred from the contents it prints and the page numbers on its pages (evidence in inferred), and cited as pages. No one has checked them: if a page shows another number, pin the right numbering with pin_page_labels.",
    };
  }
  if (source === "unpaginated") {
    const made = stored?.detected?.producer;
    return {
      source, ...(stored?.detected ? { detected: stored.detected } : {}),
      note: `${made ? `Made by ${made}, a converter that lays out an e-book or web page on pages of its own` : "Made by a converter"}, with no page-label metadata and no printed page numbers found: it has no printed pages to cite, so its pages have no page_label and quotes from it are cited by chapter or section. If it does print an edition's page numbers, check a page with render_page and pin them with pin_page_labels.`,
    };
  }
  if (source === "file" && stored?.unpaginated_hint) {
    const made = stored.detected?.producer;
    return {
      source, unpaginated_hint: true, ...(stored.detected ? { detected: stored.detected } : {}),
      note: `This PDF has no page-label metadata and no printed numbering was found, and ${made ? `${made}, which made it, makes PDFs both with and without an edition's page numbers` : "it doesn't say what made it"}: it may print no page numbers at all. page_label in read_book and search_corpus is the file position, and verify and cite_passage give no page to cite. ${PIN_ADVICE}`,
    };
  }
  if (source === "file") {
    if (numbering && numbering.offset !== 0) {
      const { file_page, page_label } = numbering.suggested_pin;
      const shift = numbering.offset > 0 ? `${numbering.offset} lower` : `${-numbering.offset} higher`;
      return {
        source, ...inferred,
        note: `This PDF has no page-label metadata, so page_label in read_book and search_corpus is the file position, and verify and cite_passage give no page to cite. The printed page numbers run ${shift} (file_page = printed page ${numbering.offset > 0 ? "+" : "−"} ${Math.abs(numbering.offset)}; evidence in inferred). To fix every page_label and the quotes saved from this book: pin_page_labels with file_page ${file_page} and page_label "${page_label}", after checking one page with render_page.`,
      };
    }
    return {
      source, ...inferred,
      note: numbering
        ? `This PDF has no page-label metadata; page_label in read_book and search_corpus is the file position, and the printed numbers it shows seem to agree${stored ? ", on too little evidence to cite without a check" : ""}, but verify and cite_passage give no page to cite until it is pinned. ${PIN_ADVICE}`
        : `This PDF has no page-label metadata, so page_label in read_book and search_corpus is the file position, and verify and cite_passage give no page to cite. ${PIN_ADVICE}`,
    };
  }
  return { source };
}

/**
 * get_book_outline: the outline, and for a PDF, how far its text and page numbers can be trusted: text
 * quality, where page_label comes from (with the inferred printed numbering), and, when the PDF has no
 * outline, the contents the book prints, each entry with the file page its heading starts on.
 */
export function bookOutline(c: Corpus, bookId: string) {
  const base = getBookOutline(c, bookId);
  const book = getBook(c, bookId);
  if (book.reflowable) return base;
  const pages = allPages(c, book.id);
  const contents = printedContents(pages);
  const { numbering, entries } = inferNumbering(pages, contents);
  const page_labels = labelsReport(c, book, pages, numbering);
  const text_quality = textQuality(pages);
  if (base.outline.length || !entries.length) return { ...base, page_labels, text_quality };
  // With a pinned or inferred numbering in effect, a printed page names its file page directly.
  const byLabel = new Map<string, number[]>();
  if ((page_labels.pin?.state === "applied" && !page_labels.pin.unpaginated) || page_labels.source === "inferred") for (const p of pages) if (p.label) byLabel.set(p.label, [...(byLabel.get(p.label) ?? []), p.page_index + 1]);
  const printed_contents = entries.map((e) => {
    const labelled = byLabel.get(e.printed_page);
    return labelled?.length === 1 ? { ...e, file_page: labelled[0] } : e;
  });
  return {
    ...base, page_labels, text_quality, printed_contents,
    note: `This PDF has no outline, so printed_contents is read from the contents it prints (file_page ${contents.pages.map((p) => p + 1).join(", ")}): each entry's printed page, and the file_page its heading starts on (found: true) or where the printed numbering puts it. Read a section with read_book from its file_page to the next entry's; skim: true gives a page range's headings and first sentences.`,
  };
}

export interface PinPageLabelsArgs { book_id: string; file_page?: number; page_label?: string; ranges?: LabelRange[]; clear?: boolean; unpaginated?: boolean }

/**
 * pin_page_labels: records a PDF's printed page numbering, or that it has none (unpaginated), against its
 * Calibre UUID and the file it was checked on. The refresh writes it into the index and quote-mcp's anchors
 * (applyPageLabelPins); verify and cite_passage use it at once (src/label-source.ts labelView).
 */
export function pinPageLabels(c: Corpus, args: PinPageLabelsArgs, pinnedBy?: string, source: "agent" | "admin" = "agent") {
  if (c.writesPaused) throw new ToolError(c.writesPaused);
  const book = getBook(c, args.book_id);
  if (book.status !== "indexed" || !book.page_count) throw new ToolError(`${book.id} has no indexed text, so it has no pages to number.`);
  if (book.reflowable) throw new ToolError(`${book.id} is ${book.format?.toUpperCase()}: its file pages are reading locations with no printed numbers. Cite it by chapter.`);
  if (!book.uuid) throw new ToolError(`${book.id} has no Calibre UUID, so its numbering can't be pinned.`);
  const existing = pageLabelPin(c.data, book.uuid);
  const at = new Date().toISOString();
  const log = (detail: string) => recordChanges(c.data, [{ kind: "page_labels_pinned", source, book_id: book.id, calibre_uuid: book.uuid, title: book.title, detail, actor: pinnedBy ?? null }]);
  const givesNumbering = args.ranges !== undefined || args.file_page !== undefined || args.page_label !== undefined;
  if (args.unpaginated && (givesNumbering || args.clear)) throw new ToolError("unpaginated: true can't be given with ranges, file_page and page_label, or clear: true.");
  if (args.clear) {
    if (!existing || isClear(existing)) return { status: "unchanged", book_id: book.id, note: "No numbering is pinned for this book." };
    c.data.prepare("UPDATE page_label_pins SET ranges = '[]', unpaginated = 0, pinned_at = ?, pinned_by = ? WHERE calibre_uuid = ?").run(at, pinnedBy ?? null, existing.calibre_uuid);
    log("cleared");
    return { status: "cleared", book_id: book.id, note: "The next refresh (within about ten minutes) gives the pages the PDF's own labels again, and updates the quotes saved from this book. Until then no page_label is sent for it." };
  }
  const verified = () => c.data.prepare("SELECT COUNT(*) FROM anchors WHERE calibre_uuid = ? COLLATE NOCASE AND status = 'verified'").pluck().get(book.uuid) as number;
  if (args.unpaginated) {
    if (existing?.unpaginated && existing.sha256 === book.sha256) return { status: "unchanged", book_id: book.id, unpaginated: true, pinned_at: existing.pinned_at };
    c.data.prepare(`INSERT INTO page_label_pins (calibre_uuid, book_id, title, ranges, unpaginated, sha256, pinned_at, pinned_by) VALUES (?, ?, ?, '[]', 1, ?, ?, ?)
      ON CONFLICT (calibre_uuid) DO UPDATE SET book_id = excluded.book_id, title = excluded.title, ranges = excluded.ranges, unpaginated = excluded.unpaginated,
        sha256 = excluded.sha256, pinned_at = excluded.pinned_at, pinned_by = excluded.pinned_by`).run(resolveUuid(c.data, book.uuid), book.id, book.title, book.sha256, at, pinnedBy ?? null);
    log("unpaginated: no printed page numbers");
    const quotes = verified();
    return {
      status: existing && !isClear(existing) ? "replaced" : "pinned", book_id: book.id, unpaginated: true, quotes_relabelled: quotes,
      note: `Verify and cite_passage give no page for this book from now on; the next refresh, within about ten minutes, takes the page_label off every page (read_book, search_corpus), and ${quotes} quote${quotes === 1 ? "" : "s"} saved from it lose${quotes === 1 ? "s" : ""} the printed page, as anchor changes quote-mcp follows, to be cited by chapter.`,
    };
  }
  if (args.ranges && (args.file_page !== undefined || args.page_label !== undefined)) throw new ToolError("Pass ranges, or file_page with page_label, not both.");
  const ranges = args.ranges ?? (args.file_page !== undefined && args.page_label !== undefined ? [{ file_page: args.file_page, page_label: args.page_label }] : null);
  if (!ranges?.length) throw new ToolError("Pass file_page and page_label (the number printed on that page), or ranges, or unpaginated: true, or clear: true.");
  const seen = new Set<number>();
  for (const r of ranges) {
    if (!Number.isInteger(r.file_page) || r.file_page < 1 || r.file_page > book.page_count) throw new ToolError(`file_page ${r.file_page} is outside ${book.id}, which has file pages 1–${book.page_count}.`);
    if (!labelStyle(r.page_label)) throw new ToolError(`page_label "${r.page_label}" is neither an arabic number ("15") nor a roman one ("xii").`);
    if (seen.has(r.file_page)) throw new ToolError(`Two ranges start at file_page ${r.file_page}.`);
    seen.add(r.file_page);
  }
  const sorted = ranges.map((r) => ({ file_page: r.file_page, page_label: r.page_label.trim() })).sort((a, b) => a.file_page - b.file_page);
  const labels = pinnedLabels(sorted, book.page_count);
  const warnings: string[] = [];
  const repeated = [...new Set(labels.filter((l, i) => l !== null && labels.indexOf(l) !== i))];
  if (repeated.length) warnings.push(`Some labels are on more than one page (${repeated.slice(0, 5).join(", ")}), so citing by those page_labels will be refused; cite those pages by file_page.`);
  const pages = allPages(c, book.id);
  const { numbering } = inferNumbering(pages);
  if (numbering) {
    const arabic = sorted.filter((r) => labelStyle(r.page_label)!.style === "arabic");
    const disagree = arabic.filter((r) => r.file_page - Number(r.page_label) !== numbering.offset);
    if (disagree.length) warnings.push(`The book's contents and folios suggest file_page = printed page ${numbering.offset >= 0 ? "+" : "−"} ${Math.abs(numbering.offset)}, which ${disagree.map((r) => `file_page ${r.file_page} = "${r.page_label}"`).join(", ")} doesn't match. Check with render_page.`);
  }
  if (sorted[0].file_page > 1) warnings.push(`File pages 1–${sorted[0].file_page - 1} get no page_label. Pin another range for numbered front matter.`);
  const json = JSON.stringify(sorted);
  if (existing && !existing.unpaginated && JSON.stringify(existing.ranges) === json && existing.sha256 === book.sha256) {
    return { status: "unchanged", book_id: book.id, ranges: sorted, pinned_at: existing.pinned_at, warnings };
  }
  c.data.prepare(`INSERT INTO page_label_pins (calibre_uuid, book_id, title, ranges, unpaginated, sha256, pinned_at, pinned_by) VALUES (?, ?, ?, ?, 0, ?, ?, ?)
    ON CONFLICT (calibre_uuid) DO UPDATE SET book_id = excluded.book_id, title = excluded.title, ranges = excluded.ranges, unpaginated = excluded.unpaginated,
      sha256 = excluded.sha256, pinned_at = excluded.pinned_at, pinned_by = excluded.pinned_by`).run(resolveUuid(c.data, book.uuid), book.id, book.title, json, book.sha256, at, pinnedBy ?? null);
  log(sorted.map((r) => `file_page ${r.file_page} = ${r.page_label}`).join("; "));
  const anchors = c.data.prepare("SELECT start_page, end_page, page_label, end_page_label FROM anchors WHERE calibre_uuid = ? COLLATE NOCASE AND status = 'verified'")
    .all(book.uuid) as { start_page: number; end_page: number; page_label: string | null; end_page_label: string | null }[];
  const relabelled = anchors.filter((a) => labels[a.start_page] !== a.page_label || labels[a.end_page] !== a.end_page_label).length;
  const sample = [...new Set([sorted[0].file_page, ...sorted.map((r) => r.file_page), Math.min(book.page_count, sorted[0].file_page + 10), book.page_count])]
    .sort((a, b) => a - b).map((p) => ({ file_page: p, page_label: labels[p - 1] }));
  return {
    status: existing && !isClear(existing) ? "replaced" : "pinned", book_id: book.id, ranges: sorted, sample,
    quotes_relabelled: relabelled,
    note: `Verify and cite_passage use it from now on; the next refresh, within about ten minutes, applies it to every page_label (search_corpus, read_book), and ${relabelled} quote${relabelled === 1 ? "" : "s"} saved from this book get${relabelled === 1 ? "s" : ""} the new printed page, as anchor changes quote-mcp follows.`,
    warnings,
  };
}
