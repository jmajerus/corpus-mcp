/**
 * OAPEN (library.oapen.org), the open-access library of academic books, most of them from university
 * presses: its catalogue, and a book's files. The catalogue is one CSV export of about 110 MB, downloaded
 * every two weeks, in the background, into a search index beside data.db, so a search never waits for it.
 *
 * OAPEN's web pages ask a browser to prove it isn't a bot, so nothing here opens them. A book's files are
 * listed by OAI-PMH, OAPEN's interface for harvesters, and downloaded from /bitstream/, where OAPEN serves
 * them to anyone. A person who has to download one by hand is sent to the book's page.
 */
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { CsvReader } from "./csv.js";
import { isbn13, validIsbn } from "./isbn.js";
import { attribute } from "./markup.js";
import { fetchPublic, openPublic, publicUrl } from "./public-fetch.js";

/** One book in OAPEN's catalogue. Chapters, which OAPEN also lists, are left out. */
export interface OapenBook {
  /** The number that ends its handle, 20.500.12657/<id>. */
  id: number;
  /** With its subtitle. */
  title: string;
  /** Its authors, or its editors when it names no author. */
  authors: string[];
  isbns: string[];
  year: number | null;
  /** Its page on the OAPEN site. */
  url: string;
  publisher: string | null;
  description: string;
  license: string | null;
  subjects: string[];
  /** "English", "German": the languages it is in. */
  languages: string[];
  doi: string | null;
  /** The PDF the catalogue links to; it more often links only to the PDF's thumbnail. */
  pdf: string | null;
  /** Whether OAPEN seems to hold a PDF of it, from the files the catalogue links to; null when it links to none. */
  has_pdf: boolean | null;
}

/** A file OAPEN holds of a book. */
export interface OapenFile { url: string; name: string; type: string; size: number | null }

