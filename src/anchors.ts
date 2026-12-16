import { randomUUID } from "node:crypto";
import { relocatedAnchorPlanner } from "./anchor-migration.js";
import { type DataStore, pinnedByKey, resolveUuid } from "./data.js";
import type { DB } from "./db.js";
import { type HoldingsBook, hasText, holdingsBook, holdingsBookRows } from "./holdings.js";
import { isbn13, validIsbn } from "./isbn.js";
import { type LabelSource, type LabelView, labelToSend, labelView } from "./label-source.js";
import { CONTEXT, MAX_QUOTE, type QuoteAnchor, find, joinedPageText, locate, pagesOf, suggestions } from "./quotes.js";
import { type BookRow, type Corpus, ToolError, citePassage } from "./tools.js";

/**
 * Verify and anchors for quote-mcp (docs/dev-briefs/holdings-and-quotes.md §2, shapes agreed with
 * quote-mcp). quote-mcp owns the quote; corpus-mcp checks it against the book's text (POST /api/verify),
 * keeps where it is (POST and DELETE /api/anchors), and finds it again after a rescan, numbering every
 * change so quote-mcp can follow them (GET /api/anchors/changes). An anchor's wording is kept only to
 * find it again.
 */

/** An anchor as the API sends it. Pages are 0-based indices into the stored pages: opaque to callers. */
export interface Anchor {
  calibre_uuid: string; sha256: string | null;
  start_page: number; start_offset: number; end_page: number; end_offset: number;
  /** Printed page labels: null unless label_source is printed numbering (pinned, pdf, inferred, zotero_pages). */
  page_label: string | null; end_page_label: string | null;
  /** Where the book's page labels come from (src/label-source.ts); "file" and "unpaginated" have no printed page to cite. */
  label_source: LabelSource | null;
  section: string | null;
  prefix: string; suffix: string; text: string;
  /**
   * The printed reading, when the stored text lost letters to ligatures ("This" where text has "Tis"): what
   * verify returned as text. Posted back with the anchor, it lets the anchor be found again in a file or
   * extraction whose text is clean; there the new anchor's text is the reading, and reading goes away.
   */
  reading?: string;
}

interface AnchorRow {
  quote_id: number; calibre_uuid: string; book_id: string; sha256: string | null;
  start_page: number; start_offset: number; end_page: number; end_offset: number;
  page_label: string | null; end_page_label: string | null; section_path: string | null;
  prefix: string; suffix: string; text: string; reading: string | null; status: "verified" | "orphaned"; created_at: string; updated_at: string;
  label_source: LabelSource | null;
}

type ChangeKind = "stored" | "replaced" | "reanchored" | "orphaned" | "found" | "deleted";

/** An answer for the HTTP layer: a status and a JSON body (none for 204). */
export interface ApiAnswer { status: number; body?: unknown }

const BOOK_ID = /^[^:\s]+:\d+$/;
const ZOTERO_KEY = /^zotero:((?:users|groups)\/\d+)\/([A-Za-z0-9]+)$/;

export interface AnchorOptions { excludeTags: string[]; zoteroLibrary?: string }

/**
 * The books a key names: a book id, `zotero:<library>/<key>` (the books matched to that item), a Calibre
 * UUID, or a citekey (Calibre's, then a pinned one, then a proposed one).
 */
function booksFor(c: Corpus, o: AnchorOptions, key: string): BookRow[] {
  const rows = (where: string, ...args: unknown[]) => holdingsBookRows(c, o.excludeTags, where, ...args);
  if (BOOK_ID.test(key)) return rows("id = ?", key);
  const zotero = key.match(ZOTERO_KEY);
  if (zotero) return zotero[1] === o.zoteroLibrary ? matchedTo(c, o, zotero[2]) : [];
  // A UUID trashed into its keeper, or replaced by a re-import, names the record that stands for it now.
  const byUuid = rows("uuid = ? COLLATE NOCASE", resolveUuid(c.data, key));
  if (byUuid.length) return byUuid;
  const citekey = key.toLowerCase();
  const calibre = rows("calibre_citekey = ?", citekey);
  if (calibre.length) return calibre;
  const pinned = pinnedByKey(c.data, citekey);
  if (pinned) return rows("uuid = ?", pinned.calibre_uuid);
  return rows("proposed_citekey = ?", citekey);
}

