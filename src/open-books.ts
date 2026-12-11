/**
 * Free textbooks from the Open Textbook Library, for a subject the library is thin on. find searches its
 * catalogue; request downloads a book's PDF in the background and stages it on the Upload page, where a
 * person previews and adds it like any other file: nothing here writes to Calibre.
 *
 * OTL links to publishers' own sites, and only some lead to a PDF a program may fetch. A site that refuses
 * is left alone (the download isn't disguised as a browser), and the book waits under "manual" with its
 * links, for a person to download and hand over on /admin/open-books.
 */
import Database from "better-sqlite3";
import * as mupdf from "mupdf";
import path from "node:path";
import type { Config } from "./config.js";
import { type IsbnCandidate, isbn13, ownPrintedIsbns } from "./isbn.js";
import { type OtlBook, type OtlCatalogue, matchOtl, otlCatalogue, titleKey } from "./otl.js";
import { type PublicFile, fetchPublic, publicUrl } from "./public-fetch.js";
import { type Corpus, ToolError } from "./tools.js";
import { MAX_STAGED_FILES, MAX_UPLOAD_BYTES, stageUpload, stagedUploadState } from "./upload.js";

/** What a request's row holds. */
type StoredState = "queued" | "downloading" | "staged" | "manual" | "failed" | "dismissed";
/** What a request amounts to now: a staged file may since have been added to the library, or removed from staging. */
export type OpenBookState = StoredState | "added" | "removed";

interface RequestRow {
  otl_id: number; title: string; authors: string; page_url: string; license: string | null; state: StoredState; detail: string | null;
  links: string; staged_id: string | null; sha256: string | null; requested_by: string | null; requested_at: string; updated_at: string;
}

export interface OpenBookRequest {
  otl_id: number; title: string; authors: string[]; page_url: string; license: string | null; state: OpenBookState; detail: string | null;
  /** Where a person can download it. */
  links: string[]; library_book: string | null; requested_by: string | null; requested_at: string; updated_at: string;
}

/** How many downloads may wait at once. */
const MAX_QUEUED = 10;
/** A PDF shorter than this may be one chapter. */
const SHORT_PDF_PAGES = 40;
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;

// ---------------------------------------------------------------- Searching the catalogue

const STOPWORDS = new Set("a an and are as at by for from how in into is of on or the to what with about introduction textbook textbooks book books".split(" "));

