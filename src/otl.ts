/**
 * The Open Textbook Library (open.umn.edu): its catalogue, and matching a book to an entry in it. The
 * catalogue is one public CSV file, downloaded once a week and searched here, so OTL sees only that
 * download and the book pages someone's cover lookup opens. (Its robots.txt asks for two minutes between
 * requests, which the paged JSON catalogue, about 200 of them, can't respect.)
 */
import fs from "node:fs";
import path from "node:path";
import { isbn13, validIsbn } from "./isbn.js";

/** A place OTL says a book can be had: "PDF", "Online", "eBook", and so on. */
export interface OtlLink { type: string; url: string }

/** One book in the Open Textbook Library catalogue. */
export interface OtlBook {
  id: number;
  title: string;
  authors: string[];
  isbns: string[];
  year: number | null;
  /** Its page on the OTL site. */
  url: string;
  /** "2nd Edition", "Version 4.0": the CSV writes it after the title. */
  edition?: string | null;
  publisher?: string | null;
  description?: string;
  license?: string | null;
  subjects?: string[];
  links?: OtlLink[];
}

const OTL_CATALOGUE = "https://open.umn.edu/opentextbooks/download.csv";
const OTL_HEADERS = { "User-Agent": "open-textbook-lookup/1.0" };
/** The only host these requests go to. Every URL comes from OTL's own responses, so each one is checked. */
const OTL_ORIGIN = "https://open.umn.edu";
/** How long a downloaded catalogue is used before it is downloaded again. */
const CATALOGUE_DAYS = 7;
/** After a failed download, an older copy is used for this long before another try. */
const RETRY_MS = 60 * 60_000;
const MAX_CATALOGUE_BYTES = 30 * 1024 * 1024;
/** The saved catalogue's shape; a file of another shape is downloaded again. */
const CATALOGUE_FORMAT = 2;

/** The HTTP client OTL requests use; tests replace it. */
export const otlNet: { fetch: typeof fetch } = { fetch: (...args) => fetch(...args) };

/** The URL if it is on the OTL site over HTTPS (with no credentials or other port), or null. */
export function otlUrl(raw: string | URL, base?: string): URL | null {
  let url: URL;
  try { url = new URL(raw, base); } catch { return null; }
  return url.origin === OTL_ORIGIN && !url.username && !url.password ? url : null;
}

/**
 * Fetches a URL on the OTL site, following at most five redirects and only to the OTL site, and reads at
 * most `max` bytes of the body: a longer one is abandoned as soon as it passes the limit.
 */
export async function otlFetch(raw: string | URL, opts: { accept?: string; max: number; timeoutMs: number }): Promise<{ status: number; body: Buffer | null }> {
  let url = otlUrl(raw);
  if (!url) throw new Error(`Not an Open Textbook Library address: ${String(raw)}`);
  const signal = AbortSignal.timeout(opts.timeoutMs);
  for (let hops = 0; ; hops++) {
    const res = await otlNet.fetch(url, { headers: { ...OTL_HEADERS, ...(opts.accept ? { Accept: opts.accept } : {}) }, redirect: "manual", signal });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      await res.body?.cancel();
      const next = otlUrl(res.headers.get("location")!, url.href);
      if (!next) throw new Error(`Open Textbook Library redirected off its site: ${res.headers.get("location")}`);
      if (hops >= 5) throw new Error("Open Textbook Library redirected too many times.");
      url = next;
      continue;
    }
    if (!res.ok) { await res.body?.cancel(); return { status: res.status, body: null }; }
    if (Number(res.headers.get("content-length") ?? 0) > opts.max || !res.body) { await res.body?.cancel(); return { status: res.status, body: null }; }
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > opts.max) { await reader.cancel(); return { status: res.status, body: null }; }
      chunks.push(value);
    }
    return { status: res.status, body: Buffer.concat(chunks) };
  }
}