/**
 * The books matched to a Zotero item. Only a book tied to the item or to one merged into it (a link, the
 * UUID filed in Extra, or an ISBN) can be, so only those go through the full match, which decides.
 */
function matchedTo(c: Corpus, o: AnchorOptions, key: string): BookRow[] {
  const keys = new Set([key]);
  const replaces = c.data.prepare<[string], string>("SELECT replaces FROM zotero_items WHERE key = ?").pluck();
  for (const k of keys) for (const r of JSON.parse(replaces.get(k) ?? "[]") as string[]) keys.add(r);
  const list = JSON.stringify([...keys]);
  const uuids = c.data.prepare(`
    SELECT calibre_uuid FROM zotero_links WHERE zotero_key IN (SELECT value FROM json_each(?))
    UNION SELECT calibre_uuid FROM zotero_items WHERE key IN (SELECT value FROM json_each(?)) AND calibre_uuid IS NOT NULL`).pluck().all(list, list) as string[];
  const isbns = new Set(c.data.prepare("SELECT isbn FROM zotero_isbns WHERE key IN (SELECT value FROM json_each(?))").pluck().all(list) as string[]);
  const byUuid = holdingsBookRows(c, o.excludeTags, "uuid IN (SELECT value FROM json_each(?))", JSON.stringify(uuids));
  const byIsbn = isbns.size ? holdingsBookRows(c, o.excludeTags, "isbn IS NOT NULL").filter((b) => {
    const isbn = validIsbn(b.isbn!);
    return !!isbn && isbns.has(isbn13(isbn));
  }) : [];
  const candidates = [...new Map([...byUuid, ...byIsbn].map((b) => [b.id, b])).values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  return candidates.filter((b) => holdingsBook(c, b, o.zoteroLibrary).zotero?.key === key);
}

/** A book's labels as quote-mcp is sent them (src/label-source.ts), with a pin not yet in the index applied. */
const viewOf = (c: Corpus, book: BookRow): LabelView => labelView(c.db, c.data, book);

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What may come before a heading's title in its paragraph: a number, "Chapter 3:", "IV." and the like. */
const NUMBERING = /^\s*(?:(?:chapter|part|section|book)\s+)?(?:\d+|[ivxlcdm]+)?\s*[.:)\-–—]?\s*$/i;

/**
 * Where a heading's title is printed in a page's text, at or after `from`: only where it starts a paragraph,
 * after at most its numbering, since prose often names a section before or after its heading. Tried as
 * written, then without a numbering prefix ("Chapter 3: ", "IV. ") the outline has and the page may print
 * differently. Whole words only, so punctuation, case, and spacing don't matter but "Part" never matches
 * "Particle". Its paragraph's start, and where the title ends (the next search starts there, so two headings
 * with one title find two places); null when it isn't found.
 */