export const OAPEN_HANDLE_PREFIX = "20.500.12657";
const OAPEN_EXPORT = "https://library.oapen.org/download-export?format=csv";
const OAPEN_OAI = "https://library.oapen.org/oai/request";
/** How long a downloaded catalogue is used before it is downloaded again. */
const CATALOGUE_DAYS = 14;
/** After a failed download, another isn't tried for this long. */
const RETRY_MS = 60 * 60_000;
const MAX_CATALOGUE_BYTES = 500 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
/** The saved index's shape; one of another shape is downloaded again. */
const CATALOGUE_FORMAT = 1;
/** How much of a description is kept to show; all of it is searched. */
const DESCRIPTION_CHARS = 1500;
const REQUIRED = ["dc.identifier.uri", "dc.title", "dc.type", "dc.contributor.author", "BITSTREAM Download URL"];

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE books (
  id INTEGER PRIMARY KEY,
  languages TEXT NOT NULL,           -- "|english|eng|", to filter by
  book TEXT NOT NULL                 -- JSON OapenBook
);
CREATE VIRTUAL TABLE books_fts USING fts5(title, subjects, authors, description, content = '', tokenize = 'porter unicode61 remove_diacritics 2');
`;

const values = (raw: string) => raw.split("||").map(v => v.trim()).filter(Boolean);

/**
 * "Christie, Ian" is Ian Christie; a name with no comma, or more than one, stays as it is. OAPEN writes some
 * names with their ORCID iD, "Spikins, Penny::0000-0002-9174-5168::600", which is left off.
 */
function personName(raw: string): string {
  const parts = raw.split("::")[0].split(",").map(p => p.trim());
  return parts.length === 2 && parts[0] && parts[1] ? `${parts[1]} ${parts[0]}` : parts.join(", ");
}

/** "https://creativecommons.org/licenses/by-nc-nd/4.0/" is "CC BY-NC-ND 4.0"; anything else stays as it is. */
export function licenseName(raw: string): string | null {
  const cc = /creative-?commons\.org\/(?:licenses\/([a-z-]+)\/(\d(?:\.\d)?)|publicdomain\/(zero|mark))/i.exec(raw);
  if (cc) return cc[3] ? (cc[3].toLowerCase() === "zero" ? "CC0" : "Public domain") : `CC ${cc[1].toUpperCase()} ${cc[2]}`;
  return raw.trim() || null;
}

/** A file on OAPEN's own site, where it serves files to anyone; null for any other address. */
export function oapenFileUrl(raw: string): URL | null {
  const url = publicUrl(raw);
  return url && url.hostname === "library.oapen.org" && url.pathname.startsWith(`/bitstream/${OAPEN_HANDLE_PREFIX}/`) ? url : null;
}

/** A catalogue row's book, with the text searched for it; null for a chapter, or a row without a handle or title. */
export function oapenRow(get: (column: string) => string): { book: OapenBook; subjects: string; text: string; languages: string } | null {
  if (!values(get("dc.type")).some(t => t.toLowerCase() === "book")) return null;
  const id = Number(new RegExp(`/handle/${OAPEN_HANDLE_PREFIX.replaceAll(".", "\\.")}/(\\d+)/?$`).exec(values(get("dc.identifier.uri"))[0] ?? "")?.[1]);
  // A quote left open at the start: '"Production Ergonomics'.
  const [main] = values(get("dc.title")).map(t => (t.startsWith('"') && t.split('"').length % 2 === 0 ? t.slice(1).trim() : t)), [sub] = values(get("dc.title.alternative"));
  if (!Number.isSafeInteger(id) || id < 1 || !main) return null;
  const title = sub && !main.toLowerCase().includes(sub.toLowerCase()) ? `${main.replace(/\s*[:.]$/, "")}: ${sub}` : main;
  const authors = values(get("dc.contributor.author")).map(personName);
  const languages = values(get("dc.language")).map(v => /^(.*?)\s*\[([a-z]{3})\]$/i.exec(v) ?? [v, v, ""]);
  const names = [...new Set(languages.map(([, name]) => name.split(";")[0].trim()).filter(Boolean))];
  const links = values(get("BITSTREAM Download URL")).filter(u => oapenFileUrl(u));
  const pdf = links.find(u => /\.pdf$/i.test(new URL(u).pathname)) ?? null;
  const isbns = ["oapen.relation.isbn", "dc.identifier.isbn", "BITSTREAM ISBN"].flatMap(c => get(c).split(/\|\||[;,\s]+/))
    .map(i => validIsbn(i)).filter((i): i is string => !!i).map(isbn13);
  const abstracts = [...values(get("dc.description.abstract")), ...values(get("dcterms.abstract"))];
  const description = abstracts[0] ?? "";
  const subjects = [...new Set(values(get("dc.subject.classification")).filter(v => v.includes("::"))
    .map(v => v.split("::").at(-1)!.replace(/^[A-Z0-9]{1,10}\s+/, "").trim()).filter(Boolean))];
  const year = Number(/\b(\d{4})\b/.exec(get("dc.date.issued"))?.[1]);
  const doi = values(get("oapen.identifier.doi"))[0] ?? null;
  const book: OapenBook = {
    id, title, authors: [...new Set(authors.length ? authors : values(get("dc.contributor.editor")).map(personName))], isbns: [...new Set(isbns)],
    year: year > 1000 ? year : null, url: `https://library.oapen.org/handle/${OAPEN_HANDLE_PREFIX}/${id}`,
    publisher: values(get("oapen.relation.isPublishedBy_publisher.name"))[0] ?? values(get("publisher.name"))[0] ?? null,
    description: description.length > DESCRIPTION_CHARS ? `${description.slice(0, DESCRIPTION_CHARS).trimEnd()}…` : description,
    license: licenseName(values(get("BITSTREAM License"))[0] ?? values(get("dc.rights.uri"))[0] ?? ""), subjects: subjects.slice(0, 4), languages: names,
    doi: doi && /^10\.\d{4,9}\/\S+$/.test(doi) ? doi : null, pdf,
    has_pdf: pdf || links.some(u => /\.pdf\.jpg$/i.test(u)) ? true : links.length ? false : null,
  };
  return {
    book, subjects: [...subjects, ...values(get("dc.subject.other"))].join(" "), text: abstracts.join(" "),
    languages: `|${[...names.map(n => n.toLowerCase()), ...languages.map(([, , code]) => code.toLowerCase()).filter(Boolean)].join("|")}|`,
  };
}