/** A search's words, without the ones every title has; all of them if that leaves none. */
export function searchWords(query: string): string[] {
  const words = [...new Set(query.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 20);
  const useful = words.filter(w => !STOPWORDS.has(w));
  return useful.length ? useful : words;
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

/** Catalogue books for a subject, best first: those with every word, then, to make up the number, those with most of them. */
export function searchCatalogue(catalogue: OtlCatalogue, query: string, limit: number): { book: OtlBook; match: "all_words" | "most_words" }[] {
  const words = searchWords(query);
  if (!words.length) throw new ToolError("Say what subject to look for.");
  const { db, byId } = index(catalogue);
  const run = (joiner: string, n: number) => (db.prepare("SELECT rowid FROM books WHERE books MATCH ? ORDER BY bm25(books, 10, 5, 3, 1) LIMIT ?")
    .pluck().all(words.map(w => `"${w}"`).join(joiner), n) as number[]);
  const all = run(" AND ", limit);
  let most: number[] = [];
  if (all.length < limit && words.length > 2) {
    const count = new Map<number, number>();
    const having = db.prepare("SELECT rowid FROM books WHERE books MATCH ?").pluck();
    for (const w of words) for (const id of having.all(`"${w}"`) as number[]) count.set(id, (count.get(id) ?? 0) + 1);
    most = run(" OR ", byId.size).filter(id => !all.includes(id) && count.get(id)! > words.length / 2).slice(0, limit - all.length);
  }
  return [...all.map(id => ({ book: byId.get(id)!, match: "all_words" as const })), ...most.map(id => ({ book: byId.get(id)!, match: "most_words" as const }))];
}

// ---------------------------------------------------------------- Finding a book's PDF

/** The last part of a host that names its owner: "books.open.tudelft.nl" is "tudelft.nl", "x.unsw.edu.au" is "unsw.edu.au". */
function site(host: string): string {
  const parts = host.toLowerCase().split(".");
  return parts.slice(parts.length > 2 && /^(?:ac|co|com|edu|gov|net|org)$/.test(parts.at(-2)!) ? -3 : -2).join(".");
}

const entities = (s: string) => s.replace(/&#0*38;|&#x0*26;|&amp;/gi, "&").replace(/&quot;/g, '"').replace(/&#0*39;/g, "'");

function attribute(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag);
  return m ? entities(m[1] ?? m[2]) : null;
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

/** Downloads a book's PDF, from the links OTL has for it. */
export async function findBookPdf(book: OtlBook, signal: AbortSignal): Promise<FoundPdf> {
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
  const why = (file: Exclude<PublicFile, { kind: "pdf" }>): string => {
    const host = file.url.hostname;
    return file.kind === "refused" ? `${host} refuses automated downloads (HTTP ${file.status}).`
      : file.kind === "missing" ? `${host} no longer has it (HTTP ${file.status}).`
      : file.kind === "too_large" ? `Its PDF is larger than the ${MAX_UPLOAD_BYTES / 1024 / 1024} MB upload limit.`
      : `No PDF was found on its page at ${host}.`;
  };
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
    const e = error as NodeJS.ErrnoException;
    return { kind: "manual", detail: `${start.hostname} couldn't be reached (${e.code ?? e.message}).`, links: [link], retry: true };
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
  manual: "The owner has to download it, from a link here, and hand it over on corpus-mcp's Open textbooks page (/admin/open-books).",
  failed: "The download failed. request_open_book with retry: true tries again.",
  dismissed: "The owner decided against this book. Don't request it again.",
  added: "In the library: search and read it as library_book.",
  removed: "It was downloaded, then left the Upload page without being added. Ask the owner before requesting it again (retry: true).",
};

/** A library book; `keys` are its title for matching, whole and up to a colon. */
type Held = { id: string; title: string; authors: string[]; isbns: string[]; sha256: string | null; keys: string[] };

const titleKeys = (title: string) => [titleKey(title), titleKey(title.split(":")[0])];

export class OpenBooks {
  private queue: Promise<void> = Promise.resolve();
  private readonly stopping = new AbortController();
  private readonly active = new Map<number, Promise<void>>();

  constructor(private readonly c: Corpus, private readonly config: Config, private readonly opts: { waitMs?: number; pauseMs?: number } = {}) {}

  /** Downloads a restart cut short can be tried again. For the HTTP server, the only process that runs them. */
  recover(): void {
    this.c.data.prepare("UPDATE open_book_requests SET state = 'failed', detail = 'The server restarted during the download.', updated_at = ? WHERE state IN ('queued', 'downloading')")
      .run(new Date().toISOString());
  }

  stop(): void { this.stopping.abort(new Error("The server is stopping.")); }

  /** Waits for every download to finish; for tests. */
  async settled(): Promise<void> { while (this.active.size) await Promise.allSettled([...this.active.values()]); }

  private catalogue(): Promise<OtlCatalogue> {
    return otlCatalogue(path.dirname(this.config.dataDbPath)).catch((error: Error) => { throw new ToolError(`The Open Textbook Library's catalogue isn't available: ${error.message}`); });
  }

  private row(otlId: number): RequestRow | undefined {
    return this.c.data.prepare("SELECT * FROM open_book_requests WHERE otl_id = ?").get(otlId) as RequestRow | undefined;
  }

  private library(): Held[] {
    return (this.c.db.prepare("SELECT id, title, authors, isbn, printed_isbns, sha256 FROM books").all() as { id: string; title: string; authors: string; isbn: string | null; printed_isbns: string | null; sha256: string | null }[])
      .map(b => ({ id: b.id, title: b.title, authors: JSON.parse(b.authors) as string[], sha256: b.sha256, keys: titleKeys(b.title),
        isbns: [b.isbn, ...(b.printed_isbns ? ownPrintedIsbns(JSON.parse(b.printed_isbns) as IsbnCandidate[]).map(x => x.isbn13 ?? x.isbn) : [])].filter((i): i is string => !!i) }));
  }

  /** The library's copy of a catalogue book, by ISBN or by title and author. */
  private held(book: OtlBook, library: Held[]): string | null {
    const keys = titleKeys(book.title);
    return library.find(b => (b.isbns.some(i => book.isbns.includes(isbn13(i))) || b.keys.some(k => keys.includes(k))) && matchOtl([book], b))?.id ?? null;
  }

  private view(row: RequestRow, library: Held[], staged: Set<string>): OpenBookRequest {
    const { staged_id, sha256, ...rest } = row;
    const base = { ...rest, authors: JSON.parse(row.authors) as string[], links: JSON.parse(row.links) as string[] };
    const book: OtlBook = { id: row.otl_id, title: row.title, authors: base.authors, isbns: [], year: null, url: row.page_url };
    const library_book = (sha256 ? library.find(b => b.sha256 === sha256)?.id : undefined) ?? this.held(book, library);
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

  async find(args: { query: string; limit?: number }) {
    const catalogue = await this.catalogue();
    const hits = searchCatalogue(catalogue, args.query, args.limit ?? 10);
    const library = this.library();
    const requests = new Map(this.list().map(r => [r.otl_id, r]));
    return {
      query: args.query,
      catalogue: { source: "Open Textbook Library (open.umn.edu)", books: catalogue.books.length, fetched_at: catalogue.fetched_at },
      ...(hits.length ? {} : { note: "No book has these words. Try a broader subject; these are mostly college textbooks, so a specialized one may have none." }),
      results: hits.map(({ book, match }) => {
        const text = book.description ?? "";
        return {
          otl_id: book.id, title: book.title, edition: book.edition ?? null, authors: book.authors, year: book.year, publisher: book.publisher ?? null,
          license: book.license ?? null, subjects: book.subjects ?? [], description: text.length > 500 ? `${text.slice(0, 500).trimEnd()}…` : text,
          page_url: book.url, has_pdf: (book.links ?? []).some(l => /^pdf$/i.test(l.type)), match,
          library_book: this.held(book, library), request: requests.get(book.id)?.state ?? null,
        };
      }),
    };
  }

  /**
   * Starts a book's download, waiting a little for it, and answers with where it stands. Asking for a book
   * already asked for only reports on it, unless `retry` and it didn't come; one the owner dismissed stays
   * dismissed unless `person`, the admin page.
   */
  async request(args: { otl_id: number; retry?: boolean }, actor?: string | null, opts: { person?: boolean; waitMs?: number } = {}): Promise<OpenBookRequest & { next: string }> {
    const book = (await this.catalogue()).books.find(b => b.id === args.otl_id);
    if (!book) throw new ToolError(`No book ${args.otl_id} in the Open Textbook Library. Use find_open_books to find one.`);
    const answer = () => {
      const now = this.list().find(r => r.otl_id === book.id)!;
      return { ...now, next: NEXT[now.state] };
    };
    const existing = this.list().find(r => r.otl_id === book.id);
    if (existing) {
      const again = existing.state === "manual" || existing.state === "failed" || existing.state === "removed" || (existing.state === "dismissed" && opts.person);
      if (!args.retry || !again) { await this.wait(book.id, opts.waitMs); return answer(); }
    } else {
      const held = this.held(book, this.library());
      if (held) throw new ToolError(`The library already has this book: ${held}.`);
    }
    if (this.c.writesPaused) throw new ToolError(this.c.writesPaused);
    if (this.active.size >= MAX_QUEUED) throw new ToolError(`${MAX_QUEUED} downloads are already waiting. Request this one when some have finished.`);
    if (stagedUploadState(this.config).files >= MAX_STAGED_FILES) throw new ToolError("The Upload page is full. The owner has to add or remove staged files there first.");
    this.save(book, { state: "queued", requested_by: actor ?? null });
    const run = this.queue.then(() => this.download(book, actor)).catch((error: Error) => console.error(`open textbook ${book.id}: ${error.message}`));
    this.queue = run;
    this.active.set(book.id, run);
    void run.finally(() => this.active.delete(book.id));
    await this.wait(book.id, opts.waitMs);
    return answer();
  }

  /** Waits for a running download, but not for long: the caller is a tool call. */
  private async wait(otlId: number, ms = this.opts.waitMs ?? 25_000): Promise<void> {
    const run = this.active.get(otlId);
    if (!run) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([run, new Promise(done => { timer = setTimeout(done, ms); })]);
    clearTimeout(timer);
  }

  private save(book: OtlBook, to: { state: StoredState; detail?: string | null; links?: string[]; staged_id?: string | null; sha256?: string | null; requested_by?: string | null }): void {
    const at = new Date().toISOString();
    this.c.data.prepare(`INSERT INTO open_book_requests (otl_id, title, authors, page_url, license, state, detail, links, staged_id, sha256, requested_by, requested_at, updated_at)
      VALUES (@otl_id, @title, @authors, @page_url, @license, @state, @detail, @links, @staged_id, @sha256, @requested_by, @at, @at)
      ON CONFLICT (otl_id) DO UPDATE SET title = excluded.title, authors = excluded.authors, page_url = excluded.page_url, license = excluded.license, state = excluded.state,
        detail = excluded.detail, links = excluded.links, staged_id = excluded.staged_id, sha256 = excluded.sha256, requested_by = COALESCE(excluded.requested_by, requested_by), updated_at = excluded.updated_at`)
      .run({ otl_id: book.id, title: book.title, authors: JSON.stringify(book.authors), page_url: book.url, license: book.license ?? null, state: to.state, detail: to.detail ?? null,
        links: JSON.stringify(to.links ?? []), staged_id: to.staged_id ?? null, sha256: to.sha256 ?? null, requested_by: to.requested_by ?? null, at });
  }

  private async download(book: OtlBook, actor?: string | null): Promise<void> {
    const stopped = this.stopping.signal;
    if (stopped.aborted || this.row(book.id)?.state !== "queued") return;
    this.save(book, { state: "downloading" });
    const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    try {
      const found = await findBookPdf(book, AbortSignal.any([stopped, timeout]));
      // An upload being applied holds every other write until it is done.
      while (this.c.writesPaused && !stopped.aborted) await new Promise(done => setTimeout(done, this.opts.pauseMs ?? 2000));
      // Dismissed meanwhile: leave it so.
      if (stopped.aborted || this.row(book.id)?.state !== "downloading") return;
      if (found.kind === "manual") this.save(book, { state: found.retry ? "failed" : "manual", detail: found.detail, links: found.links });
      else this.stage(book, found.data, actor);
    } catch (error) {
      if (stopped.aborted) return; // the database may be closed; recover() picks the row up at the next start
      const e = error as Error;
      this.save(book, { state: "failed", detail: timeout.aborted ? "The download took too long." : e.message, links: this.links(book) });
    }
  }

  private links(book: OtlBook): string[] {
    const pdfs = (book.links ?? []).filter(l => /^pdf$/i.test(l.type)).map(l => l.url);
    return pdfs.length ? [...new Set(pdfs)].slice(0, 3) : [book.url];
  }

  private stage(book: OtlBook, data: Buffer, actor?: string | null): void {
    const name = `${book.title}${book.authors[0] ? ` - ${book.authors[0]}` : ""}`.replace(/[\x00-\x1f/\\:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120).trim();
    const staged = stageUpload(this.c, this.config, `${name}.pdf`, data, actor ?? undefined, {
      source: { kind: "otl", otl_id: book.id, title: book.title, page_url: book.url, license: book.license ?? null, notes: pdfNotes(data, book.title) },
      draft: { title: book.title, authors: book.authors, year: book.year }, isbn: book.isbns[0],
    });
    this.save(book, { state: "staged", staged_id: staged.id, sha256: staged.sha256 });
  }

  /** Stages the copy of a book a person downloaded themselves, under OTL's title and authors. */
  async attach(otlId: number, data: Buffer, actor: string): Promise<OpenBookRequest> {
    const book = (await this.catalogue()).books.find(b => b.id === otlId);
    if (!book) throw new ToolError(`No book ${otlId} in the Open Textbook Library.`);
    if (this.active.has(otlId)) throw new ToolError("This book is being downloaded. Wait for that to finish.");
    if (!/^\s*%PDF-/.test(data.subarray(0, 1024).toString("latin1"))) throw new ToolError("That file isn't a PDF. Add other kinds of file on the Upload page.");
    this.stage(book, data, actor);
    return this.list().find(r => r.otl_id === otlId)!;
  }

  /** Takes a request off the list; an agent can't ask for the book again. A file already staged stays on the Upload page. */
  dismiss(otlId: number): { dismissed: boolean } {
    return { dismissed: this.c.data.prepare("UPDATE open_book_requests SET state = 'dismissed', detail = NULL, updated_at = ? WHERE otl_id = ?").run(new Date().toISOString(), otlId).changes > 0 };
  }
}