/** The rows of a CSV file (RFC 4180: quoted fields may hold commas, line breaks and doubled quotes). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false;
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const endRow = () => { row.push(field); field = ""; if (row.length > 1 || row[0] !== "") rows.push(row); row = []; };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (s[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n") endRow();
    else if (ch === "\r" && s[i + 1] === "\n") continue;
    else field += ch;
  }
  if (field !== "" || row.length) endRow();
  return rows;
}

/** "Calculus - Third Edition" is the title "Calculus" and its edition. A volume stays in the title, which it tells apart. */
function splitEdition(full: string): { title: string; edition: string | null } {
  const at = full.lastIndexOf(" - ");
  const tail = at > 0 ? full.slice(at + 3).trim().replace(/^\((.*)\)$/, "$1") : "";
  const edition = !/\bvol(?:ume)?\b/i.test(tail)
    && /\bedition\b|\bedici[oó]n\b|\bed\.?$|^\d+(?:\.\d+)*(?:e|ed|st|nd|rd|th)?\.?$|^\d{4}(?:-[A-Z])+$|^ver(?:sion|\.)?\s*[\d.]/i.test(tail);
  return edition ? { title: full.slice(0, at).trim(), edition: tail } : { title: full.trim(), edition: null };
}

/** The catalogue's books, from OTL's CSV. Throws if it isn't the file expected. */
export function parseOtlCsv(text: string): OtlBook[] {
  const [header = [], ...rows] = parseCsv(text);
  const column = new Map(header.map((name, i) => [name.trim(), i]));
  const missing = ["Otl id", "Title", "Contributors", "Description", "Library URL", "Type 1", "URL 1"].filter(name => !column.has(name));
  if (missing.length) throw new Error(`Open Textbook Library catalogue: not the CSV expected (no ${missing.join(", ")} column).`);
  const books: OtlBook[] = [];
  for (const row of rows) {
    const get = (name: string) => { const i = column.get(name); return i === undefined ? "" : (row[i] ?? "").trim(); };
    const id = Number(get("Otl id")), url = get("Library URL"), full = get("Title");
    // A book page that isn't on the OTL site is never opened (src/covers.ts); drop it here.
    if (!Number.isInteger(id) || id < 1 || !full || !otlUrl(url)) continue;
    // "Ada Lovelace - Author / Alan Turing - Illustrator"
    const authors = get("Contributors").split(/\s+\/\s+/).map(p => /^(.*?)(?:\s+-\s+([A-Za-z ]+))?$/.exec(p.trim())!)
      .filter(m => m[1] && (!m[2] || /author|editor/i.test(m[2]))).map(m => m[1].trim());
    const isbns = [get("ISBN13"), get("ISBN10")].map(i => (i ? validIsbn(i) : null)).filter((i): i is string => !!i).map(isbn13);
    const links: OtlLink[] = [];
    for (let n = 1; column.has(`Type ${n}`); n++) if (get(`Type ${n}`) && get(`URL ${n}`)) links.push({ type: get(`Type ${n}`), url: get(`URL ${n}`) });
    const year = Number(get("Copyright year"));
    books.push({
      id, ...splitEdition(full), authors: [...new Set(authors)], isbns: [...new Set(isbns)],
      year: Number.isInteger(year) && year > 1000 ? year : null, url,
      publisher: get("Publisher") || null, description: get("Description"), license: get("License") || null,
      subjects: ["Subject 1", "Subject 2"].map(get).filter(Boolean), links,
    });
  }
  if (!books.length) throw new Error("Open Textbook Library catalogue: no books in it.");
  return books;
}

export interface OtlCatalogue { fetched_at: string; books: OtlBook[] }

const loading = new Map<string, Promise<OtlCatalogue>>();
/** The catalogue last read from each file, so it isn't parsed again for every search. */
const read = new Map<string, OtlCatalogue>();
const failedAt = new Map<string, number>();

/**
 * The Open Textbook Library catalogue, kept beside data.db for a week. While it downloads, other callers
 * wait for the same download. If that fails, an older copy is used when there is one.
 */