export function titleOffset(text: string, title: string, from: number): { start: number; end: number } | null {
  const variants = [title, title.replace(/^.*?:\s+/, ""), title.replace(/^(?:(?:chapter|part|section|book)\s+)?(?:\d+|[ivxlcdm]+)\b[.:)]?\s+/i, "")];
  for (const variant of [...new Set(variants)]) {
    const words = variant.match(/[\p{L}\p{N}]+/gu);
    if (!words) continue;
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${words.map(escapeRegExp).join("[^\\p{L}\\p{N}]+")}(?![\\p{L}\\p{N}])`, "giu");
    pattern.lastIndex = from;
    for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
      const paragraphStart = text.lastIndexOf("\n", m.index - 1) + 1;
      if (NUMBERING.test(text.slice(paragraphStart, m.index))) return { start: paragraphStart, end: m.index + m[0].length };
    }
  }
  return null;
}

/**
 * The outline path in effect at an offset on a page. A page's section_path is the deepest heading starting
 * at or before the page, so a passage before a heading that starts partway down the page (common in a
 * reading location) would get that later heading. Headings starting on this page are found in its text by
 * their titles, in outline order; a passage before one keeps the section it was in. A heading whose title
 * isn't found counts as starting where the one before it did (the top of the page for the first), as before.
 */
export function sectionAt(db: DB, bookId: string, pageIndex: number, offset: number): string | null {
  const entries = db.prepare("SELECT title, path, start_page FROM outline WHERE book_id = ? AND start_page IS NOT NULL AND start_page <= ? ORDER BY start_page, ord")
    .all(bookId, pageIndex) as { title: string; path: string; start_page: number }[];
  const onPage = entries.filter((e) => e.start_page === pageIndex);
  let current = entries.filter((e) => e.start_page < pageIndex).at(-1)?.path ?? null;
  if (!onPage.length) return current;
  const text = (db.prepare("SELECT text FROM pages WHERE book_id = ? AND page_index = ?").pluck().get(bookId, pageIndex) as string | undefined) ?? "";
  let from = 0;
  let previous = 0;
  for (const entry of onPage) {
    const at = titleOffset(text, entry.title, from);
    // Not found: where the heading before it was, as before this was looked up.
    if ((at?.start ?? previous) > offset) break;
    current = entry.path;
    if (at) {
      previous = at.start;
      from = at.end;
    }
  }
  return current;
}

/** A printed page or range ("p. 211–212"); null without printed page labels (an EPUB's locations). */
function locator(start: string | null, end: string | null): string | null {
  return start ? `p. ${start}${end && end !== start ? `–${end}` : ""}` : null;
}

function anchorOf(c: Corpus, book: BookRow, a: QuoteAnchor, view = viewOf(c, book)): Anchor {
  const onPage = c.db.prepare("SELECT 1 FROM pages WHERE book_id = ? AND page_index = ?").pluck().get(book.id, a.start_page);
  return {
    calibre_uuid: book.uuid!, sha256: book.sha256,
    start_page: a.start_page, start_offset: a.start_offset, end_page: a.end_page, end_offset: a.end_offset,
    page_label: view.label(a.start_page), end_page_label: view.label(a.end_page), label_source: view.source,
    section: onPage ? sectionAt(c.db, book.id, a.start_page, a.start_offset) : null,
    prefix: a.prefix, suffix: a.suffix, text: a.text,
    ...(a.reading && a.reading !== a.text ? { reading: a.reading } : {}),
  };
}

const fromRow = (r: AnchorRow): Anchor => ({
  calibre_uuid: r.calibre_uuid, sha256: r.sha256, start_page: r.start_page, start_offset: r.start_offset, end_page: r.end_page,
  end_offset: r.end_offset, page_label: r.page_label, end_page_label: r.end_page_label, label_source: r.label_source, section: r.section_path,
  prefix: r.prefix, suffix: r.suffix, text: r.text, ...(r.reading ? { reading: r.reading } : {}),
});

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (error: string): ApiAnswer => ({ status: 400, body: { error } });

/**
 * POST /api/verify: is this text in this book, and where? save_quote's check, without the save. `file_page`
 * (a position in the file; `page` is its deprecated name) says where to look first. Answers carry
 * `file_page`, `page_label` (the printed number), and `label_source` (where labels come from); `page` in
 * `closest` is file_page's old name. For "file" (a PDF's file positions) and "unpaginated" (EPUB, MOBI, or a
 * PDF pinned unpaginated), page_label, end_page_label, and locator are null, so a file position is never
 * cited as a printed page. A pin not yet in the index counts at once (src/label-source.ts labelView).
 */
export function verifyPassage(c: Corpus, o: AnchorOptions, body: unknown): ApiAnswer {
  if (!isObject(body)) return bad("Send { book, text, file_page? }.");
  const key = typeof body.book === "string" ? body.book.trim() : "";
  const wanted = typeof body.text === "string" ? body.text.trim() : "";
  if (!key) return bad("Send the book: a book id, citekey, Calibre UUID, or zotero:<library>/<key>.");
  if (!wanted) return bad("Send the text to verify.");
  if (wanted.length > MAX_QUOTE) return bad(`Quotes are limited to ${MAX_QUOTE} characters; this one has ${wanted.length}.`);
  const hint = (name: string) => body[name] === undefined || body[name] === null ? undefined : body[name];
  for (const name of ["file_page", "page"]) {
    const v = hint(name);
    if (v !== undefined && !(Number.isInteger(v) && (v as number) >= 1)) return bad(`${name} is a position in the file, from 1.`);
  }
  if (hint("file_page") !== undefined && hint("page") !== undefined && hint("file_page") !== hint("page")) {
    return bad("file_page and page disagree. page is the deprecated name for file_page; send file_page only.");
  }
  const filePage = (hint("file_page") ?? hint("page")) as number | undefined;
  const page = filePage === undefined ? undefined : filePage - 1;

  let books = booksFor(c, o, key);
  if (!books.length) return { status: 404, body: { error: "no-book" } };
  // Of two copies, the one with text is the one to check.
  if (books.length > 1 && books.filter(hasText).length === 1) books = books.filter(hasText);
  if (books.length > 1) return { status: 409, body: { error: "ambiguous", books: books.map((b) => holdingsBook(c, b, o.zoteroLibrary)) } };
  const book = books[0];
  const named: HoldingsBook = holdingsBook(c, book, o.zoteroLibrary);
  if (book.status !== "indexed" || !book.uuid) return { status: 404, body: { error: "no-text", book: named } };

  const found = find(c.db, book, page, wanted, { ligatures: true });
  if (!found) {
    // A book with too little text to judge by can't say the passage isn't there.
    if (!hasText(book)) return { status: 404, body: { error: "no-text", book: named } };
    const view = viewOf(c, book);
    const section = c.db.prepare<[string, number], string | null>("SELECT section_path FROM pages WHERE book_id = ? AND page_index = ?").pluck();
    const closest = suggestions(c, book, wanted).map((s) => {
      const label = view.label(s.page - 1);
      return {
        file_page: s.page, page_label: label, label_source: view.source, section: section.get(book.id, s.page - 1) ?? null,
        locator: locator(label, null), snippet: s.snippet, page: s.page,
      };
    });
    return { status: 200, body: { match: false, closest, book: named } };
  }
  const anchor = anchorOf(c, book, found);
  // Where the book's PDF text lost letters to ligatures, the quote's letters fill them back in: text is that
  // restored reading, and anchor.text stays the stored wording, which storing the anchor checks.
  const text = found.reading ?? anchor.text;
  const restored = found.reading ? {
    restored: {
      kind: "dropped-ligatures", letters: found.restored, stored_text: anchor.text,
      note: "The book's PDF text drops letters set as ligatures (\"Te\" for \"The\", \"afer\" for \"after\"). text is the book's wording with them put back from the quote; stored_text is the extracted text as it is.",
    },
  } : {};
  return {
    status: 200,
    body: {
      match: true, exact: wanted === text, text, ...restored, locator: locator(anchor.page_label, anchor.end_page_label),
      file_page: anchor.start_page + 1, end_file_page: anchor.end_page + 1, page_label: anchor.page_label, end_page_label: anchor.end_page_label,
      label_source: anchor.label_source, section: anchor.section, anchor, book: named,
    },
  };
}

/** The anchor log's id: it changes only when the numbering starts again (a new data store). */
function logId(data: DataStore): string {
  const id = data.prepare("SELECT value FROM meta WHERE key = 'anchor_log'").pluck().get() as string | undefined;
  if (id) return id;
  const fresh = randomUUID();
  data.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('anchor_log', ?)").run(fresh);
  return data.prepare("SELECT value FROM meta WHERE key = 'anchor_log'").pluck().get() as string;
}

export function recordChange(data: DataStore, quoteId: number, kind: ChangeKind, status: string | null, anchor: Anchor | null, at: string): void {
  logId(data);
  data.prepare("INSERT INTO anchor_changes (quote_id, kind, status, anchor, at) VALUES (?, ?, ?, ?, ?)")
    .run(quoteId, kind, status, anchor ? JSON.stringify(anchor) : null, at);
}

function writeAnchor(data: DataStore, quoteId: number, book: BookRow, a: Anchor, status: "verified" | "orphaned", at: string): void {
  data.prepare(`
    INSERT INTO anchors (quote_id, calibre_uuid, book_id, sha256, start_page, start_offset, end_page, end_offset, page_label, end_page_label,
      label_source, section_path, prefix, suffix, text, reading, status, created_at, updated_at)
    VALUES (@quote_id, @calibre_uuid, @book_id, @sha256, @start_page, @start_offset, @end_page, @end_offset, @page_label, @end_page_label,
      @label_source, @section, @prefix, @suffix, @text, @reading, @status, @at, @at)
    ON CONFLICT (quote_id) DO UPDATE SET calibre_uuid = excluded.calibre_uuid, book_id = excluded.book_id, sha256 = excluded.sha256,
      start_page = excluded.start_page, start_offset = excluded.start_offset, end_page = excluded.end_page, end_offset = excluded.end_offset,
      page_label = excluded.page_label, end_page_label = excluded.end_page_label, label_source = excluded.label_source, section_path = excluded.section_path,
      prefix = excluded.prefix, suffix = excluded.suffix, text = excluded.text, reading = excluded.reading, status = excluded.status,
      updated_at = excluded.updated_at`)
    .run({ quote_id: quoteId, book_id: book.id, ...a, reading: a.reading ?? null, status, at });
}

const sameAnchor = (a: Anchor, b: Anchor) => [...new Set([...Object.keys(a), ...Object.keys(b)])].every((k) => a[k as keyof Anchor] === b[k as keyof Anchor]);

/**
 * POST /api/anchors: stores the anchor a verify returned, for a quote-mcp quote. It is checked against the
 * book first: the same file, and the same wording at those offsets. Storing the same anchor again is a no-op.
 */
export function storeAnchor(c: Corpus, o: AnchorOptions, body: unknown): ApiAnswer {
  if (!isObject(body) || !isObject(body.anchor)) return bad("Send { quote_id, anchor }.");
  const quoteId = body.quote_id;
  if (!Number.isSafeInteger(quoteId) || (quoteId as number) < 1) return bad("quote_id is quote-mcp's id, a positive integer.");
  const a = body.anchor;
  const int = (k: string) => Number.isSafeInteger(a[k]) && (a[k] as number) >= 0;
  if (typeof a.calibre_uuid !== "string" || typeof a.text !== "string" || !a.text || !["start_page", "start_offset", "end_page", "end_offset"].every(int)
    || (a.end_page as number) < (a.start_page as number)) {
    return bad("The anchor is malformed: post it back as /api/verify returned it.");
  }
  // As verify sees books: never one with an excluded tag, even before the next scan drops it.
  // An anchor made on a record since merged into another names the keeper's file wrongly: it is found (not
  // "no-book") and then answered as stale below, so the caller verifies again.
  const [book] = holdingsBookRows(c, o.excludeTags, "uuid = ? AND status = 'indexed'", resolveUuid(c.data, a.calibre_uuid));
  if (!book) return { status: 404, body: { error: "no-book" } };
  const stale: ApiAnswer = { status: 409, body: { error: "stale-anchor" } };
  if (a.sha256 !== book.sha256) return stale;
  // The wording at those offsets, assembled as locate() assembles it; the context is the book's, not the caller's.
  const [from, to, start, end] = [a.start_page, a.end_page, a.start_offset, a.end_offset] as number[];
  const pages = pagesOf(c.db, book.id, from, to);
  if (pages.length !== to - from + 1 || start > pages[0].text.length || end > pages[pages.length - 1].text.length) return stale;
  const text = joinedPageText(pages, start, end).trim();
  if (text !== a.text) return stale;
  // A reading must be the text with lost ligature letters put back, as verify gives it, and nothing else.
  let reading: string | undefined;
  if (a.reading !== undefined && a.reading !== null && a.reading !== text) {
    if (typeof a.reading !== "string" || a.reading.length > MAX_QUOTE) return bad("The anchor's reading is malformed: post the anchor back as /api/verify returned it.");
    const restored = locate([{ page_index: 0, label: null, section_path: null, text }], a.reading, { ligatures: true });
    if (!restored?.reading || restored.text !== text) return bad("The anchor's reading isn't its text with ligature letters restored: post the anchor back as /api/verify returned it.");
    reading = a.reading;
  }
  const again: QuoteAnchor = {
    start_page: from, start_offset: start, end_page: to, end_offset: end, text,
    prefix: pages[0].text.slice(Math.max(0, start - CONTEXT), start), suffix: pages[pages.length - 1].text.slice(end, end + CONTEXT),
    ...(reading ? { reading } : {}),
  };

  const anchor = anchorOf(c, book, again);
  const id = quoteId as number;
  const existing = c.data.prepare("SELECT * FROM anchors WHERE quote_id = ?").get(id) as AnchorRow | undefined;
  const answer = { quote_id: id, status: "verified", anchor };
  if (existing && existing.status === "verified" && sameAnchor(fromRow(existing), anchor)) return { status: 200, body: answer };
  const at = new Date().toISOString();
  c.data.transaction(() => {
    writeAnchor(c.data, id, book, anchor, "verified", at);
    recordChange(c.data, id, existing ? "replaced" : "stored", "verified", anchor, at);
  })();
  return existing ? { status: 200, body: { ...answer, replaced: true } } : { status: 201, body: answer };
}

/** DELETE /api/anchors/<quote_id>: the quote was deleted or moved off this book. */
export function deleteAnchor(c: Corpus, quoteId: number): ApiAnswer {
  const at = new Date().toISOString();
  const deleted = c.data.transaction(() => {
    if (!c.data.prepare("DELETE FROM anchors WHERE quote_id = ?").run(quoteId).changes) return false;
    recordChange(c.data, quoteId, "deleted", null, null, at);
    return true;
  })();
  return deleted ? { status: 204 } : { status: 404, body: { error: "no-anchor" } };
}

/** GET /api/anchors/changes?since=N: changes after N, oldest first, a page at a time. */
export function anchorChanges(c: Corpus, since: string | null, limit = 500): ApiAnswer {
  const after = since === null || since === "" ? 0 : Number(since);
  if (!Number.isSafeInteger(after) || after < 0) return bad("since is a change number from 0.");
  const log = logId(c.data);
  const rows = c.data.prepare("SELECT * FROM anchor_changes WHERE seq > ? ORDER BY seq LIMIT ?").all(after, limit) as
    { seq: number; quote_id: number; kind: ChangeKind; status: string | null; anchor: string | null; at: string }[];
  const last = rows.length ? rows[rows.length - 1].seq : ((c.data.prepare("SELECT MAX(seq) FROM anchor_changes").pluck().get() as number | null) ?? 0);
  return {
    status: 200,
    body: { log, changes: rows.map((r) => ({ ...r, anchor: r.anchor ? (JSON.parse(r.anchor) as Anchor) : null })), last },
  };
}

/**
 * An anchor whose book file is unchanged keeps its place; its page labels, label_source, and section are
 * brought up to date (a pin, a label source decided since, an anchor stored before sectionAt). A verified
 * one that changed is a reanchored change quote-mcp follows. An orphaned one takes its book's label_source
 * and loses labels that aren't printed numbering, quietly: the feed announces an orphan only once.
 * Whether it changed.
 */
function refreshInPlace(c: Corpus, book: BookRow, r: AnchorRow, view: LabelView): boolean {
  return refreshed(c, book, r, view) !== null;
}

/** refreshInPlace's work: the anchor as it now is, or null when nothing changed. */
function refreshed(c: Corpus, book: BookRow, r: AnchorRow, view: LabelView): Anchor | null {
  const at = new Date().toISOString();
  if (r.status === "orphaned") {
    // Its pages are in the file it was last found in, so its labels stay, unless they aren't printed numbering.
    const labels = [view.source, labelToSend(r.page_label, view.source), labelToSend(r.end_page_label, view.source)] as const;
    if (labels[0] === r.label_source && labels[1] === r.page_label && labels[2] === r.end_page_label) return null;
    c.data.prepare("UPDATE anchors SET label_source = ?, page_label = ?, end_page_label = ?, updated_at = ? WHERE quote_id = ?").run(...labels, at, r.quote_id);
    return { ...fromRow(r), label_source: labels[0], page_label: labels[1], end_page_label: labels[2] };
  }
  const anchor = anchorOf(c, book, fromRow(r), view);
  if (sameAnchor(fromRow(r), anchor)) return null;
  c.data.transaction(() => {
    writeAnchor(c.data, r.quote_id, book, anchor, "verified", at);
    recordChange(c.data, r.quote_id, "reanchored", "verified", anchor, at);
  })();
  return anchor;
}

/**
 * After a page-label pin reaches the index: the anchors on that book's file take its labels and
 * label_source (refreshInPlace). The number of verified anchors changed.
 */
export function relabelAnchors(db: DB, data: DataStore, bookId: string): number {
  const c = { db, data } as Corpus;
  const book = db.prepare<[string], BookRow>("SELECT * FROM books WHERE id = ? AND status = 'indexed'").get(bookId);
  if (!book?.uuid) return 0;
  const view = labelView(db, data, book);
  const rows = data.prepare("SELECT * FROM anchors WHERE calibre_uuid = ? COLLATE NOCASE AND sha256 IS ?").all(book.uuid, book.sha256) as AnchorRow[];
  return rows.filter((r) => refreshInPlace(c, book, r, view) && r.status === "verified").length;
}

/**
 * After a scan, as reanchorQuotes does for corpus-mcp's own quotes: anchors whose book file changed are
 * found again by their wording (near the old place, then anywhere) or orphaned; an orphaned anchor is
 * tried again when its book's file changes again. An anchor whose file is unchanged is brought up to date
 * where it is (refreshInPlace). Each outcome is a change quote-mcp follows.
 */
export function reanchorAnchors(db: DB, data: DataStore): { reanchored: number; orphaned: number; found: number } {
  const c = { db, data } as Corpus;
  const byUuid = db.prepare<[string], BookRow>("SELECT * FROM books WHERE uuid = ? AND status = 'indexed' ORDER BY id");
  const views = new Map<string, LabelView>();
  const view = (book: BookRow) => views.get(book.id) ?? views.set(book.id, labelView(db, data, book)).get(book.id)!;
  const counts = { reanchored: 0, orphaned: 0, found: 0 };
  for (const r of data.prepare("SELECT * FROM anchors").all() as AnchorRow[]) {
    // An anchor left on a record since merged into another is looked for in the record that stands for it.
    const book = byUuid.get(resolveUuid(data, r.calibre_uuid));
    if (book && book.sha256 === r.sha256) {
      if (refreshInPlace(c, book, r, view(book)) && r.status === "verified") counts.reanchored++;
      continue;
    }
    if (!book && r.status === "orphaned") continue;
    // Its own pages first, so words the book repeats keep the place they had; then nearby, then anywhere. The
    // stored wording first; then, for a quote whose text had lost ligature letters, its printed reading, which a
    // clean file or extraction has: found that way, the new text is the reading, and the reading is dropped.
    const search = (needle: string) => book
      ? [[r.start_page, r.end_page], [r.start_page - 10, r.end_page + 10], [0, book.page_count ?? 0]]
        .reduce<QuoteAnchor | null>((found, [from, to]) => found ?? locate(pagesOf(db, book.id, from, to), needle), null)
      : null;
    const byText = search(r.text);
    const hit = byText ? { ...byText, ...(r.reading ? { reading: r.reading } : {}) } : r.reading ? search(r.reading) : null;
    const at = new Date().toISOString();
    data.transaction(() => {
      if (hit && book) {
        const anchor = anchorOf(c, book, hit, view(book));
        writeAnchor(data, r.quote_id, book, anchor, "verified", at);
        const kind = r.status === "orphaned" ? "found" : "reanchored";
        recordChange(data, r.quote_id, kind, "verified", anchor, at);
        counts[kind]++;
      } else {
        // Remember which file it failed against, so the next scan doesn't search the same file again; with no
        // book, none, so the book coming back (even with the same file) is searched.
        data.prepare("UPDATE anchors SET status = 'orphaned', sha256 = ?, updated_at = ? WHERE quote_id = ?").run(book?.sha256 ?? null, at, r.quote_id);
        // It keeps its last place (the file it was last found in, sha256 included), with the label_source of the
        // file it was looked for in, and no labels that file's source doesn't print; the event says the same.
        const last = (book && refreshed(c, book, { ...r, status: "orphaned", sha256: book.sha256 }, view(book))) || null;
        if (r.status !== "orphaned") {
          recordChange(data, r.quote_id, "orphaned", "orphaned", last ? { ...last, sha256: r.sha256 } : fromRow(r), at);
          counts.orphaned++;
        }
      }
    })();
  }
  return counts;
}

export interface AnchorMovePlan {
  /** Verified anchors whose wording occurs exactly once in the keeper's text, with where. */
  moves: { quote_id: number; anchor: QuoteAnchor }[];
  /** Verified anchors that cannot be placed without a person: wording-not-found, ambiguous-wording, and the like. */
  review: { quote_id: number; reason: string; text: string }[];
  /** Anchors already orphaned: they move as they are, and the next scan looks for them in the keeper. */
  orphaned: number[];
}

/**
 * Where a duplicate's anchors would go in its keeper's text. An anchor moves only when its wording is
 * intact in the duplicate and occurs exactly once in the keeper (relocatedAnchorPlanner); repeated or
 * missing wording is for a person, never a guess.
 */
export function planAnchorMoves(c: Corpus, fromUuid: string, keeper: BookRow): AnchorMovePlan {
  const rows = c.data.prepare("SELECT * FROM anchors WHERE calibre_uuid = ? ORDER BY quote_id").all(fromUuid) as AnchorRow[];
  const plan: AnchorMovePlan = { moves: [], review: [], orphaned: [] };
  if (!rows.length) return plan;
  const from = c.db.prepare<[string], BookRow>("SELECT * FROM books WHERE uuid = ? AND status = 'indexed'").get(fromUuid);
  const all = (b: BookRow | undefined) => b && b.status === "indexed" ? pagesOf(c.db, b.id, 0, Math.max(0, (b.page_count ?? 1) - 1)) : [];
  let planner: ReturnType<typeof relocatedAnchorPlanner> | undefined;
  for (const r of rows) {
    if (r.status === "orphaned") { plan.orphaned.push(r.quote_id); continue; }
    if (!from || keeper.status !== "indexed") { plan.review.push({ quote_id: r.quote_id, reason: from ? "keeper-not-indexed" : "duplicate-not-indexed", text: r.text }); continue; }
    planner ??= relocatedAnchorPlanner(all(from), all(keeper));
    const result = planner({ start_page: r.start_page, start_offset: r.start_offset, end_page: r.end_page, end_offset: r.end_offset, text: r.text, prefix: r.prefix, suffix: r.suffix,
      ...(r.reading ? { reading: r.reading } : {}) });
    if (result.status === "review") plan.review.push({ quote_id: r.quote_id, reason: result.reason, text: r.text });
    else plan.moves.push({ quote_id: r.quote_id, anchor: result.anchor });
  }
  return plan;
}

/**
 * After Calibre trashed a duplicate: its anchors move to the keeper, each a change quote-mcp follows. A
 * planned move is written verified at its new place. One that can no longer be placed (the preview blocks
 * these, so only if a text changed since) and one already orphaned go to the keeper orphaned, so the next
 * scan looks for them there and nothing is dropped.
 */
export function moveAnchors(c: Corpus, fromUuid: string, keeper: BookRow): { moved: number; orphaned: number } {
  const plan = planAnchorMoves(c, fromUuid, keeper);
  const counts = { moved: 0, orphaned: 0 };
  const at = new Date().toISOString();
  const row = c.data.prepare<[number], AnchorRow>("SELECT * FROM anchors WHERE quote_id = ?");
  c.data.transaction(() => {
    for (const m of plan.moves) {
      const anchor = anchorOf(c, keeper, m.anchor);
      writeAnchor(c.data, m.quote_id, keeper, anchor, "verified", at);
      recordChange(c.data, m.quote_id, "reanchored", "verified", anchor, at);
      counts.moved++;
    }
    for (const id of [...plan.review.map((r) => r.quote_id), ...plan.orphaned]) {
      const r = row.get(id)!;
      // sha256 null: not yet searched for in the keeper's file, so the next scan tries.
      c.data.prepare("UPDATE anchors SET calibre_uuid = ?, book_id = ?, sha256 = NULL, status = 'orphaned', updated_at = ? WHERE quote_id = ?")
        .run(keeper.uuid, keeper.id, at, id);
      if (r.status !== "orphaned") recordChange(c.data, id, "orphaned", "orphaned", fromRow(r), at);
      counts.orphaned++;
    }
  })();
  return counts;
}

/**
 * GET /api/csl?book=<book id, Calibre UUID, or citekey>: the book's CSL JSON item as cite_passage gives it,
 * without a locator, for building a bibliography elsewhere (iasp-mcp, for books not filed in Zotero). Its
 * "id" is the book's citekey (Calibre's, else the pinned one), else the proposed one when Calibre's metadata
 * blocks nothing, else calibre:<uuid>. Books with an excluded tag are unknown here, as in the holdings feed.
 */
export function cslAnswer(c: Corpus, o: AnchorOptions, key: string | null): ApiAnswer {
  const wanted = key?.trim() ?? "";
  if (!wanted) return bad("Send ?book=: a book id (main:184), Calibre UUID, or citekey.");
  const books = booksFor(c, o, wanted);
  if (!books.length) return { status: 404, body: { error: "no-book" } };
  // Copies of one book (the same UUID in two libraries) give the same item.
  if (new Set(books.map((b) => b.uuid ?? b.id)).size > 1) {
    return { status: 409, body: { error: "ambiguous", books: books.map((b) => holdingsBook(c, b, o.zoteroLibrary)) } };
  }
  try {
    const cite = citePassage(c, { book_id: books[0].id });
    const warnings = [...cite.warnings];
    if (!cite.citekey && !cite.csl["citation-key"]) warnings.push(`The book has no citekey yet, so the item's id is "${cite.csl.id}".`);
    return { status: 200, body: { item: cite.csl, warnings } };
  } catch (error) {
    if (error instanceof ToolError) return bad(error.message);
    throw error;
  }
}
