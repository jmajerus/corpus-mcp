/**
 * Free books for a subject the library is thin on, from two catalogues: the Open Textbook Library's college
 * textbooks (src/otl.ts) and OAPEN's academic books (src/oapen.ts). find searches them; request downloads a
 * book's PDF in the background and stages it on the Upload page, where a person previews and adds it like
 * any other file: nothing here writes to Calibre.
 *
 * OTL links to publishers' own sites, and only some lead to a PDF a program may fetch; OAPEN holds most of
 * its books' files itself. A site that refuses is left alone (the download isn't disguised as a browser),
 * and the book waits under "manual" with its links, for a person to download and hand over on
 * /admin/open-books.
 */
import Database from "better-sqlite3";
import * as mupdf from "mupdf";
import path from "node:path";
import type { Config } from "./config.js";
import { type IsbnCandidate, isbn13, ownPrintedIsbns } from "./isbn.js";
import { attribute } from "./markup.js";
import { OAPEN_HANDLE_PREFIX, type OapenBook, type OapenCatalogue, type OapenFile, languageKey, oapenBook, oapenCatalogue, oapenFiles } from "./oapen.js";
import { type OtlBook, type OtlCatalogue, matchOtl, otlCatalogue, titleKey } from "./otl.js";
import { type PublicFile, fetchPublic, publicUrl } from "./public-fetch.js";
import { type Corpus, ToolError } from "./tools.js";
import { MAX_STAGED_FILES, MAX_UPLOAD_BYTES, type StagedSource, stageUpload, stagedUploadState } from "./upload.js";

export type OpenSource = "otl" | "oapen";
export const SOURCE_NAMES: Record<OpenSource, string> = { otl: "Open Textbook Library", oapen: "OAPEN" };

/** A book in one of the catalogues. */
export type OpenBook = (OtlBook & { source: "otl" }) | (OapenBook & { source: "oapen" });

/** A book's id across the catalogues: "otl:1234", "oapen:87674". */
export const bookKey = (book: { source: OpenSource; id: number }) => `${book.source}:${book.id}`;

export function parseBookKey(raw: string): { source: OpenSource; id: number } | null {
  const m = /^(otl|oapen):(\d{1,12})$/.exec(raw.trim());
  return m ? { source: m[1] as OpenSource, id: Number(m[2]) } : null;
}

/** What a request's row holds. */
type StoredState = "queued" | "downloading" | "staged" | "manual" | "failed" | "dismissed";
/** What a request amounts to now: a staged file may since have been added to the library, or removed from staging. */
export type OpenBookState = StoredState | "added" | "removed";

interface RequestRow {
  book: string; title: string; authors: string; page_url: string; license: string | null; state: StoredState; detail: string | null;
  links: string; staged_id: string | null; sha256: string | null; requested_by: string | null; requested_at: string; updated_at: string;
}

export interface OpenBookRequest {
  /** Its id, as find_open_books gives it. */
  book: string; source: OpenSource; title: string; authors: string[]; page_url: string; license: string | null; state: OpenBookState; detail: string | null;
  /** Where a person can download it. */
  links: string[]; library_book: string | null; requested_by: string | null; requested_at: string; updated_at: string;
}

/** How many downloads may wait at once. */
const MAX_QUEUED = 10;
/** A PDF shorter than this may be one chapter. */
const SHORT_PDF_PAGES = 40;
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;
/** How many books that have any of a search's words are ranked to find those with most of them. */
const MOST_WORDS_POOL = 2000;

// ---------------------------------------------------------------- Searching the catalogue

const STOPWORDS = new Set("a an and are as at by for from how in into is of on or the to what with about introduction textbook textbooks book books".split(" "));