export async function otlCatalogue(dataDir: string): Promise<OtlCatalogue> {
  const file = path.join(dataDir, "otl-catalogue.json");
  let saved = fs.existsSync(file) ? read.get(file) : undefined;
  if (!saved) {
    try {
      const body = JSON.parse(fs.readFileSync(file, "utf8")) as OtlCatalogue & { format?: number };
      if (body.format === CATALOGUE_FORMAT) read.set(file, saved = { fetched_at: body.fetched_at, books: body.books });
    } catch { /* none yet */ }
  }
  if (saved && Date.now() - Date.parse(saved.fetched_at) < CATALOGUE_DAYS * 86400_000) return saved;
  if (saved && Date.now() - (failedAt.get(file) ?? 0) < RETRY_MS) return saved;
  let download = loading.get(file);
  if (!download) {
    download = (async () => {
      const res = await otlFetch(OTL_CATALOGUE, { accept: "text/csv", max: MAX_CATALOGUE_BYTES, timeoutMs: 60_000 });
      if (!res.body) throw new Error(`Open Textbook Library catalogue: HTTP ${res.status}${res.status < 300 ? ", file too large" : ""}`);
      const fresh: OtlCatalogue = { fetched_at: new Date().toISOString(), books: parseOtlCsv(res.body.toString("utf8")) };
      fs.mkdirSync(dataDir, { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ format: CATALOGUE_FORMAT, ...fresh }));
      fs.renameSync(temp, file);
      read.set(file, fresh);
      failedAt.delete(file);
      return fresh;
    })().finally(() => loading.delete(file));
    loading.set(file, download);
  }
  try {
    return await download;
  } catch (error) {
    if (!saved) throw error;
    failedAt.set(file, Date.now());
    return saved;
  }
}

const EDITION = /\b(?:\d+(?:st|nd|rd|th)|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|revised|updated)\s+edition\b|\b\d+(?:e|ed)\b|\([^)]*\)/gi;

/** A title for matching: no edition statement, bracketed note, accents, case or punctuation. */
export function titleKey(title: string): string {
  return title.normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(EDITION, " ").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** The family name, for matching: "Earle, Steven" and "Steven Earle" both give "earle". */
function surname(name: string): string {
  const n = name.includes(",") ? name.split(",")[0] : name.trim().split(/\s+/).at(-1) ?? "";
  return n.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z]/g, "");
}

/**
 * The catalogue entry for a book, or null. An ISBN shared with exactly one entry decides. Otherwise the
 * title must be the same (ignoring edition statements); where both sides name authors, a surname must be
 * shared and pick out one entry. Without the full title, the part before a colon will do only with a
 * shared surname. Anything weaker matches nothing, so a book never gets another book's cover.
 */
export function matchOtl(books: readonly OtlBook[], want: { title: string; authors: string[]; isbns: string[] }): OtlBook | null {
  const isbns = new Set(want.isbns.map(i => validIsbn(i)).filter((i): i is string => !!i).map(isbn13));
  const byIsbn = isbns.size ? books.filter(b => b.isbns.some(i => isbns.has(i))) : [];
  if (byIsbn.length === 1) return byIsbn[0];
  const surnames = new Set(want.authors.map(surname).filter(s => s.length > 1));
  const sharesAuthor = (b: OtlBook) => b.authors.some(a => surnames.has(surname(a)));
  const pick = (keyOf: (t: string) => string, needAuthor: boolean): OtlBook | null => {
    const key = keyOf(want.title);
    if (key.length < 6) return null;
    const titled = books.filter(b => keyOf(b.title) === key);
    const shared = titled.filter(sharesAuthor);
    if (shared.length === 1) return shared[0];
    if (shared.length || needAuthor) return null;
    return titled.length === 1 && (!surnames.size || !titled[0].authors.length) ? titled[0] : null;
  };
  return pick(titleKey, false) ?? pick(t => titleKey(t.split(":")[0]), true);
}