/** Reads OAPEN's CSV export into a new search index at `file`, and says how many books it has. Throws if it isn't the file expected. */
export async function buildOapenCatalogue(file: string, body: AsyncIterable<Uint8Array>, fetchedAt = new Date().toISOString()): Promise<number> {
  fs.rmSync(file, { force: true });
  const db = new Database(file);
  try {
    db.pragma("journal_mode = OFF");
    db.pragma("synchronous = OFF");
    db.exec(SCHEMA);
    const addBook = db.prepare("INSERT OR IGNORE INTO books (id, languages, book) VALUES (?, ?, ?)");
    const addText = db.prepare("INSERT INTO books_fts (rowid, title, subjects, authors, description) VALUES (?, ?, ?, ?, ?)");
    let column: Map<string, number> | null = null;
    let count = 0, size = 0;
    // One transaction for each piece of the download, so other requests are answered in between.
    const add = db.transaction((rows: string[][], at: Map<string, number>) => {
      for (const row of rows) {
        const found = oapenRow(name => { const i = at.get(name); return i === undefined ? "" : row[i] ?? ""; });
        if (!found || !addBook.run(found.book.id, found.languages, JSON.stringify(found.book)).changes) continue;
        addText.run(found.book.id, found.book.title, found.subjects, found.book.authors.join(" "), found.text);
        count++;
      }
    });
    const take = (rows: string[][]) => {
      if (!column && rows.length) {
        column = new Map(rows.shift()!.map((name, i) => [name.trim(), i]));
        const missing = REQUIRED.filter(name => !column!.has(name));
        if (missing.length) throw new Error(`not the CSV expected (no ${missing.join(", ")} column)`);
      }
      if (column && rows.length) add(rows, column);
    };
    const decoder = new TextDecoder();
    const reader = new CsvReader();
    for await (const chunk of body) {
      size += chunk.length;
      if (size > MAX_CATALOGUE_BYTES) throw new Error(`larger than ${MAX_CATALOGUE_BYTES / 1024 / 1024} MB`);
      take(reader.push(decoder.decode(chunk, { stream: true })));
    }
    take([...reader.push(decoder.decode()), ...reader.end()]);
    if (!count) throw new Error("no books in it");
    db.prepare("INSERT INTO meta (key, value) VALUES ('format', ?), ('fetched_at', ?), ('books', ?)").run(String(CATALOGUE_FORMAT), fetchedAt, String(count));
    return count;
  } finally {
    db.close();
  }
}

export interface OapenCatalogue { db: Database.Database; fetched_at: string; books: number }
export interface OapenStatus {
  /** Null until the first download is done. */
  catalogue: OapenCatalogue | null;
  downloading: boolean;
  /** Why the last download failed. */
  error: string | null;
}

/** The index last opened from each file, and the file's modification time then: another process may replace it. */
const opened = new Map<string, OapenCatalogue & { mtimeMs: number }>();
const loading = new Map<string, Promise<void>>();
const failed = new Map<string, { at: number; error: string }>();

function openCatalogue(file: string): OapenCatalogue | null {
  let mtimeMs: number;
  try { mtimeMs = fs.statSync(file).mtimeMs; } catch { return null; }
  const was = opened.get(file);
  if (was?.mtimeMs === mtimeMs) return was;
  was?.db.close();
  opened.delete(file);
  try {
    const db = new Database(file, { readonly: true, fileMustExist: true });
    const meta = new Map((db.prepare("SELECT key, value FROM meta").all() as { key: string; value: string }[]).map(r => [r.key, r.value]));
    if (meta.get("format") !== String(CATALOGUE_FORMAT) || !meta.get("fetched_at")) { db.close(); return null; }
    const catalogue = { db, fetched_at: meta.get("fetched_at")!, books: Number(meta.get("books")), mtimeMs };
    opened.set(file, catalogue);
    return catalogue;
  } catch {
    return null;
  }
}

/**
 * OAPEN's catalogue as it stands, kept beside data.db. When there is none yet, or it is two weeks old, this
 * starts a download in the background, unless one failed within the hour; meanwhile an older one is used.
 */
export function oapenCatalogue(dataDir: string): OapenStatus {
  const file = path.join(dataDir, "oapen-catalogue.db");
  const catalogue = openCatalogue(file);
  const stale = !catalogue || Date.now() - Date.parse(catalogue.fetched_at) >= CATALOGUE_DAYS * 86400_000;
  const failure = failed.get(file);
  if (stale && !loading.has(file) && !(failure && Date.now() - failure.at < RETRY_MS)) {
    const run = refresh(file)
      .then(() => { failed.delete(file); }, (error: Error) => {
        failed.set(file, { at: Date.now(), error: error.message });
        console.error(`OAPEN catalogue: ${error.message}`);
      })
      .finally(() => loading.delete(file));
    loading.set(file, run);
  }
  return { catalogue, downloading: loading.has(file), error: failed.get(file)?.error ?? null };
}