/** A search's words, without the ones every title has; all of them if that leaves none. */
export function searchWords(query: string): string[] {
  const words = [...new Set(query.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 20);
  const useful = words.filter(w => !STOPWORDS.has(w));
  return useful.length ? useful : words;
}

type Match = "all_words" | "most_words";

/**
 * Ids in a full-text index of title, subjects, authors and description, best first: those with every word,
 * then, to make up the number, those with most of them. `filter` narrows it, through a table joined to the
 * index: CROSS JOIN, so SQLite looks words up first and the other table only for the books that have them.
 */
function searchIndex(db: Database.Database, table: string, words: string[], limit: number, filter?: { join: string; where: string; params: unknown[] }): { id: number; match: Match }[] {
  const from = filter ? `${table} CROSS JOIN ${filter.join}` : table, and = filter ? ` AND ${filter.where}` : "", params = filter?.params ?? [];
  const run = (joiner: string, n: number) => (db.prepare(`SELECT ${table}.rowid FROM ${from} WHERE ${table} MATCH ?${and} ORDER BY bm25(${table}, 10, 5, 3, 1) LIMIT ?`)
    .pluck().all(words.map(w => `"${w}"`).join(joiner), ...params, n) as number[]);
  const all = run(" AND ", limit);
  let most: number[] = [];
  if (all.length < limit && words.length > 2) {
    const count = new Map<number, number>();
    const having = db.prepare(`SELECT ${table}.rowid FROM ${from} WHERE ${table} MATCH ?${and}`).pluck();
    for (const w of words) for (const id of having.all(`"${w}"`, ...params) as number[]) count.set(id, (count.get(id) ?? 0) + 1);
    const seen = new Set(all);
    most = run(" OR ", MOST_WORDS_POOL).filter(id => !seen.has(id) && count.get(id)! > words.length / 2).slice(0, limit - all.length);
  }
  return [...all.map(id => ({ id, match: "all_words" as const })), ...most.map(id => ({ id, match: "most_words" as const }))];
}

const indexes = new WeakMap<OtlCatalogue, { db: Database.Database; byId: Map<number, OtlBook> }>();

function index(catalogue: OtlCatalogue) {
  let found = indexes.get(catalogue);
  if (!found) {
    const db = new Database(":memory:");
    db.exec("CREATE VIRTUAL TABLE books USING fts5(title, subjects, authors, description, tokenize = 'porter unicode61 remove_diacritics 2')");
    const add = db.prepare("INSERT INTO books (rowid, title, subjects, authors, description) VALUES (?, ?, ?, ?, ?)");
    const byId = new Map(catalogue.books.map(b => [b.id, b]));
    db.transaction(() => { for (const b of byId.values()) add.run(b.id, b.title, (b.subjects ?? []).join(" "), b.authors.join(" "), b.description ?? ""); })();
    indexes.set(catalogue, found = { db, byId });
  }
  return found;
}

function wordsOf(query: string): string[] {
  const words = searchWords(query);
  if (!words.length) throw new ToolError("Say what subject to look for.");
  return words;
}

/** Open Textbook Library books for a subject, best first. */
export function searchCatalogue(catalogue: OtlCatalogue, query: string, limit: number): { book: OtlBook; match: Match }[] {
  const { db, byId } = index(catalogue);
  return searchIndex(db, "books", wordsOf(query), limit).map(({ id, match }) => ({ book: byId.get(id)!, match }));
}

/**
 * What makes two OAPEN records one book: the same title, in whatever script, year and first author's
 * surname. Null for a title with no letters or digits, which is never taken for another book.
 */
function sameBookKey(book: OapenBook): string | null {
  const title = book.title.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  return title ? `${title}|${book.year ?? ""}|${book.authors[0]?.split(/\s+/).at(-1)?.toLowerCase() ?? ""}` : null;
}

/**
 * OAPEN books for a subject, best first; with `language` ("English", "en", "eng"), only those in it. OAPEN
 * lists some books more than once; only the first of each is kept, and more are looked up until there are
 * `limit` different books or no more match.
 */
export function searchOapen(catalogue: OapenCatalogue, query: string, limit: number, language?: string): { book: OapenBook; match: Match }[] {
  const filter = language ? { join: "books ON books.id = books_fts.rowid", where: "instr(books.languages, ?) > 0", params: [languageKey(language)] } : undefined;
  const words = wordsOf(query);
  for (let wanted = limit + 10; ; wanted *= 2) {
    const hits = searchIndex(catalogue.db, "books_fts", words, wanted, filter);
    const seen = new Set<string>();
    const books = hits.flatMap(({ id, match }) => {
      const book = oapenBook(catalogue, id);
      const key = book && sameBookKey(book);
      if (!book || (key && seen.has(key))) return [];
      if (key) seen.add(key);
      return [{ book, match }];
    });
    if (books.length >= limit || hits.length < wanted || wanted >= MOST_WORDS_POOL) return books.slice(0, limit);
  }
}

/** The first of each list, then the second of each, and so on. */
function interleave<T>(lists: T[][]): T[] {
  const out: T[] = [];
  for (let i = 0; lists.some(l => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]);
  return out;
}

// ---------------------------------------------------------------- Finding a book's PDF

/** The last part of a host that names its owner: "books.open.tudelft.nl" is "tudelft.nl", "x.unsw.edu.au" is "unsw.edu.au". */
function site(host: string): string {
  const parts = host.toLowerCase().split(".");
  return parts.slice(parts.length > 2 && /^(?:ac|co|com|edu|gov|net|org)$/.test(parts.at(-2)!) ? -3 : -2).join(".");
}

/**
 * The PDFs a book's web page offers: the one its metadata names for citation indexes, else a Pressbooks
 * book's export, else the PDFs linked on the same site (a link elsewhere is usually not the book), else the
 * files of an Open Monograph Press page, else the file a download page forwards to. More than one means chapters or volumes, which a person has to choose from.
 */
export function pagePdfs(html: string, pageUrl: URL): URL[] {
  const tags = (name: string) => [...html.matchAll(new RegExp(`<${name}\\b[^>]*>`, "gi"))].map(m => m[0]);
  const unique = (raw: (string | null | undefined)[]) =>
    [...new Map(raw.filter((r): r is string => !!r).map(r => publicUrl(r, pageUrl)).filter((u): u is URL => !!u).map(u => [u.href, u])).values()];
  const metas = tags("meta");
  const cited = unique(metas.filter(t => /^(?:bepress_)?citation_pdf_url$/i.test(attribute(t, "name") ?? "")).map(t => attribute(t, "content")));
  if (cited.length) return cited;
  const links = unique(tags("a").map(t => attribute(t, "href")));
  for (const type of ["pdf", "print_pdf"]) {
    const exported = links.find(u => u.pathname.endsWith("/open/download") && u.searchParams.get("type") === type);
    if (exported) return [exported];
  }
  const own = links.filter(u => site(u.hostname) === site(pageUrl.hostname) && /\.pdf$/i.test(u.pathname)
    // A LibreTexts page's own PDF is that one page, printed.
    && !u.pathname.startsWith("/@api/deki/pages/"));
  if (own.length) return own;
  // Open Monograph Press shows a file at /catalog/view/… in a reader, and serves it at /catalog/download/….
  const views = links.filter(u => site(u.hostname) === site(pageUrl.hostname) && /\/catalog\/(?:view|download)\/\d+\/\d+\/\d+$/.test(u.pathname));
  if (views.length) return unique(views.map(u => u.href.replace("/catalog/view/", "/catalog/download/")));
  const forwards = metas.filter(t => /^refresh$/i.test(attribute(t, "http-equiv") ?? "")).map(t => /url\s*=\s*['"]?([^'"]+)/i.exec(attribute(t, "content") ?? "")?.[1]);
  return unique(forwards).filter(u => site(u.hostname) === site(pageUrl.hostname) && u.href !== pageUrl.href);
}

/** Where the file behind a link is, for sites whose pages don't say: OpenStax, GitHub, Google Drive. */
async function directUrl(url: URL, signal: AbortSignal): Promise<URL> {
  const slug = url.hostname === "openstax.org" ? /^\/details\/books\/([a-z0-9-]+)\/?$/.exec(url.pathname)?.[1] : undefined;
  if (slug) {
    const api = new URL("https://openstax.org/apps/cms/api/v2/pages/?type=books.Book&fields=high_resolution_pdf_url");
    api.searchParams.set("slug", slug);
    const pdf = await openstaxPdf(api, signal);
    if (pdf) return pdf;
  }
  if (url.hostname === "github.com" && /^\/[^/]+\/[^/]+\/blob\/.+\.pdf$/i.test(url.pathname)) return new URL(url.pathname.replace("/blob/", "/raw/"), url);
  const drive = url.hostname === "drive.google.com" ? /^\/file\/d\/([\w-]+)/.exec(url.pathname)?.[1] : undefined;
  return drive ? new URL(`https://drive.google.com/uc?export=download&id=${drive}`) : url;
}

async function openstaxPdf(api: URL, signal: AbortSignal): Promise<URL | null> {
  try {
    const answer = await fetchPublic(api, { maxBytes: MAX_UPLOAD_BYTES, signal, text: true });
    if (answer.kind !== "page") return null;
    const pdf = (JSON.parse(answer.html) as { items?: { high_resolution_pdf_url?: string }[] }).items?.[0]?.high_resolution_pdf_url;
    const url = pdf ? publicUrl(pdf) : null;
    return url && site(url.hostname) === "openstax.org" ? url : null;
  } catch {
    return null;
  }
}

export type FoundPdf =
  | { kind: "pdf"; data: Buffer; url: string }
  /** A person has to download it, from one of `links`; with `retry`, trying again later may work. */
  | { kind: "manual"; detail: string; links: string[]; retry?: boolean };

/** Downloads a book's PDF, from where its catalogue says it is. */
export function findBookPdf(book: OpenBook, signal: AbortSignal): Promise<FoundPdf> {
  return book.source === "oapen" ? oapenPdf(book, signal) : otlPdf(book, signal);
}

/** Why a download came to nothing, for the person who has to do it. */
function why(file: Exclude<PublicFile, { kind: "pdf" }>): string {
  const host = file.url.hostname;
  return file.kind === "refused" ? `${host} refuses automated downloads (HTTP ${file.status}).`
    : file.kind === "missing" ? `${host} no longer has it (HTTP ${file.status}).`
    : file.kind === "too_large" ? `Its PDF is larger than the ${MAX_UPLOAD_BYTES / 1024 / 1024} MB upload limit.`
    : `No PDF was found on its page at ${host}.`;
}

/** Why a site couldn't be downloaded from: it couldn't be reached, or answered with a server error. */
const unreachable = (host: string, error: unknown) => {
  const e = error as NodeJS.ErrnoException;
  const status = /answered HTTP (\d+)$/.exec(e.message)?.[1];
  return status ? `${host} answered HTTP ${status}, a problem on its side, which may pass.` : `${host} couldn't be reached (${e.code ?? e.message}).`;
};

/** Downloads an OTL book's PDF, from the links OTL has for it. */
async function otlPdf(book: OtlBook, signal: AbortSignal): Promise<FoundPdf> {
  const listed = [...new Set((book.links ?? []).filter(l => /^pdf$/i.test(l.type)).map(l => l.url))];
  if (!listed.length) return { kind: "manual", detail: "The Open Textbook Library lists no PDF of it.", links: [...new Set([...(book.links ?? []).map(l => l.url), book.url])].slice(0, 5) };
  let first: FoundPdf | null = null;
  for (const link of listed.slice(0, 3)) {
    const found = await tryLink(link, signal);
    if (found.kind === "pdf") return found;
    first ??= found;
  }
  return first!;
}

async function tryLink(link: string, signal: AbortSignal): Promise<FoundPdf> {
  const start = publicUrl(link);
  if (!start) return { kind: "manual", detail: "Its PDF link isn't one this server can download from.", links: [link] };
  try {
    const opts = { maxBytes: MAX_UPLOAD_BYTES, signal };
    let file = await fetchPublic(await directUrl(start, signal), opts);
    let url = file.url;
    // A page leads to the PDF, perhaps through a page that forwards to it.
    for (let step = 0; step < 2 && file.kind === "page"; step++) {
      const pdfs = pagePdfs(file.html, file.url);
      if (pdfs.length > 1) return { kind: "manual", detail: `Its page links to ${pdfs.length} PDFs, which may be chapters or volumes.`, links: [link] };
      if (!pdfs.length) break;
      file = await fetchPublic(pdfs[0], opts);
      url = file.url;
    }
    if (file.kind === "pdf") return { kind: "pdf", data: file.data, url: url.href };
    return { kind: "manual", detail: why(file), links: [link] };
  } catch (error) {
    if (signal.aborted) throw error;
    return { kind: "manual", detail: unreachable(start.hostname, error), links: [link], retry: true };
  }
}

/**
 * Downloads an OAPEN book's PDF: the one PDF OAPEN lists for it, else the one its catalogue links to. A book
 * in several PDFs (parts or volumes), one that is only an EPUB, or one OAPEN holds no file of is left to a
 * person, with links to what there is.
 */
async function oapenPdf(book: OapenBook, signal: AbortSignal): Promise<FoundPdf> {
  let files: OapenFile[] | null = null;
  try {
    files = await oapenFiles(book.id, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    // Without the list, the catalogue's own link will do, when it has one.
  }
  const pdfs = files ? files.filter(f => f.type === "application/pdf" || /\.pdf$/i.test(f.name)).map(f => f.url) : book.pdf ? [book.pdf] : [];
  if (!files && !pdfs.length) return { kind: "manual", detail: "OAPEN couldn't be asked which files it holds of it.", links: [book.url], retry: true };
  if (files && !pdfs.length) {
    const epubs = files.filter(f => f.type === "application/epub+zip" || /\.epub$/i.test(f.name)).map(f => f.url);
    return epubs.length
      ? { kind: "manual", detail: "OAPEN has it only as an EPUB, which is added on the Upload page.", links: [...epubs.slice(0, 3), book.url] }
      : { kind: "manual", detail: "OAPEN holds no file of it; its publisher may.", links: [...(book.doi ? [`https://doi.org/${book.doi}`] : []), book.url] };
  }
  if (pdfs.length > 1) return { kind: "manual", detail: `OAPEN has it as ${pdfs.length} PDFs, which may be parts or volumes.`, links: [...pdfs.slice(0, 5), book.url] };
  const [pdf] = pdfs;
  try {
    const file = await fetchPublic(pdf, { maxBytes: MAX_UPLOAD_BYTES, signal });
    if (file.kind === "pdf") return { kind: "pdf", data: file.data, url: file.url.href };
    return { kind: "manual", detail: file.kind === "page" ? "OAPEN sent a web page and not the PDF: it may want a browser." : why(file), links: [pdf, book.url] };
  } catch (error) {
    if (signal.aborted) throw error;
    return { kind: "manual", detail: unreachable(new URL(pdf).hostname, error), links: [pdf, book.url], retry: true };
  }
}

/** What looks wrong with a downloaded PDF, for the person reviewing it. */
export function pdfNotes(data: Buffer, title: string): string[] {
  try {
    const doc = mupdf.Document.openDocument(data, "application/pdf");
    try {
      const notes: string[] = [];
      const pages = doc.countPages();
      if (pages < SHORT_PDF_PAGES) notes.push(`It has only ${pages} page${pages === 1 ? "" : "s"}, so it may be one chapter and not the whole book.`);
      let text = "";
      for (let i = 0; i < Math.min(10, pages); i++) {
        const page = doc.loadPage(i);
        try { const st = page.toStructuredText("preserve-whitespace"); try { text += ` ${st.asText()}`; } finally { st.destroy(); } } finally { page.destroy(); }
      }
      const norm = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
      const printed = new Set(norm(text));
      const words = [...new Set(norm(title))].filter(w => w.length > 3);
      if (printed.size > 20 && words.length && words.filter(w => printed.has(w)).length < words.length / 2) {
        notes.push("Its first pages don't print this title, so it may be the wrong file.");
      }
      return notes;
    } finally { doc.destroy(); }
  } catch {
    return []; // staging says what is wrong with a file that can't be read
  }
}

// ---------------------------------------------------------------- Requests

const NEXT: Record<OpenBookState, string> = {
  queued: "Waiting to download. Ask again with request_open_book for where it stands.",
  downloading: "Downloading. Ask again with request_open_book for where it stands.",
  staged: "On corpus-mcp's Upload page (/admin/upload), for the owner to review and add. Its text can't be searched until then.",
  manual: "The owner has to download it, from a link here, and hand it over on corpus-mcp's Open books page (/admin/open-books).",
  failed: "The download failed. request_open_book with retry: true tries again.",
  dismissed: "The owner decided against this book. Don't request it again.",
  added: "In the library: search and read it as library_book.",
  removed: "It was downloaded, then left the Upload page without being added. Ask the owner before requesting it again (retry: true).",
};

/** A library book; `keys` are its title for matching, whole and up to a colon. */
type Held = { id: string; title: string; authors: string[]; isbns: string[]; sha256: string | null; keys: string[] };
type Described = { title: string; authors: string[]; isbns: string[] };

const titleKeys = (title: string) => [titleKey(title), titleKey(title.split(":")[0])];

/** What a catalogue said when it was searched. */
interface CatalogueInfo { source: OpenSource; name: string; books: number | null; fetched_at: string | null; note?: string }

function oapenUnavailable(downloading: boolean, error: string | null): string {
  return downloading ? "OAPEN's catalogue is being downloaded (about 110 MB), which takes a few minutes. Search again then."
    : `OAPEN's catalogue isn't available${error ? ` (${error})` : ""}. It is tried again within the hour.`;
}

export class OpenBooks {
  private queue: Promise<void> = Promise.resolve();
  private readonly stopping = new AbortController();
  private readonly active = new Map<string, Promise<void>>();

  constructor(private readonly c: Corpus, private readonly config: Config, private readonly opts: { waitMs?: number; pauseMs?: number } = {}) {}

  /** Downloads a restart cut short can be tried again. For the HTTP server, the only process that runs them. */
  recover(): void {
    this.c.data.prepare("UPDATE open_book_requests SET state = 'failed', detail = 'The server restarted during the download.', updated_at = ? WHERE state IN ('queued', 'downloading')")
      .run(new Date().toISOString());
  }

  stop(): void { this.stopping.abort(new Error("The server is stopping.")); }

  /** Waits for every download to finish; for tests. */
  async settled(): Promise<void> { while (this.active.size) await Promise.allSettled([...this.active.values()]); }

  private get dataDir(): string { return path.dirname(this.config.dataDbPath); }

  private otl(): Promise<OtlCatalogue> {
    return otlCatalogue(this.dataDir).catch((error: Error) => { throw new ToolError(`The Open Textbook Library's catalogue isn't available: ${error.message}`); });
  }

  /** The book a key names, or null; throws when its catalogue can't be read. */
  private async book(key: string): Promise<OpenBook | null> {
    const id = parseBookKey(key);
    if (!id) throw new ToolError(`"${key}" isn't a book from find_open_books, such as "otl:123" or "oapen:45678".`);
    if (id.source === "otl") {
      const book = (await this.otl()).books.find(b => b.id === id.id);
      return book ? { ...book, source: "otl" } : null;
    }
    const { catalogue, downloading, error } = oapenCatalogue(this.dataDir);
    if (!catalogue) throw new ToolError(oapenUnavailable(downloading, error));
    const book = oapenBook(catalogue, id.id);
    return book ? { ...book, source: "oapen" } : null;
  }

  private async known(key: string): Promise<OpenBook> {
    const book = await this.book(key);
    if (!book) throw new ToolError(`No book ${key} in the catalogue. Use find_open_books to find one.`);
    return book;
  }

  private row(key: string): RequestRow | undefined {
    return this.c.data.prepare("SELECT * FROM open_book_requests WHERE book = ?").get(key) as RequestRow | undefined;
  }

  private library(): Held[] {
    return (this.c.db.prepare("SELECT id, title, authors, isbn, printed_isbns, sha256 FROM books").all() as { id: string; title: string; authors: string; isbn: string | null; printed_isbns: string | null; sha256: string | null }[])
      .map(b => ({ id: b.id, title: b.title, authors: JSON.parse(b.authors) as string[], sha256: b.sha256, keys: titleKeys(b.title),
        isbns: [b.isbn, ...(b.printed_isbns ? ownPrintedIsbns(JSON.parse(b.printed_isbns) as IsbnCandidate[]).map(x => x.isbn13 ?? x.isbn) : [])].filter((i): i is string => !!i) }));
  }

  /** The library's copy of a catalogue book, by ISBN or by title and author. */
  private held(book: Described, library: Held[]): string | null {
    const keys = titleKeys(book.title);
    return library.find(b => (b.isbns.some(i => book.isbns.includes(isbn13(i))) || b.keys.some(k => keys.includes(k))) && matchOtl([book], b))?.id ?? null;
  }

  private view(row: RequestRow, library: Held[], staged: Set<string>): OpenBookRequest {
    const { staged_id, sha256, ...rest } = row;
    const base = { ...rest, source: parseBookKey(row.book)?.source ?? "otl", authors: JSON.parse(row.authors) as string[], links: JSON.parse(row.links) as string[] };
    const library_book = (sha256 ? library.find(b => b.sha256 === sha256)?.id : undefined) ?? this.held({ title: row.title, authors: base.authors, isbns: [] }, library);
    const state: OpenBookState = row.state === "staged" && staged_id && staged.has(staged_id) ? "staged"
      : library_book && row.state !== "queued" && row.state !== "downloading" ? "added"
      : row.state === "staged" ? "removed" : row.state;
    return { ...base, state, detail: state === row.state ? row.detail : null, library_book };
  }

  /** Every request, newest first. */
  list(): OpenBookRequest[] {
    const rows = this.c.data.prepare("SELECT * FROM open_book_requests ORDER BY updated_at DESC").all() as RequestRow[];
    if (!rows.length) return [];
    const library = this.library(), staged = stagedUploadState(this.config).ids;
    return rows.map(r => this.view(r, library, staged));
  }

  /**
   * Both catalogues' books for a subject, or one's: each catalogue's best in turn, those with every word
   * before those with most. `language` narrows OAPEN's; OTL doesn't say, and its books are almost all English.
   */
  async find(args: { query: string; limit?: number; source?: OpenSource; language?: string }) {
    const limit = args.limit ?? 10;
    wordsOf(args.query);
    const catalogues: CatalogueInfo[] = [];
    const found: { book: OpenBook; match: Match }[][] = [];
    for (const source of args.source ? [args.source] : (["otl", "oapen"] as const)) {
      const name = SOURCE_NAMES[source];
      if (source === "otl") {
        try {
          const catalogue = await this.otl();
          found.push(searchCatalogue(catalogue, args.query, limit).map(h => ({ book: { ...h.book, source }, match: h.match })));
          catalogues.push({ source, name, books: catalogue.books.length, fetched_at: catalogue.fetched_at });
        } catch (error) {
          if (!(error instanceof ToolError)) throw error;
          catalogues.push({ source, name, books: null, fetched_at: null, note: error.message });
        }
      } else {
        const { catalogue, downloading, error } = oapenCatalogue(this.dataDir);
        if (catalogue) {
          found.push(searchOapen(catalogue, args.query, limit, args.language).map(h => ({ book: { ...h.book, source }, match: h.match })));
          catalogues.push({ source, name, books: catalogue.books, fetched_at: catalogue.fetched_at, ...(downloading ? { note: "A newer catalogue is being downloaded." } : {}) });
        } else catalogues.push({ source, name, books: null, fetched_at: null, note: oapenUnavailable(downloading, error) });
      }
    }
    if (!found.length) throw new ToolError(catalogues.map(c => c.note).join(" "));
    const tier = (m: Match) => interleave(found.map(list => list.filter(h => h.match === m)));
    const hits = [...tier("all_words"), ...tier("most_words")].slice(0, limit);
    const library = this.library();
    const requests = new Map(this.list().map(r => [r.book, r]));
    return {
      query: args.query,
      ...(args.language ? { language: args.language } : {}),
      catalogues,
      ...(hits.length ? {} : { note: "No book has these words. Try a broader subject or other words: the Open Textbook Library's are college textbooks, OAPEN's academic books." }),
      results: hits.map(({ book, match }) => {
        const text = book.description ?? "";
        return {
          book: bookKey(book), source: book.source, title: book.title, edition: book.source === "otl" ? book.edition ?? null : null, authors: book.authors, year: book.year,
          publisher: book.publisher ?? null, languages: book.source === "oapen" ? book.languages : [], license: book.license ?? null, subjects: book.subjects ?? [],
          description: text.length > 500 ? `${text.slice(0, 500).trimEnd()}…` : text, page_url: book.url,
          has_pdf: book.source === "oapen" ? book.has_pdf : (book.links ?? []).some(l => /^pdf$/i.test(l.type)), match,
          library_book: this.held(book, library), request: requests.get(bookKey(book))?.state ?? null,
        };
      }),
    };
  }

  /**
   * Starts a book's download, waiting a little for it, and answers with where it stands. Asking for a book
   * already asked for only reports on it, unless `retry` and it didn't come; one the owner dismissed stays
   * dismissed unless `person`, the admin page. `otl_id` is the old name of an OTL book's id.
   */
  async request(args: { book?: string; otl_id?: number; retry?: boolean }, actor?: string | null, opts: { person?: boolean; waitMs?: number } = {}): Promise<OpenBookRequest & { next: string }> {
    const key = args.book ?? (args.otl_id === undefined ? undefined : `otl:${args.otl_id}`);
    if (!key) throw new ToolError("Say which book: its id from find_open_books.");
    const book = await this.known(key);
    const id = bookKey(book);
    const answer = () => {
      const now = this.list().find(r => r.book === id)!;
      return { ...now, next: NEXT[now.state] };
    };
    const existing = this.list().find(r => r.book === id);
    if (existing) {
      const again = existing.state === "manual" || existing.state === "failed" || existing.state === "removed" || (existing.state === "dismissed" && opts.person);
      if (!args.retry || !again) { await this.wait(id, opts.waitMs); return answer(); }
    } else {
      const held = this.held(book, this.library());
      if (held) throw new ToolError(`The library already has this book: ${held}.`);
    }
    if (this.c.writesPaused) throw new ToolError(this.c.writesPaused);
    if (this.active.size >= MAX_QUEUED) throw new ToolError(`${MAX_QUEUED} downloads are already waiting. Request this one when some have finished.`);
    if (stagedUploadState(this.config).files >= MAX_STAGED_FILES) throw new ToolError("The Upload page is full. The owner has to add or remove staged files there first.");
    this.save(book, { state: "queued", requested_by: actor ?? null });
    const run = this.queue.then(() => this.download(book, actor)).catch((error: Error) => console.error(`open book ${id}: ${error.message}`));
    this.queue = run;
    this.active.set(id, run);
    void run.finally(() => this.active.delete(id));
    await this.wait(id, opts.waitMs);
    return answer();
  }

  /** Waits for a running download, but not for long: the caller is a tool call. */
  private async wait(key: string, ms = this.opts.waitMs ?? 25_000): Promise<void> {
    const run = this.active.get(key);
    if (!run) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([run, new Promise(done => { timer = setTimeout(done, ms); })]);
    clearTimeout(timer);
  }

  private save(book: OpenBook, to: { state: StoredState; detail?: string | null; links?: string[]; staged_id?: string | null; sha256?: string | null; requested_by?: string | null }): void {
    const at = new Date().toISOString();
    this.c.data.prepare(`INSERT INTO open_book_requests (book, title, authors, page_url, license, state, detail, links, staged_id, sha256, requested_by, requested_at, updated_at)
      VALUES (@book, @title, @authors, @page_url, @license, @state, @detail, @links, @staged_id, @sha256, @requested_by, @at, @at)
      ON CONFLICT (book) DO UPDATE SET title = excluded.title, authors = excluded.authors, page_url = excluded.page_url, license = excluded.license, state = excluded.state,
        detail = excluded.detail, links = excluded.links, staged_id = excluded.staged_id, sha256 = excluded.sha256, requested_by = COALESCE(excluded.requested_by, requested_by), updated_at = excluded.updated_at`)
      .run({ book: bookKey(book), title: book.title, authors: JSON.stringify(book.authors), page_url: book.url, license: book.license ?? null, state: to.state, detail: to.detail ?? null,
        links: JSON.stringify(to.links ?? []), staged_id: to.staged_id ?? null, sha256: to.sha256 ?? null, requested_by: to.requested_by ?? null, at });
  }

  private async download(book: OpenBook, actor?: string | null): Promise<void> {
    const stopped = this.stopping.signal, key = bookKey(book);
    if (stopped.aborted || this.row(key)?.state !== "queued") return;
    this.save(book, { state: "downloading" });
    const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    try {
      const found = await findBookPdf(book, AbortSignal.any([stopped, timeout]));
      // An upload being applied holds every other write until it is done.
      while (this.c.writesPaused && !stopped.aborted) await new Promise(done => setTimeout(done, this.opts.pauseMs ?? 2000));
      // Dismissed meanwhile: leave it so.
      if (stopped.aborted || this.row(key)?.state !== "downloading") return;
      if (found.kind === "manual") this.save(book, { state: found.retry ? "failed" : "manual", detail: found.detail, links: found.links });
      else this.stage(book, found.data, actor);
    } catch (error) {
      if (stopped.aborted) return; // the database may be closed; recover() picks the row up at the next start
      const e = error as Error;
      this.save(book, { state: "failed", detail: timeout.aborted ? "The download took too long." : e.message, links: this.links(book) });
    }
  }

  /** Where a person can download a book whose download failed. */
  private links(book: OpenBook): string[] {
    if (book.source === "oapen") return [...(book.pdf ? [book.pdf] : []), book.url];
    const pdfs = (book.links ?? []).filter(l => /^pdf$/i.test(l.type)).map(l => l.url);
    return pdfs.length ? [...new Set(pdfs)].slice(0, 3) : [book.url];
  }

  private stage(book: OpenBook, data: Buffer, actor?: string | null): void {
    const name = `${book.title}${book.authors[0] ? ` - ${book.authors[0]}` : ""}`.replace(/[\x00-\x1f/\\:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120).trim();
    const about = { title: book.title, page_url: book.url, license: book.license ?? null, notes: pdfNotes(data, book.title) };
    const source: StagedSource = book.source === "otl" ? { kind: "otl", otl_id: book.id, ...about } : { kind: "oapen", handle: `${OAPEN_HANDLE_PREFIX}/${book.id}`, ...about };
    const staged = stageUpload(this.c, this.config, `${name}.pdf`, data, actor ?? undefined, {
      source, draft: { title: book.title, authors: book.authors, year: book.year }, isbn: book.isbns[0],
    });
    this.save(book, { state: "staged", staged_id: staged.id, sha256: staged.sha256 });
  }

  /** Stages the copy of a book a person downloaded themselves, under its catalogue's title and authors. */
  async attach(key: string, data: Buffer, actor: string): Promise<OpenBookRequest> {
    const book = await this.known(key);
    const id = bookKey(book);
    if (this.active.has(id)) throw new ToolError("This book is being downloaded. Wait for that to finish.");
    if (!/^\s*%PDF-/.test(data.subarray(0, 1024).toString("latin1"))) throw new ToolError("That file isn't a PDF. Add other kinds of file on the Upload page.");
    this.stage(book, data, actor);
    return this.list().find(r => r.book === id)!;
  }

  /** Takes a request off the list; an agent can't ask for the book again. A file already staged stays on the Upload page. */
  dismiss(key: string): { dismissed: boolean } {
    return { dismissed: this.c.data.prepare("UPDATE open_book_requests SET state = 'dismissed', detail = NULL, updated_at = ? WHERE book = ?").run(new Date().toISOString(), key.trim()).changes > 0 };
  }
}
