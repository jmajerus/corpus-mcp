import { type BookRow, ToolError } from "./tools.js";
import type { PublicSite, QuotePublic, ReaderAdjustRequest } from "@jmajerus/reader";
import { type DataStore, aliasesOf } from "./data.js";

/**
 * quote-mcp, where quotes are kept (docs/dev-briefs/holdings-and-quotes.md §3.4). The reader shows a book's
 * quotes from it and saves new ones to it, through its LAN-only /api/corpus/quotes. A browser that came
 * through the tunnel can't reach those routes, so this server calls them for the page.
 */

/** A quote as the reader highlights it: pages 1-based, offsets into the stored page text. */
export interface ReaderQuote {
  id: number; start_page: number; start_offset: number; end_page: number; end_offset: number;
  comment: string | null; tags: string[]; flags: string[]; admin_path: string;
  /** Whether quote-mcp's public site shows it; absent when quote-mcp doesn't say. */
  public?: QuotePublic;
  /** Why its ends can't be moved, when they can't. */
  not_adjustable?: string;
}

interface QuoteMcpQuote {
  id: number; comment: string | null; tags: string[]; flags: string[]; admin_path: string; public?: QuotePublic; not_adjustable?: string | null;
  anchor: { sha256: string | null; start_page: number; start_offset: number; end_page: number; end_offset: number; text?: string } | null;
}

export class QuoteMcpError extends Error {}

