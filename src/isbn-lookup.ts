/**
 * Book metadata by ISBN, for staged files that don't carry their own authors, year or title: Crossref
 * first (it tells authors from editors, and covers the academic publishers whose ebooks most often lack
 * creators), then Open Library. Results, including "not found", are kept in data.db so a file staged again
 * doesn't ask again.
 */
import type { DataStore } from "./data.js";
import { isbn13, validIsbn } from "./isbn.js";

export interface IsbnRecord {
  isbn: string;
  source: "crossref" | "openlibrary";
  title: string | null;
  authors: string[];
  editors: string[];
  year: number | null;
  publisher: string | null;
  /** Set when one of the sources couldn't be asked: this is what the other said, and both are asked again later. */
  incomplete?: string;
}

/** Swappable for tests. */
export const isbnNet: { fetch: typeof fetch } = { fetch: (...args) => fetch(...args) };

const HEADERS = { "User-Agent": "corpus-mcp/1.0 (book catalogue; ISBN lookup)", Accept: "application/json" };
const TIMEOUT_MS = 15_000;
/** A failed request (the network, a server error) is tried again after this long. */
const ERROR_RETRY_MS = 10 * 60_000;
/** An ISBN neither source knew is asked about again after this long: catalogues fill in. */
export const MISS_RETRY_MS = 30 * 24 * 3600_000;
/**
 * The least time between two requests to one host, made one at a time: Crossref allows a client without
 * a key one request a second, and Open Library asks for a few at most.
 */
export const HOST_SPACING_MS: Record<string, number> = { "api.crossref.org": 1100, "openlibrary.org": 400 };

const hostQueues = new Map<string, Promise<unknown>>();
async function limited<T>(host: string, task: () => Promise<T>): Promise<T> {
  const before = hostQueues.get(host) ?? Promise.resolve();
  const run = before.catch(() => {}).then(async () => {
    try { return await task(); } finally {
      await new Promise(resolve => setTimeout(resolve, HOST_SPACING_MS[host] ?? 500));
    }
  });
  hostQueues.set(host, run);
  try { return await run; } finally {
    if (hostQueues.get(host) === run) hostQueues.delete(host);
  }
}

async function getJson(url: string): Promise<{ status: number; body: unknown }> {
  return limited(new URL(url).host, async () => {
    const res = await isbnNet.fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status === 404) return { status: 404, body: null };
    if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}.`);
    return { status: res.status, body: await res.json() };
  });
}

const clean = (s: unknown) => typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "";
const year = (n: unknown) => Number.isInteger(n) && (n as number) >= 1001 && (n as number) <= 9999 ? n as number : null;

interface CrossrefPerson { given?: string; family?: string; name?: string }
const person = (p: CrossrefPerson) => clean(p.name) || [clean(p.given), clean(p.family)].filter(Boolean).join(" ");

/** Crossref types that are a whole book, not a chapter of one (which share the book's ISBN). */
const CROSSREF_BOOK_TYPES = new Set(["book", "monograph", "edited-book", "reference-book", "book-set"]);

export async function crossrefByIsbn(isbn: string): Promise<IsbnRecord | null> {
  const types = [...CROSSREF_BOOK_TYPES].map(t => `type:${t}`).join(",");
  const url = `https://api.crossref.org/works?filter=isbn:${isbn},${types}&rows=5&select=title,author,editor,published,issued,publisher,type,ISBN`;
  const { body } = await getJson(url);
  const items = ((body as { message?: { items?: unknown[] } } | null)?.message?.items ?? []) as {
    title?: string[]; author?: CrossrefPerson[]; editor?: CrossrefPerson[]; type?: string; publisher?: string;
    published?: { "date-parts"?: number[][] }; issued?: { "date-parts"?: number[][] };
  }[];
  const book = items.find(it => CROSSREF_BOOK_TYPES.has(it.type ?? "") && (it.author?.length || it.editor?.length)) ?? items.find(it => CROSSREF_BOOK_TYPES.has(it.type ?? ""));
  if (!book) return null;
  return {
    isbn,
    source: "crossref",
    title: clean(book.title?.[0]) || null,
    authors: (book.author ?? []).map(person).filter(Boolean),
    editors: (book.editor ?? []).map(person).filter(Boolean),
    year: year(book.published?.["date-parts"]?.[0]?.[0]) ?? year(book.issued?.["date-parts"]?.[0]?.[0]),
    publisher: clean(book.publisher) || null,
  };
}