/** Waits for catalogue downloads to finish; for tests. */
export async function oapenSettled(): Promise<void> {
  while (loading.size) await Promise.allSettled([...loading.values()]);
}

/** Forgets failed downloads and closes open indexes; for tests. */
export function resetOapen(): void {
  failed.clear();
  for (const c of opened.values()) c.db.close();
  opened.clear();
}

async function refresh(file: string): Promise<void> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A download cut short by a crash left its file behind; one older than the time limit isn't running.
  const dir = path.dirname(file), base = path.basename(file);
  for (const name of fs.readdirSync(dir)) {
    const old = path.join(dir, name);
    if (name.startsWith(`${base}.`) && name.endsWith(".tmp") && Date.now() - fs.statSync(old).mtimeMs > DOWNLOAD_TIMEOUT_MS) fs.rmSync(old, { force: true });
  }
  const temp = `${file}.${process.pid}.tmp`;
  const { res } = await openPublic(OAPEN_EXPORT, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS));
  try {
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    await buildOapenCatalogue(temp, res.body);
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  } finally {
    res.close();
  }
}

/** A catalogue book, or null. */
export function oapenBook(catalogue: OapenCatalogue, id: number): OapenBook | null {
  const json = catalogue.db.prepare("SELECT book FROM books WHERE id = ?").pluck().get(id) as string | undefined;
  return json ? JSON.parse(json) as OapenBook : null;
}

/** The two-letter codes, and ISO 639-2/T codes, of languages OAPEN lists by their bibliographic codes. */
const LANGUAGE_CODES: Record<string, string> = {
  en: "eng", de: "ger", deu: "ger", fr: "fre", fra: "fre", it: "ita", es: "spa", nl: "dut", nld: "dut", pt: "por", pl: "pol", ru: "rus",
  fi: "fin", sv: "swe", da: "dan", no: "nor", cs: "cze", ces: "cze", el: "gre", ell: "gre", zh: "chi", zho: "chi", ja: "jpn", ar: "ara",
};

/** What a book's languages column holds for a language named by the caller: "English", "en" or "eng". */
export function languageKey(language: string): string {
  const l = language.trim().toLowerCase();
  return `|${LANGUAGE_CODES[l] ?? l}|`;
}

/** The files OAPEN holds of a book, from its OAI-PMH record: not the thumbnails and exports it makes of them. */
export async function oapenFiles(id: number, signal: AbortSignal): Promise<OapenFile[]> {
  const url = new URL(OAPEN_OAI);
  url.searchParams.set("verb", "GetRecord");
  url.searchParams.set("metadataPrefix", "ore");
  url.searchParams.set("identifier", `oai:library.oapen.org:${OAPEN_HANDLE_PREFIX}/${id}`);
  const answer = await fetchPublic(url, { maxBytes: 4 * 1024 * 1024, signal, text: true });
  if (answer.kind === "refused" || answer.kind === "missing") throw new Error(`OAPEN answered HTTP ${answer.status}`);
  if (answer.kind !== "page") throw new Error("OAPEN didn't send its record");
  return oreFiles(answer.html);
}

/** The files an OAI-PMH record in OAI-ORE lists: the "aggregates" links, which are the book's own files. */
export function oreFiles(xml: string): OapenFile[] {
  if (!/<OAI-PMH\b/.test(xml)) throw new Error("OAPEN didn't send an OAI-PMH record");
  const error = /<error\b[^>]*\bcode="([^"]*)"/.exec(xml)?.[1];
  if (error === "idDoesNotExist") return [];
  if (error) throw new Error(`OAPEN's record: ${error}`);
  const files: OapenFile[] = [];
  for (const [tag] of xml.matchAll(/<(?:atom:)?link\b[^>]*>/g)) {
    if (attribute(tag, "rel") !== "http://www.openarchives.org/ore/terms/aggregates") continue;
    const url = oapenFileUrl(attribute(tag, "href") ?? "");
    if (url) files.push({ url: url.href, name: attribute(tag, "title") ?? "", type: (attribute(tag, "type") ?? "").toLowerCase(), size: Number(attribute(tag, "length")) || null });
  }
  return files;
}