async function call(base: string, method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  let res: Response;
  try {
    res = await fetch(base + path, {
      method, signal: AbortSignal.timeout(15_000),
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
  } catch (error) {
    throw new QuoteMcpError(`quote-mcp can't be reached (${(error as Error).message}).`);
  }
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

/** Every quote quote-mcp has checked against the book, by id, and how much its public site shows. */
async function bookQuotes(base: string, book: BookRow, data?: DataStore): Promise<{ byId: Map<number, QuoteMcpQuote>; site?: PublicSite }> {
  // quote-mcp lists a quote under the UUID it was checked against: this record's, and those merged into it.
  const keys = [book.uuid ?? book.id, ...(data && book.uuid ? aliasesOf(data, book.uuid) : [])];
  const byId = new Map<number, QuoteMcpQuote>();
  let site: PublicSite | undefined;
  for (const key of keys) {
    const r = await call(base, "GET", `/api/corpus/quotes?book=${encodeURIComponent(key)}`);
    if (r.status !== 200) throw new QuoteMcpError(`quote-mcp answered ${r.status} for this book's quotes.`);
    if (["quotes", "catalogue", "none"].includes(r.body.public_site as string)) site = r.body.public_site as PublicSite;
    for (const q of r.body.quotes as QuoteMcpQuote[]) if (!byId.has(q.id)) byId.set(q.id, q);
  }
  return { byId, site };
}

/**
 * The book's quotes on stored pages from–to (0-based): those whose anchor is on this file of the book. One
 * anchored on an earlier file (its sha differs) has offsets that no longer fit, so it isn't highlighted.
 * tags are those on all the book's quotes, for the save bar's suggestions.
 */
export async function readerQuotes(base: string, book: BookRow, from: number, to: number, data?: DataStore): Promise<{ quotes: ReaderQuote[]; tags: string[]; public_site?: PublicSite }> {
  const { byId, site } = await bookQuotes(base, book, data);
  const all = [...byId.values()];
  const tags = [...new Set(all.flatMap((q) => q.tags))].sort((a, b) => a.localeCompare(b));
  const sourceStructured = book.format === "epub" && (book.extractor_version ?? 1) >= 2;
  const quotes = all
    .filter((q) => {
      if (!q.anchor || q.flags.includes("anchor_lost") || q.anchor.sha256 !== book.sha256 || q.anchor.start_page > to || q.anchor.end_page < from) return false;
      // Re-extraction can change offsets without changing the file hash. Until quote-mcp consumes
      // the migration or rollback feed, known local anchors are authoritative even on legacy pages.
      const current = data?.prepare("SELECT * FROM anchors WHERE quote_id = ? AND calibre_uuid = ?")
        .get(q.id, book.uuid) as (NonNullable<QuoteMcpQuote["anchor"]> & { status: string }) | undefined;
      if (!current) return !sourceStructured;
      return current.status === "verified" && (["sha256", "start_page", "start_offset", "end_page", "end_offset"] as const)
        .every((key) => current[key] === q.anchor![key]) && (q.anchor.text === undefined || current.text === q.anchor.text);
    })
    .map(({ id, anchor: a, comment, tags, flags, admin_path, public: pub, not_adjustable }) => ({
      id, start_page: a!.start_page + 1, start_offset: a!.start_offset, end_page: a!.end_page + 1, end_offset: a!.end_offset,
      comment, tags, flags, admin_path, ...(pub && typeof pub.shown === "boolean" ? { public: pub } : {}), ...(not_adjustable ? { not_adjustable } : {}),
    }));
  return { quotes, tags, ...(site ? { public_site: site } : {}) };
}

export interface ReaderSave { text: string; page?: number; comment?: string; tags?: string[]; request_id?: string }

/**
 * Saves the reader's selection with quote-mcp's add_quote, recorded as the person saving it. The answer is
 * what the page shows: saved (or already saved) with the quote, or not saved with a reason and the closest
 * passages.
 */
export async function saveReaderQuote(base: string, book: BookRow, save: ReaderSave, by: string) {
  return readerAnswer(await call(base, "POST", "/api/corpus/quotes", { work: book.uuid ?? book.id, ...save, by }));
}

/**
 * Moves the ends of one of the book's quotes to where the reader's handles were dragged, as the person moving them.
 * quote-mcp goes by the quote's number alone, so a quote of another book is refused here.
 */
export async function adjustReaderQuote(base: string, book: BookRow, quote: number, adjust: ReaderAdjustRequest, by: string, data: DataStore) {
  if (!(await bookQuotes(base, book, data)).byId.has(quote)) throw new ToolError(`Quote ${quote} isn't one of ${book.id}'s quotes.`);
  return readerAnswer(await call(base, "POST", `/api/corpus/quotes/${quote}/adjust`, { ...adjust, by }));
}

/** quote-mcp's answer to a save or an adjustment, as the page shows it. */
function readerAnswer(r: { status: number; body: Record<string, unknown> }) {
  const b = r.body;
  if (r.status === 200 && b.saved === true) return { saved: true, quote: b.quote, warnings: (b.warnings as string[] | undefined) ?? [] };
  if (r.status === 201) return { saved: true, quote: b.quote, warnings: (b.warnings as string[] | undefined) ?? [] };
  if (r.status === 200) return { saved: false, already: true, reason: (b.reason as string | undefined) ?? "Already saved.", quote: b.quote };
  if (r.status === 422) return { saved: false, reason: (b.message as string | undefined) ?? "Not found in the book.", closest: (b.closest as unknown[] | undefined) ?? [] };
  if (r.status === 502) throw new QuoteMcpError("quote-mcp couldn't check the passage against this book.");
  throw new QuoteMcpError(`quote-mcp answered ${r.status}${typeof b.error === "string" ? ` (${b.error})` : ""}.`);
}

/**
 * How many quotes quote-mcp keeps for a book: under its Calibre UUID and the UUIDs merged into it, which quote-mcp
 * still lists them under. Fails closed when quote-mcp cannot be asked.
 */
export async function bookQuoteCount(base: string, uuid: string, data: DataStore): Promise<number> {
  const ids = new Set<number>();
  for (const key of [uuid, ...aliasesOf(data, uuid)]) {
    const r = await call(base, "GET", `/api/corpus/quotes?book=${encodeURIComponent(key)}`);
    if (r.status !== 200 || !Array.isArray(r.body.quotes)) throw new QuoteMcpError("Could not ask quote-mcp whether the record has quotes. Try again.");
    for (const q of r.body.quotes as { id: number }[]) ids.add(q.id);
  }
  return ids.size;
}

/**
 * Before a duplicate is trashed: every quote quote-mcp has checked against it can follow it to the keeper.
 * A quote with no anchor needs nothing here (its book resolves to the keeper through book_aliases). One
 * quote-mcp has an anchor for must have its anchor here too, since that is what gets re-anchored; without
 * it the quote would silently lose its place. Fails closed when quote-mcp cannot be asked.
 */
export async function assertBookQuotesMovable(base: string, uuid: string, data: DataStore): Promise<void> {
  const r = await call(base, "GET", `/api/corpus/quotes?book=${encodeURIComponent(uuid)}`);
  if (r.status !== 200 || !Array.isArray(r.body.quotes)) throw new QuoteMcpError("Could not verify quote-mcp references. Try again before trashing a duplicate.");
  const here = new Set(data.prepare("SELECT quote_id FROM anchors WHERE calibre_uuid = ?").pluck().all(uuid) as number[]);
  const missing = (r.body.quotes as { id: number; anchor: unknown }[]).filter((q) => q.anchor && !here.has(q.id)).map((q) => q.id);
  if (missing.length) throw new QuoteMcpError(`The duplicate has quotes in quote-mcp whose anchors are not kept here (quote ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", …" : ""}). Verify them again in quote-mcp first.`);
}