export async function openLibraryByIsbn(isbn: string): Promise<IsbnRecord | null> {
  const { body } = await getJson(`https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`);
  const rec = (body as Record<string, {
    title?: string; subtitle?: string; authors?: { name?: string }[]; publish_date?: string; publishers?: { name?: string }[]; by_statement?: string;
  }> | null)?.[`ISBN:${isbn}`];
  if (!rec) return null;
  const names = (rec.authors ?? []).map(a => clean(a.name)).filter(Boolean);
  // Open Library has no roles, but its statement of responsibility often says "edited by".
  const edited = /\bedited\b|\beditors?\b|\(eds?\.\)/i.test(rec.by_statement ?? "");
  const y = /\b(1[0-9]{3}|20[0-9]{2})\b/.exec(rec.publish_date ?? "");
  return {
    isbn,
    source: "openlibrary",
    title: clean(rec.title) ? [clean(rec.title), clean(rec.subtitle)].filter(Boolean).join(": ") : null,
    authors: edited ? [] : names,
    editors: edited ? names : [],
    year: y ? Number(y[1]) : null,
    publisher: clean(rec.publishers?.[0]?.name) || null,
  };
}

/**
 * One record for an ISBN, from both sources: Crossref's names when it has any (it gives roles), Open
 * Library's otherwise, and each other field from whichever has it.
 */
function merge(cr: IsbnRecord | null, ol: IsbnRecord | null): IsbnRecord | null {
  if (!cr) return ol;
  if (!ol) return cr;
  const crNames = cr.authors.length || cr.editors.length;
  return {
    ...cr,
    authors: crNames ? cr.authors : ol.authors,
    editors: crNames ? cr.editors : ol.editors,
    title: cr.title ?? ol.title,
    year: cr.year ?? ol.year,
    publisher: cr.publisher ?? ol.publisher,
    source: crNames ? "crossref" : "openlibrary",
  };
}

interface CacheRow { isbn: string; result: string | null; error: string | null; looked_up_at: string }

/**
 * What the catalogues say about an ISBN: cached, or asked now. Null when neither knows it; throws when
 * a request failed (it is asked again after a while).
 */
export async function lookUpIsbn(data: DataStore, raw: string): Promise<IsbnRecord | null> {
  const valid = validIsbn(raw);
  if (!valid) return null;
  const isbn = isbn13(valid);
  const row = data.prepare("SELECT * FROM isbn_lookups WHERE isbn = ?").get(isbn) as CacheRow | undefined;
  if (row) {
    const age = Date.now() - Date.parse(row.looked_up_at);
    const kept = row.result ? JSON.parse(row.result) as IsbnRecord : null;
    if (row.error && age < ERROR_RETRY_MS) {
      if (kept) return kept;
      throw new Error(row.error);
    }
    if (!row.error && (kept || age < MISS_RETRY_MS)) return kept;
  }
  const save = data.prepare("INSERT OR REPLACE INTO isbn_lookups (isbn, result, error, looked_up_at) VALUES (?, ?, ?, ?)");
  const [cr, ol] = await Promise.allSettled([crossrefByIsbn(isbn), openLibraryByIsbn(isbn)]);
  const found = merge(cr.status === "fulfilled" ? cr.value : null, ol.status === "fulfilled" ? ol.value : null);
  const failed = [cr, ol].filter((r): r is PromiseRejectedResult => r.status === "rejected").map(r => (r.reason as Error).message).join(" ");
  if (!found && failed) {
    save.run(isbn, null, failed, new Date().toISOString());
    throw new Error(failed);
  }
  // What one source said while the other failed is kept only until the retry.
  const result = found && failed ? { ...found, incomplete: failed } : found;
  save.run(isbn, result ? JSON.stringify(result) : null, failed || null, new Date().toISOString());
  return result;
}

/** The first of these ISBNs a catalogue knows, trying at most three. */
export async function lookUpIsbns(data: DataStore, isbns: string[]): Promise<IsbnRecord | null> {
  let failure: Error | null = null;
  for (const isbn of [...new Set(isbns)].slice(0, 3)) {
    try {
      const found = await lookUpIsbn(data, isbn);
      if (found && (found.authors.length || found.editors.length || found.year || found.title)) return found;
    } catch (e) {
      failure = e as Error;
    }
  }
  if (failure) throw failure;
  return null;
}
