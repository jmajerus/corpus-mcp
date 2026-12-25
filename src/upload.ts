import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_PRESET, proposeCitekey } from "./citekey.js";
import type { Config } from "./config.js";
import { type CoverQuery, coverSha256, findCover } from "./covers.js";
import { type BookContents, contentFindings, contentProfile, isPending } from "./duplicate-contents.js";
import { type DuplicateBook, GREYSCALE_COVER, candidateBooks, coverColour, identifierKey, normal, normalAuthorsKey, sizeWarnings, unrelatedBooks } from "./duplicates.js";
import { NO_ISBN } from "./intake-findings.js";
import { editorsAmong } from "./creator-roles.js";
import { isbn13, validIsbn } from "./isbn.js";
import { type IsbnRecord, MISS_RETRY_MS } from "./isbn-lookup.js";
import { COLLECTORS, catalogueEvidence, titlesMatch } from "./collectors.js";
import { personName, squash } from "./titlepage.js";
import { type Corpus, ToolError } from "./tools.js";
import { pdfWorkers } from "./pdf-runner.js";
import {
  type ExtractedUploadMetadata, type ReadUploadResult, type ReadUploadTask, UPLOAD_EXTENSIONS, UPLOAD_METADATA_SCAN, type UploadExtension,
  type UploadFileRead, cleanAuthorList, extractUploadMetadata, readUploadData, readUploadFile,
} from "./upload-file.js";

export {
  type ExtractedUploadMetadata, MAX_UNCOMPRESSED_ZIP_BYTES, MAX_ZIP_ENTRIES, MAX_ZIP_ENTRY_BYTES, UPLOAD_EXTENSIONS, type UploadExtension,
  extractUploadMetadata, sniffUpload, unzipBounded,
} from "./upload-file.js";

export type UploadAction = "skip" | "add_format" | "add_book";

export const MAX_UPLOAD_BYTES = 250 * 1024 * 1024;
export const MAX_BATCH_BYTES = 250 * 1024 * 1024;

/** Says how far a selection is past the preview limit, in MB, so the extra files are easy to uncheck. */
export function batchLimitError(selectedBytes: number): string {
  const mb = (n: number) => (n / (1024 * 1024)).toFixed(1);
  const over = selectedBytes - MAX_BATCH_BYTES;
  return `Selected files are ${mb(selectedBytes)} MB, ${mb(over)} MB over the ${mb(MAX_BATCH_BYTES)} MB preview limit. Uncheck about ${mb(over)} MB, then preview again.`;
}
export const MAX_STAGED_TOTAL_BYTES = 500 * 1024 * 1024;
export const MAX_STAGED_FILES = 100;
const STAGED_TTL_MS = 7 * 24 * 3600 * 1000;

export interface StagedUploadDraft {
  title: string;
  /** Calibre's author list: the book's authors, then its editors. */
  authors: string[];
  /** The names in authors that are editors; kept in data.db when the book is added (src/creator-roles.ts). Unset until something says. */
  editors?: string[];
  year: number | null;
  tags: string[];
  action?: UploadAction;
  action_explicit?: boolean;
  target_book_id?: string | null;
  /** False when the person unticked the cover found for this book (StagedCover). */
  use_cover?: boolean;
}

/**
 * What Crossref and Open Library said about a staged file's ISBN (src/isbn-lookup.ts), and which draft
 * fields it filled. `key` is the ISBNs it was looked up with.
 */
export interface StagedIsbnLookup {
  key: string;
  checked_at: string;
  found: IsbnRecord | null;
  /** The draft fields the lookup filled because they were empty or a guess: title, authors, editors, year. */
  filled: string[];
  /** The names guessed from the pages that the catalogue's authors or editors replaced. */
  replaced_authors?: string[];
  error?: string;
}

/** Bump when cover finding changes, so staged files are looked at again. */
const COVER_LOOKUP = 1;

/**
 * A cover found for a staged file whose own would be a plain title page (src/covers.ts), saved beside it
 * as `<id>.cover.<ext>`. `key` is what it was looked up with; a new title or author list looks again.
 */
export interface StagedCover {
  key: string;
  checked_at: string;
  /** Whether the file's own cover is a plain title page; null when not checked. */
  plain: boolean | null;
  source: "intake" | "otl" | null;
  label: string | null;
  page_url: string | null;
  file: string | null;
  sha256: string | null;
  /** Why the lookup failed; it is tried again after a while. */
  error?: string;
}

export interface StagedUploadRecord {
  id: string;
  filename: string;
  ext: UploadExtension;
  format: string;
  target_formats: string[];
  primary_format: "EPUB" | "PDF";
  converts_to: "EPUB" | "PDF" | null;
  size: number;
  sha256: string;
  staged_at: string;
  /** Staging order, one more than the highest staged so far: staged_at can tie within a millisecond. Absent on older records. */
  seq?: number;
  /** The staged file of the same book this one was set to wait for, kept after that file is applied and leaves staging. */
  waiting_on?: string;
  staged_by: string | null;
  problem: string | null;
  extracted: ExtractedUploadMetadata;
  draft: StagedUploadDraft;
  /** The intake folder the file was staged from, where a cover image saved beside it is looked for. */
  source_dir?: string;
  cover?: StagedCover;
  isbn_lookup?: StagedIsbnLookup;
  source?: StagedSource;
}

/** What a file says of itself, and the draft made from it. */
type BookFacts = Pick<StagedUploadRecord, "extracted" | "draft">;

/** Where a file came from, when it was downloaded for this library (src/open-books.ts). */
export type StagedSource = ({ kind: "otl"; otl_id: number } | { kind: "oapen"; handle: string }) & {
  title: string;
  page_url: string;
  license: string | null;
  /** What looks wrong with the file, for the person reviewing it. */
  notes: string[];
};

export function uploadDir(config: Pick<Config, "dataDbPath">): string {
  return path.join(path.dirname(config.dataDbPath), "uploads");
}

export function parseUploadExtension(filename: string): { cleanName: string; ext: UploadExtension; format: string } {
  const cleanName = path.basename(filename.trim()).replace(/[\x00-\x1f]/g, "");
  if (!cleanName) throw new ToolError("Provide a file name.");
  const lower = cleanName.toLowerCase();
  const ext = UPLOAD_EXTENSIONS.find(e => lower.endsWith(`.${e}`));
  if (!ext) {
    throw new ToolError("Upload an EPUB, PDF, MOBI, AZW, AZW3, PRC, KFX, or KFX-ZIP file.");
  }
  return { cleanName, ext, format: ext.toUpperCase() };
}

/** Cache of SHA-256 digests for non-indexed format files in the local mirror, keyed by file|size|mtimeMs. */
const mirroredFileHashes = new Map<string, string>();
function mirroredFileHash(filePath: string, expectedSize: number): string | null {
  try {
    const st = fs.statSync(filePath);
    if (st.size !== expectedSize) return null;
    const stamp = `${filePath}|${st.size}|${st.mtimeMs}`;
    let h = mirroredFileHashes.get(stamp);
    if (!h) {
      h = createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
      mirroredFileHashes.set(stamp, h);
    }
    return h;
  } catch {
    return null;
  }
}

function estimateAuthorSorts(authors: string[]): { sorts: string[]; provisional: boolean } {
  let provisional = false;
  const sorts = authors.map(name => {
    provisional = true;
    if (!personName(name)) return name;
    const suffix = name.match(/,\s*(?:Jr\.?|Sr\.?|II|III|IV)$/i)?.[0] ?? "";
    const words = name.slice(0, suffix ? -suffix.length : undefined).trim().split(/\s+/);
    let start = words.length - 1;
    while (start > 0 && /^(?:de|da|di|del|della|der|den|van|von|la|le|du|dos|das|bin|ibn|al|el)$/i.test(words[start - 1])) start--;
    return `${words.slice(start).join(" ")}, ${words.slice(0, start).join(" ")}${suffix}`;
  });
  return { sorts, provisional };
}

function readStagedRecords(dir: string): StagedUploadRecord[] {
  if (!fs.existsSync(dir)) return [];
  const now = Date.now();
  const entries = fs.readdirSync(dir).sort();
  const records: StagedUploadRecord[] = [];
  const validFiles = new Set<string>();
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const jsonPath = path.join(dir, entry);
    try {
      const rec = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as StagedUploadRecord;
      const binName = `${rec.id}.${rec.ext}`;
      const binPath = path.join(dir, binName);
      if (!fs.existsSync(binPath) || now - Date.parse(rec.staged_at) > STAGED_TTL_MS) {
        fs.rmSync(jsonPath, { force: true });
        fs.rmSync(binPath, { force: true });
        continue;
      }
      validFiles.add(entry);
      validFiles.add(binName);
      if (rec.cover?.file) validFiles.add(rec.cover.file);
      records.push(rec);
    } catch {
      fs.rmSync(jsonPath, { force: true });
    }
  }
  for (const entry of entries) {
    if (!validFiles.has(entry)) {
      fs.rmSync(path.join(dir, entry), { force: true });
    }
  }
  return records.sort((a, b) => a.staged_at.localeCompare(b.staged_at) || (a.seq ?? -1) - (b.seq ?? -1) || a.id.localeCompare(b.id));
}

function saveStagedRecord(dir: string, rec: StagedUploadRecord): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `${rec.id}.json.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, `${rec.id}.json`));
}

const coverLookups = new Map<string, Promise<void>>();
/** A lookup that failed (the network, OTL) is tried again after this long. */
const COVER_RETRY_MS = 10 * 60_000;

/** What a staged file's cover lookup depends on: a new title, author list or intake folder looks again. */
const coverKey = (rec: StagedUploadRecord) => JSON.stringify([COVER_LOOKUP, rec.draft.title, rec.draft.authors, rec.source_dir ?? null]);

/**
 * The cover found for a staged EPUB or PDF, "pending" while it is being looked for in the background, or
 * null when there is nothing to look for (another format, a damaged file, or lookups off and no intake folder).
 */
function stagedCover(config: Config, rec: StagedUploadRecord): StagedCover | "pending" | null {
  if (rec.problem || (rec.ext !== "pdf" && rec.ext !== "epub")) return null;
  if (!config.coverLookup && !rec.source_dir) return null;
  const key = coverKey(rec);
  if (rec.cover?.key === key && !(rec.cover.error && Date.now() - Date.parse(rec.cover.checked_at) > COVER_RETRY_MS)) return rec.cover;
  const job = `${rec.id}|${rec.sha256}|${key}`;
  if (!coverLookups.has(job)) coverLookups.set(job, lookUpCover(config, rec, key).finally(() => coverLookups.delete(job)));
  return "pending";
}

/** Waits for every cover lookup running now; for tests and the CLI. */
export async function stagedCoversSettled(): Promise<void> {
  while (coverLookups.size) await Promise.allSettled([...coverLookups.values()]);
}

async function lookUpCover(config: Config, rec: StagedUploadRecord, key: string): Promise<void> {
  const dir = uploadDir(config);
  const query: CoverQuery = {
    title: rec.draft.title,
    authors: rec.draft.authors,
    isbns: [...Object.entries(rec.extracted.identifiers).filter(([k]) => k === "isbn").map(([, v]) => v), ...rec.extracted.printed_isbns],
    current: { book: path.join(dir, `${rec.id}.${rec.ext}`), format: rec.ext as "pdf" | "epub" },
    ...(rec.source_dir ? { intake: { dir: rec.source_dir, file: rec.filename } } : {}),
  };
  const checked_at = new Date().toISOString();
  let found: Awaited<ReturnType<typeof findCover>> | null = null, error: string | undefined;
  try {
    found = await findCover(query, { dataDir: path.dirname(config.dataDbPath), online: !!config.coverLookup });
  } catch (e) {
    error = (e as Error).message;
  }
  // Read, write and save in one synchronous step: reading staged records deletes files no record names.
  const current = readStagedRecords(dir).find(r => r.id === rec.id);
  if (!current || current.sha256 !== rec.sha256 || coverKey(current) !== key) return;
  const image = found?.cover ?? null;
  const file = image ? `${rec.id}.cover.${image.ext}` : null;
  if (current.cover?.file && current.cover.file !== file) fs.rmSync(path.join(dir, current.cover.file), { force: true });
  if (image && file) fs.writeFileSync(path.join(dir, file), image.bytes, { mode: 0o600 });
  current.cover = {
    key, checked_at, plain: found?.plain ?? null, source: image?.source ?? null, label: image?.label ?? null,
    page_url: image?.page_url ?? null, file, sha256: image ? coverSha256(image.bytes) : null, ...(error ? { error } : {}),
  };
  saveStagedRecord(dir, current);
}

const isbnLookups = new Map<string, Promise<void>>();
/** A lookup that failed is tried again after this long. */
const ISBN_RETRY_MS = 10 * 60_000;

/** The ISBNs a staged file is looked up by: its own, then those printed in it. */
function lookupIsbns(rec: BookFacts): string[] {
  return [...new Set([rec.extracted.identifiers.isbn, ...rec.extracted.printed_isbns].filter((i): i is string => !!i))];
}

/**
 * What a staged file's lookup depends on: the catalogue collector's version (a better collector looks every
 * staged file up again), its ISBNs, and the title that picks among them, which is none while it is a guess.
 */
function lookupKey(rec: StagedUploadRecord): string {
  return JSON.stringify({ catalogue: COLLECTORS.catalogue, isbns: lookupIsbns(rec), title: lookupTitle(rec) });
}
const sameIsbns = (a: string | undefined, b: string) => {
  try { return !!a && JSON.stringify(JSON.parse(a).isbns) === JSON.stringify(JSON.parse(b).isbns); } catch { return false; }
};
const lookupTitle = (rec: BookFacts) => titleGuessed(rec) ? null : rec.draft.title;

/** Whether the draft's title is still the guess made from the file name. */
function titleGuessed(rec: BookFacts): boolean {
  return rec.extracted.metadata_source === "filename" && rec.draft.title === rec.extracted.title;
}

/**
 * The ISBN lookup for a staged file: "pending" while it runs in the background, null when there is
 * nothing to look up (lookups off, a damaged file, no ISBN).
 */
function stagedIsbnLookup(c: Corpus, config: Config, rec: StagedUploadRecord): StagedIsbnLookup | "pending" | null {
  if (!config.isbnLookup || rec.problem) return null;
  const isbns = lookupIsbns(rec);
  if (!isbns.length) return null;
  const key = lookupKey(rec);
  const done = rec.isbn_lookup;
  // An answer stands; a failure is asked again after ten minutes, and an ISBN neither knew after 30 days.
  const age = done ? Date.now() - Date.parse(done.checked_at) : 0;
  const stale = done?.error ? age > ISBN_RETRY_MS : !done?.found && age > MISS_RETRY_MS;
  if (done?.key === key && !stale) return done;
  const job = `${rec.id}|${key}`;
  if (!isbnLookups.has(job)) isbnLookups.set(job, runIsbnLookup(c, config, rec, isbns, key).finally(() => isbnLookups.delete(job)));
  return "pending";
}

/** Waits for every ISBN lookup running now; for tests and the CLI. */
export async function stagedLookupsSettled(): Promise<void> {
  while (isbnLookups.size) await Promise.allSettled([...isbnLookups.values()]);
}

/**
 * Whether the draft's authors are still the names guessed from the pages, and the catalogue's are others.
 * The same people in another order, or with other accents or spacing, are no reason to replace them.
 * Editors a person named keep the guess; an empty list doesn't, since the upload page sends one with every save.
 */
function wrongGuess(rec: BookFacts, names: string[]): boolean {
  const { extracted, draft } = rec;
  if (!extracted.authors_guessed || draft.editors?.length || JSON.stringify(draft.authors) !== JSON.stringify(extracted.authors)) return false;
  const people = (list: string[]) => JSON.stringify(list.map(squash).sort());
  return people(draft.authors) !== people(names);
}

/**
 * Fills a draft's empty fields from what the catalogues say, and replaces a title or authors that are only
 * a guess: never the file's own metadata, nor anything a person typed. Returns the fields filled.
 */
export function fillFromLookup(rec: BookFacts, found: IsbnRecord): string[] {
  const filled: string[] = [];
  const names = cleanAuthorList([...found.authors, ...found.editors]);
  if (names.length && (!rec.draft.authors.length || wrongGuess(rec, names))) {
    rec.draft.authors = names;
    filled.push("authors");
    const editors = editorsAmong(names, found.editors);
    if (editors.length) {
      rec.draft.editors = editors;
      filled.push("editors");
    }
  } else if (rec.draft.editors === undefined && found.editors.length) {
    // Names the file gives as authors that the catalogue says edited the book.
    const editors = editorsAmong(rec.draft.authors, found.editors);
    if (editors.length) {
      rec.draft.editors = editors;
      filled.push("editors");
    }
  }
  if (rec.draft.year === null && found.year) {
    rec.draft.year = found.year;
    filled.push("year");
  }
  if (titleGuessed(rec) && found.title) {
    rec.draft.title = found.title;
    filled.push("title");
  }
  return filled;
}

async function runIsbnLookup(c: Corpus, config: Config, rec: StagedUploadRecord, isbns: string[], key: string): Promise<void> {
  let found: IsbnRecord | null = null, error: string | undefined;
  try {
    // A title a person or the file gave picks among several ISBNs; a title guessed from the file name doesn't.
    const evidence = await catalogueEvidence(c.data, isbns, { title: lookupTitle(rec), firstFound: true });
    found = evidence.chosen?.record ?? null;
    error = evidence.error;
  } catch (e) {
    error = (e as Error).message;
  }
  const dir = uploadDir(config);
  const current = readStagedRecords(dir).find(r => r.id === rec.id);
  if (!current || current.sha256 !== rec.sha256 || lookupKey(current) !== key) return;
  // A retry after a failure fills only what is still empty, like the first try.
  const guess = current.draft.authors;
  const filled = found ? fillFromLookup(current, found) : [];
  const earlier = sameIsbns(current.isbn_lookup?.key, key) ? current.isbn_lookup : undefined;
  const replaced = filled.includes("authors") && guess.length ? guess : earlier?.replaced_authors;
  // A partial answer (one source failed) fills what it can, and is asked again after a while like a failure.
  error ??= found?.incomplete;
  current.isbn_lookup = {
    // A title this lookup filled would pick the same record again, so the key is taken after the fill.
    key: lookupKey(current), checked_at: new Date().toISOString(), found,
    // What an earlier lookup of the same ISBNs filled (before a title it filled, or a person typed, changed the key).
    filled: [...new Set([...(earlier?.filled ?? []), ...filled])],
    ...(replaced ? { replaced_authors: replaced } : {}),
    ...(error ? { error } : {}),
  };
  saveStagedRecord(dir, current);
}

/** What the upload page shows about a staged file's ISBN lookup. */
function isbnLookupView(c: Corpus, config: Config, rec: StagedUploadRecord) {
  const lookup = stagedIsbnLookup(c, config, rec);
  if (lookup === null) return { status: "none" as const };
  if (lookup === "pending") return { status: "pending" as const };
  if (!lookup.found && lookup.error) return { status: "error" as const, error: lookup.error, filled: lookup.filled };
  if (!lookup.found) return { status: "not_found" as const, filled: lookup.filled };
  const f = lookup.found;
  return {
    status: "found" as const, source: f.source, isbn: f.isbn, filled: lookup.filled, ...(lookup.error ? { error: lookup.error } : {}),
    ...(lookup.replaced_authors ? { replaced_authors: lookup.replaced_authors } : {}),
    found: { title: f.title, authors: f.authors, editors: f.editors, year: f.year, publisher: f.publisher },
  };
}

/**
 * What staging would make of a file already read, without staging it: its title, authors and year with the
 * catalogues' help, and what a person should look at. The answers are cached, so staging needn't ask again.
 */
export async function checkMetadata(c: Corpus, config: Config, read: UploadFileRead) {
  const { extracted } = read;
  const rec: BookFacts = { extracted, draft: { title: extracted.title, authors: extracted.authors, ...(extracted.editors?.length ? { editors: extracted.editors } : {}), year: extracted.year, tags: [] } };
  const isbns = lookupIsbns(rec), reasons: string[] = [];
  let isbn: string | null = isbns[0] ?? null, error: string | undefined;
  if (!isbns.length) reasons.push(NO_ISBN);
  else if (config.isbnLookup) {
    const title = lookupTitle(rec);
    const evidence = await catalogueEvidence(c.data, isbns, { title, firstFound: true });
    const found = evidence.chosen?.record;
    error = evidence.error;
    if (error) reasons.push(`The ISBN lookup failed (${error}). Check it again later.`);
    if (found) {
      isbn = evidence.chosen!.isbn;
      if (title && found.title && !titlesMatch(found.title, title)) reasons.push(`The catalogue gives ISBN ${isbn} to “${found.title}”.`);
      const names = [...found.authors, ...found.editors];
      const words = (list: string[]) => new Set(list.flatMap(name => normal(name).split(" ")).filter(word => word.length > 2));
      const own = extracted.authors_guessed ? new Set<string>() : words(extracted.authors), theirs = words(names);
      if (own.size && theirs.size && ![...own].some(word => theirs.has(word))) {
        reasons.push(`The file names ${extracted.authors.join(", ")}; the catalogue names ${names.join(", ")}.`);
      }
      fillFromLookup(rec, found);
    }
  }
  if (!rec.draft.authors.length) reasons.unshift("No author found.");
  return { title: rec.draft.title, authors: rec.draft.authors, year: rec.draft.year, isbn, reasons, failed: !!error };
}

/**
 * The ISBN a new book is given in Calibre: the one the catalogues answered for, else the file's own, else
 * the only one printed in it. Not a guess among several printed ISBNs (print and ebook, or adverts).
 */
export function uploadIsbn(rec: StagedUploadRecord): string | null {
  const own = rec.extracted.identifiers.isbn, printed = rec.extracted.printed_isbns;
  // Staging takes the first printed ISBN as the identifier when the file has none of its own.
  const guessed = !!own && printed.length > 1 && own === printed[0];
  const pick = rec.isbn_lookup?.found?.isbn ?? (guessed ? null : own ?? null);
  const valid = pick ? validIsbn(pick) : null;
  return valid ? isbn13(valid) : null;
}

/** The names a staged file's Calibre record gets as editors: those still among its authors. */
export function stagedEditors(config: Config, id: string): string[] {
  const rec = readStagedRecords(uploadDir(config)).find(r => r.id === id);
  return rec ? editorsAmong(rec.draft.authors, rec.draft.editors ?? []) : [];
}

/** A staged file's found cover, for the upload page. */
export function stagedCoverFile(config: Config, id: string): { file: string; type: string } | null {
  const rec = readStagedRecords(uploadDir(config)).find(r => r.id === id);
  if (!rec?.cover?.file) return null;
  return { file: path.join(uploadDir(config), rec.cover.file), type: rec.cover.file.endsWith(".png") ? "image/png" : "image/jpeg" };
}

interface StageOptions {
  sourceDir?: string;
  source?: StagedSource;
  /** What its source says it is, better known than what the file says of itself. */
  draft?: { title: string; authors: string[]; year: number | null };
  /** Its source's ISBN, when the file has none. */
  isbn?: string;
  /** Suggested tags, for a draft that has none. */
  tags?: string[];
}
/** `filename` is the name to stage it under, which for a symlink isn't its target's. */
type StageFileOptions = StageOptions & { filename: string; known?: UploadFileRead };

function assertUploadSize(bytes: number): void {
  if (!bytes) throw new ToolError("The uploaded file is empty.");
  if (bytes > MAX_UPLOAD_BYTES) throw new ToolError("The uploaded file exceeds the 250 MB limit.");
}

/** Records a file that has been read as staged. `place` puts its bytes at the path given. Nothing here waits. */
function recordStaged(config: Config, filename: string, file: { sha256: string; size: number } & UploadFileRead, place: (binPath: string) => void,
  actor?: string, opts: StageOptions = {}): StagedUploadRecord {
  const { cleanName, ext, format } = parseUploadExtension(filename);
  assertUploadSize(file.size);
  const { sha256, size, sniff, extracted } = file;
  const dir = uploadDir(config);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const allStaged = readStagedRecords(dir);
  const existing = allStaged.find(r => r.sha256 === sha256);
  const others = allStaged.filter(r => r.id !== existing?.id);
  if (others.length + 1 > MAX_STAGED_FILES) {
    throw new ToolError(`At most ${MAX_STAGED_FILES} files may be staged at once. Apply or clear staged files first.`);
  }
  const otherBytes = others.reduce((sum, r) => sum + r.size, 0);
  if (otherBytes + size > MAX_STAGED_TOTAL_BYTES) {
    throw new ToolError("Staged uploads exceed the 500 MB staging storage limit. Apply or clear staged files first.");
  }
  const id = existing?.id ?? `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
  const binPath = path.join(dir, `${id}.${ext}`);
  if (existing && existing.ext !== ext) {
    fs.rmSync(path.join(dir, `${id}.${existing.ext}`), { force: true });
  }
  if (!existing || existing.ext !== ext || !fs.existsSync(binPath)) place(binPath);

  if (opts.isbn && !extracted.identifiers.isbn) extracted.identifiers.isbn = opts.isbn;
  const source = opts.source ?? existing?.source;
  const draft: StagedUploadDraft = existing?.draft ?? {
    title: opts.draft?.title || extracted.title,
    authors: opts.draft?.authors.length ? cleanAuthorList(opts.draft.authors) : extracted.authors,
    ...(!opts.draft?.authors.length && extracted.editors?.length ? { editors: extracted.editors } : {}),
    year: opts.draft?.year ?? extracted.year,
    tags: [],
  };
  if (!draft.tags.length && opts.tags) draft.tags = opts.tags;
  const record: StagedUploadRecord = {
    id,
    filename: cleanName,
    ext,
    format,
    target_formats: sniff.target_formats,
    primary_format: sniff.primary_format,
    converts_to: sniff.converts_to,
    size,
    sha256,
    staged_at: existing?.staged_at ?? new Date().toISOString(),
    seq: existing?.seq ?? Math.max(0, ...allStaged.map(r => r.seq ?? 0)) + 1,
    staged_by: actor ?? existing?.staged_by ?? null,
    problem: sniff.problem,
    ...(opts.sourceDir ?? existing?.source_dir ? { source_dir: opts.sourceDir ?? existing?.source_dir } : {}),
    ...(existing?.cover && existing.ext === ext ? { cover: existing.cover } : {}),
    ...(source ? { source } : {}),
    extracted,
    ...(existing?.isbn_lookup ? { isbn_lookup: existing.isbn_lookup } : {}),
    draft,
  };
  saveStagedRecord(dir, record);
  return record;
}

/** Stages a file held in memory, reading it on the caller's thread. */
export function stageUpload(c: Corpus, config: Config, filename: string, data: Buffer, actor?: string, opts: StageOptions = {}) {
  const { cleanName, ext } = parseUploadExtension(filename);
  assertUploadSize(data.length);
  const file = { sha256: createHash("sha256").update(data).digest("hex"), size: data.length, ...readUploadData(data, ext, cleanName) };
  const record = recordStaged(config, filename, file, binPath => fs.writeFileSync(binPath, data, { mode: 0o600 }), actor, opts);
  return evaluateStagedUpload(c, config, record, candidateBooks(c), readStagedRecords(uploadDir(config)));
}

/** A copy left behind by a server that stopped is removed after this long. */
const INCOMING_TTL_MS = 3600_000;

/**
 * Where a file is copied before it is staged. Beside the staging directory, not in it: readStagedRecords
 * removes any file there without a record. On the same disk, so the finished copy is renamed into place.
 */
async function incomingFile(config: Config): Promise<string> {
  const dir = path.join(path.dirname(config.dataDbPath), "uploads-incoming");
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  for (const name of await fs.promises.readdir(dir)) {
    const file = path.join(dir, name);
    const st = await fs.promises.stat(file).catch(() => null);
    if (st && Date.now() - st.mtimeMs > INCOMING_TTL_MS) await fs.promises.rm(file, { force: true });
  }
  return path.join(dir, `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`);
}

/** Reads a file in the worker thread (the server), or here (the CLI and tests). */
export const readUpload = async (task: ReadUploadTask): Promise<ReadUploadResult> =>
  await (pdfWorkers()?.upload.run<ReadUploadResult>(task) ?? readUploadFile(task));

/** stageUpload for the server: the file is written and read off the main thread. */
export async function stageUploadAsync(c: Corpus, config: Config, filename: string, data: Buffer, actor?: string, opts: StageOptions = {}) {
  const { cleanName, ext } = parseUploadExtension(filename);
  assertUploadSize(data.length);
  const incoming = await incomingFile(config);
  try {
    await fs.promises.writeFile(incoming, data, { mode: 0o600 });
    const { read, ...file } = await readUpload({ source: incoming, filename: cleanName, ext });
    const record = recordStaged(config, filename, { ...file, ...read! }, binPath => fs.renameSync(incoming, binPath), actor, opts);
    return evaluateStagedUpload(c, config, record, candidateBooks(c), readStagedRecords(uploadDir(config)));
  } finally {
    // Not awaited work: the caller notes the staged file before anything else can remove it.
    fs.rmSync(incoming, { force: true });
  }
}

/**
 * Copies a file on disk into staging, off the main thread. Null when its bytes aren't the ones expected.
 * The cover and ISBN lookups start at once; matches against the library are left to the Upload page, which
 * works them out for every staged file.
 */
export async function stageFile(c: Corpus, config: Config, source: string, sha256: string, actor: string | undefined, opts: StageFileOptions): Promise<StagedUploadRecord | null> {
  const { cleanName, ext } = parseUploadExtension(opts.filename);
  const incoming = await incomingFile(config);
  try {
    const { read, ...file } = await readUpload({ source, filename: cleanName, ext, copyTo: incoming, sha256, known: opts.known });
    if (!read) return null;
    const record = recordStaged(config, cleanName, { ...file, ...read }, binPath => fs.renameSync(incoming, binPath), actor, opts);
    stagedCover(config, record);
    stagedIsbnLookup(c, config, record);
    return record;
  } finally {
    // Not awaited work: the caller notes the staged file before anything else can remove it.
    fs.rmSync(incoming, { force: true });
  }
}

export function updateStagedUpload(c: Corpus, config: Config, id: string, patch: {
  title?: unknown;
  authors?: unknown;
  /** The names in authors (after this patch) that are editors. */
  editors?: unknown;
  year?: unknown;
  tags?: unknown;
  action?: unknown;
  target_book_id?: unknown;
  use_cover?: unknown;
}) {
  const dir = uploadDir(config);
  const rec = readStagedRecords(dir).find(r => r.id === id);
  if (!rec) throw new ToolError("Staged upload not found.");
  if (patch.title !== undefined) {
    if (typeof patch.title !== "string" || !patch.title.trim() || patch.title.length > 1000 || /[\x00-\x1f]/.test(patch.title)) {
      throw new ToolError("Enter a title.");
    }
    rec.draft.title = patch.title.trim();
  }
  if (patch.authors !== undefined) {
    if (!Array.isArray(patch.authors) || patch.authors.length > 100 || patch.authors.some(a => typeof a !== "string" || a.length > 300 || /[\x00-\x1f|]/.test(a))) {
      throw new ToolError("Enter each author separately.");
    }
    const cleaned = patch.authors.map(a => (a as string).trim()).filter(Boolean);
    if (cleaned.some(a => a.includes("&"))) {
      throw new ToolError("Enter each author separately; within one name, use ‘and’ instead of Calibre’s reserved & separator.");
    }
    rec.draft.authors = cleaned;
    if (rec.draft.editors) rec.draft.editors = editorsAmong(cleaned, rec.draft.editors);
  }
  if (patch.editors !== undefined) {
    if (!Array.isArray(patch.editors) || patch.editors.some(a => typeof a !== "string")) {
      throw new ToolError("Send editors as an array of names.");
    }
    rec.draft.editors = editorsAmong(rec.draft.authors, patch.editors as string[]);
  }
  if (patch.year !== undefined) {
    if (patch.year !== null && (!Number.isInteger(patch.year) || (patch.year as number) < 1001 || (patch.year as number) > 9999)) {
      throw new ToolError("Enter a publication year from 1001 to 9999, or leave it blank.");
    }
    rec.draft.year = patch.year as number | null;
  }
  if (patch.tags !== undefined) {
    if (!Array.isArray(patch.tags) || patch.tags.some(t => typeof t !== "string" || /[\x00-\x1f]/.test(t))) {
      throw new ToolError("Send tags as an array of strings.");
    }
    rec.draft.tags = [...new Set(patch.tags.map(t => (t as string).trim()).filter(Boolean))];
  }
  if (patch.action !== undefined) {
    if (patch.action !== "skip" && patch.action !== "add_format" && patch.action !== "add_book") {
      throw new ToolError("Choose skip, add_format, or add_book.");
    }
    rec.draft.action = patch.action;
    rec.draft.action_explicit = true;
  }
  if (patch.target_book_id !== undefined) {
    if (patch.target_book_id !== null && typeof patch.target_book_id !== "string") {
      throw new ToolError("Invalid target book id.");
    }
    rec.draft.target_book_id = patch.target_book_id;
  }
  if (patch.use_cover !== undefined) {
    if (typeof patch.use_cover !== "boolean") throw new ToolError("Send use_cover as true or false.");
    rec.draft.use_cover = patch.use_cover;
  }
  saveStagedRecord(dir, rec);
  return evaluateStagedUpload(c, config, rec, candidateBooks(c), readStagedRecords(dir));
}

/**
 * Removes one staged file. Unless it left because it was applied, a file waiting on it no longer is: its
 * pair never reached the library, so clearing staging won't send it back to intake as a format of that book.
 */
export function removeStagedUpload(config: Config, id: string, opts: { applied?: boolean } = {}): { removed: boolean } {
  const dir = uploadDir(config);
  const records = readStagedRecords(dir);
  const rec = records.find(r => r.id === id);
  if (!rec) return { removed: false };
  fs.rmSync(path.join(dir, `${rec.id}.json`), { force: true });
  fs.rmSync(path.join(dir, `${rec.id}.${rec.ext}`), { force: true });
  if (!opts.applied) {
    for (const other of records) {
      if (other.waiting_on !== id) continue;
      delete other.waiting_on;
      saveStagedRecord(dir, other);
    }
  }
  return { removed: true };
}

/**
 * Whether clearing staging should hand this file back to intake rather than mark it left on the NAS: it
 * was waiting for the other file of its pair, that file has left staging (normally by being applied), and
 * nobody chose Skip for it. Next time it's staged it's matched to the book the other file became.
 */
function returnsToIntake(rec: StagedUploadRecord, staged: StagedUploadRecord[]): boolean {
  if (!rec.waiting_on || staged.some(r => r.id === rec.waiting_on)) return false;
  return !(rec.draft.action_explicit && rec.draft.action === "skip");
}

/** Removes every staged file. `returned` lists the ones waiting on an applied pair, for intake to offer again. */
export function clearStagedUploads(config: Config): { cleared: number; returned: string[] } {
  const dir = uploadDir(config);
  const records = readStagedRecords(dir);
  const returned = records.filter(r => returnsToIntake(r, records)).map(r => r.id);
  for (const rec of records) {
    fs.rmSync(path.join(dir, `${rec.id}.json`), { force: true });
    fs.rmSync(path.join(dir, `${rec.id}.${rec.ext}`), { force: true });
  }
  return { cleared: records.length, returned };
}

function stripSketch(contents: BookContents): BookContents {
  return Object.fromEntries(
    Object.entries(contents).map(([f, p]) => [f, p && "sketch" in p ? (({ sketch: _sketch, ...rest }) => rest)(p) : p]),
  );
}

/**
 * What a staged file is matched by: its identifiers (and printed ISBNs), titles, and author lists, from
 * the file and the draft; `named` keeps the titles and authors as written, for unrelatedBooks.
 */
function matchKeys(rec: StagedUploadRecord): { ids: Set<string>; titles: Set<string>; authors: Set<string>; named: { titles: string[]; authors: string[] } } {
  const ids = new Set<string>();
  for (const [type, val] of Object.entries(rec.extracted.identifiers)) {
    const k = identifierKey(type, val);
    if (k) ids.add(JSON.stringify(k));
  }
  for (const isbn of rec.extracted.printed_isbns) {
    const k = identifierKey("isbn", isbn);
    if (k) ids.add(JSON.stringify(k));
  }
  const titles = new Set([normal(rec.extracted.title), normal(rec.draft.title)].filter(Boolean));
  const authors = new Set([rec.extracted.authors, rec.draft.authors].map(normalAuthorsKey).filter(Boolean));
  const named = { titles: [rec.extracted.title, rec.draft.title], authors: [...rec.extracted.authors, ...rec.draft.authors] };
  return { ids, titles, authors, named };
}

/** Why two staged files look like the same book, by the same evidence a library match uses; empty when they don't. */
function stagedEvidence(a: ReturnType<typeof matchKeys>, b: ReturnType<typeof matchKeys>): string[] {
  const evidence: string[] = [];
  if ([...a.ids].some(k => b.ids.has(k)) && !unrelatedBooks(a.named, b.named)) evidence.push("Matching identifier");
  const title = [...a.titles].find(t => b.titles.has(t));
  if (title) {
    if ([...a.authors].some(x => b.authors.has(x))) evidence.push("Matching title and authors");
    else if ((!a.authors.size || !b.authors.size) && title.length >= 8 && title.includes(" ")) evidence.push("Matching title");
  }
  return evidence;
}

export interface StagedMatch {
  id: string;
  filename: string;
  format: string;
  /** The formats the other file adds, and the readable one: whether one can become a new format of the other's book. */
  target_formats: string[];
  primary_format: "EPUB" | "PDF";
  evidence: string[];
  /** True when the other file was staged first, so it is the one to add as the new book. */
  earlier: boolean;
}

/**
 * The other staged files that look like the same book as this one (an EPUB and a PDF of one title, or two
 * copies with different bytes). `staged` is every staged record, in staging order.
 */
function stagedMatches(rec: StagedUploadRecord, staged: StagedUploadRecord[]): StagedMatch[] {
  const mine = matchKeys(rec);
  const at = staged.findIndex(r => r.id === rec.id);
  const out: StagedMatch[] = [];
  staged.forEach((other, i) => {
    if (other.id === rec.id || other.sha256 === rec.sha256) return;
    const evidence = stagedEvidence(mine, matchKeys(other));
    if (evidence.length) out.push({
      id: other.id, filename: other.filename, format: other.format, target_formats: other.target_formats,
      primary_format: other.primary_format, evidence, earlier: at < 0 || i < at,
    });
  });
  return out;
}

export function evaluateStagedUpload(c: Corpus, config: Config, rec: StagedUploadRecord, books: DuplicateBook[], staged: StagedUploadRecord[] = []) {
  const dir = uploadDir(config);
  const binPath = path.join(dir, `${rec.id}.${rec.ext}`);

  // Normalize "Last, First" authors from earlier staged records so existing staged uploads benefit immediately.
  if (!rec.extracted.author_order_aligned) {
    rec.extracted.authors = cleanAuthorList(rec.extracted.authors);
    rec.draft.authors = cleanAuthorList(rec.draft.authors);
    rec.extracted.author_order_aligned = true;
    saveStagedRecord(dir, rec);
  }
  // A file staged before reading improved (UPLOAD_METADATA_SCAN) is read again. Its identifiers and
  // printed ISBNs are replaced; its title, authors and year are too, where the draft still holds what was
  // read before, so nothing a person typed is overwritten.
  if ((rec.extracted.metadata_scan ?? 0) < UPLOAD_METADATA_SCAN) {
    const fresh = extractUploadMetadata(fs.readFileSync(binPath), rec.ext, rec.filename, rec.problem);
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    if (same(rec.draft.title, rec.extracted.title)) rec.draft.title = fresh.title;
    if (same(rec.draft.authors, rec.extracted.authors)) {
      rec.draft.authors = fresh.authors;
      if (rec.draft.editors === undefined && fresh.editors?.length) rec.draft.editors = fresh.editors;
    }
    if (same(rec.draft.year, rec.extracted.year)) rec.draft.year = fresh.year;
    rec.extracted = { ...fresh, author_order_aligned: true };
    // The catalogue's answer stands, so what this reading left empty or a guess is filled from it here. An
    // answer for other ISBNs or another title isn't used: stagedIsbnLookup asks again for those.
    const lookup = rec.isbn_lookup;
    if (lookup?.found && lookup.key === lookupKey(rec)) {
      const guess = rec.draft.authors;
      const filled = fillFromLookup(rec, lookup.found);
      if (filled.includes("authors") && guess.length) lookup.replaced_authors = guess;
      lookup.filled = [...new Set([...lookup.filled, ...filled])];
      lookup.key = lookupKey(rec);
    }
    saveStagedRecord(dir, rec);
  }

  // Keys for identifier and title/author matching (from both extracted and draft metadata).
  const { ids: uploadIdKeys, titles: titleSet, authors: authorSignatures, named } = matchKeys(rec);
  // Identifiers shared with a book whose title and authors have nothing in common with this one's: one
  // of the two carries a wrong ISBN, which is worth fixing, but it is no evidence they are one book.
  const identifierNotes: string[] = [];
  const unrelatedMatches: DuplicateBook[] = [];

  const exactMatches: { id: string; title: string; authors: string[]; year: number | null; formats: string[]; library: string; calibre_id: number; matched_format: string }[] = [];
  const candidateMap = new Map<string, { book: DuplicateBook; evidence: Set<string> }>();
  const addEvidence = (book: DuplicateBook, reason: string) => {
    const entry = candidateMap.get(book.id) ?? { book, evidence: new Set<string>() };
    entry.evidence.add(reason);
    candidateMap.set(book.id, entry);
  };

  for (const b of books) {
    // 1. Exact SHA-256 match against indexed file or any mirrored format file of the same byte size.
    let matchedFormat: string | null = null;
    if (b.sha256 && b.sha256 === rec.sha256) {
      matchedFormat = (b.format ?? rec.format).toUpperCase();
    } else {
      for (const [fmt, relName] of Object.entries(b.files)) {
        if (b.sizes[fmt] !== undefined && b.sizes[fmt] !== rec.size) continue;
        const full = path.join(c.booksRoot, b.folder, relName);
        if (mirroredFileHash(full, rec.size) === rec.sha256) {
          matchedFormat = fmt.toUpperCase();
          break;
        }
      }
    }
    if (matchedFormat) {
      exactMatches.push({
        id: b.id, title: b.title, authors: b.authors, year: b.year,
        formats: b.formats, library: b.library, calibre_id: b.calibre_id, matched_format: matchedFormat,
      });
      addEvidence(b, "Identical file");
    }

    // 2. Identifier match (ISBN-10/13, ASIN, etc., plus printed ISBNs in the book's text).
    const shared = [
      ...Object.entries(b.identifiers).map(([type, val]) => identifierKey(type, val)),
      ...(b.printed_isbns ?? []).map(isbn => identifierKey("isbn", isbn)),
    ].filter((k): k is string[] => !!k && uploadIdKeys.has(JSON.stringify(k)));
    if (shared.length) {
      if (!unrelatedBooks(named, { titles: [b.title], authors: b.authors })) addEvidence(b, "Matching identifier");
      else {
        unrelatedMatches.push(b);
        identifierNotes.push(`${b.id} (${b.title}${b.authors.length ? `, ${b.authors.join(", ")}` : ""}) has this file's ${shared[0][1].toUpperCase()} ${shared[0][2]}, but its title and authors have nothing in common with this one's, so it isn't counted as a match. One of them probably carries the wrong ${shared[0][1].toUpperCase()}.`);
      }
    }

    // 3. Normalized title + authors match (or title match when one side lacks authors).
    const bTitle = normal(b.title);
    const bAuthors = normalAuthorsKey(b.authors);
    if (bTitle && titleSet.has(bTitle)) {
      if (bAuthors && authorSignatures.has(bAuthors)) {
        addEvidence(b, "Matching title and authors");
      } else if ((!bAuthors || !authorSignatures.size) && bTitle.length >= 8 && bTitle.includes(" ")) {
        addEvidence(b, "Matching title");
      }
    }
  }

  // Only profile EPUB/PDF contents when there are candidate matches to compare against (just like
  // duplicateGroups in src/duplicates.ts), so unmatched new uploads are ready immediately and never
  // queue full-library PDF profiling on the background worker.
  const uploadContents: BookContents = {};
  if (!rec.problem && candidateMap.size > 0 && (rec.ext === "epub" || rec.ext === "pdf")) {
    uploadContents[rec.ext.toUpperCase() as "EPUB" | "PDF"] = contentProfile(binPath, rec.ext.toUpperCase() as "EPUB" | "PDF", c.data);
  }
  const uploadProfile = uploadContents[rec.ext.toUpperCase() as "EPUB" | "PDF"];

  // Load cover colour and content profiles for every matched book so we can compare contents and rank targets.
  for (const { book } of candidateMap.values()) {
    book.cover_colour = coverColour(path.join(c.booksRoot, book.folder, "cover.jpg"));
    for (const fmt of ["EPUB", "PDF"] as const) {
      if (book.files[fmt] && !book.contents[fmt]) {
        book.contents[fmt] = contentProfile(path.join(c.booksRoot, book.folder, book.files[fmt]), fmt, c.data);
      }
    }
  }

  const matchedBooks = [...candidateMap.values()].map(m => m.book);
  const uploadSizeRecord: Record<string, number> = {};
  if (rec.ext === "epub" || rec.ext === "pdf") uploadSizeRecord[rec.ext.toUpperCase()] = rec.size;
  const comparisonBooks = [
    { id: "upload", contents: uploadContents, sizes: uploadSizeRecord },
    ...matchedBooks.map(b => ({ id: b.id, contents: b.contents, sizes: b.sizes })),
  ];
  const findings = matchedBooks.length
    ? contentFindings(comparisonBooks, sizeWarnings(comparisonBooks))
    : {
        content_warnings: [],
        content_notes: [],
        content_overlap: {},
        contents_pending: [],
        size_warnings: [],
      };

  const referenced = (b: DuplicateBook) => Object.values(b.references).some(n => n > 0);
  const colour = (b: DuplicateBook) => b.cover_colour !== null && b.cover_colour >= GREYSCALE_COVER;
  const rankBook = (a: DuplicateBook, b: DuplicateBook) => {
    if (referenced(a) !== referenced(b)) return referenced(a) ? -1 : 1;
    if (colour(a) !== colour(b)) return colour(a) ? -1 : 1;
    if ((a.shelves.length > 0) !== (b.shelves.length > 0)) return a.shelves.length ? -1 : 1;
    if ((a.status === "indexed") !== (b.status === "indexed")) return a.status === "indexed" ? -1 : 1;
    return a.calibre_id - b.calibre_id;
  };

  const matches = [...candidateMap.values()]
    .sort((a, b) => rankBook(a.book, b.book))
    .map(({ book, evidence }) => {
      const existingFormats = new Set(book.formats.map(f => f.toUpperCase()));
      const missing_formats = rec.target_formats.filter(f => !existingFormats.has(f));
      const conflicting_formats = rec.target_formats.filter(f => existingFormats.has(f));
      const writable = book.library === config.shelvesLibrary && book.uuid !== null;
      // Only offer add_format when the existing book lacks the primary readable format (or uploaded format).
      const can_add_format = writable && exactMatches.length === 0 && !rec.problem && missing_formats.includes(rec.primary_format);
      const uploadYear = rec.draft.year ?? rec.extracted.year;
      return {
        book: { ...book, contents: stripSketch(book.contents) },
        evidence: [...evidence],
        edition_warning: uploadYear && book.year && uploadYear !== book.year ? "Publication years differ; these may be different editions." : null,
        writable,
        missing_formats,
        conflicting_formats,
        can_add_format,
      };
    });

  const blockers: string[] = [];
  if (rec.problem) blockers.push(rec.problem);
  if (uploadProfile && !isPending(uploadProfile) && "error" in uploadProfile) blockers.push(uploadProfile.error);
  if (exactMatches.length) {
    blockers.push(`Identical file is already in Calibre: ${exactMatches.map(m => `${m.id} (${m.title}, ${m.matched_format})`).join(", ")}.`);
  }

  const addFormatMatch = matches.find(m => m.can_add_format);
  // A file whose book is staged earlier waits: once that one is added, this one is matched to it and
  // offered as a new format (or, if it's another edition, it can be added on its own in a later preview).
  const staged_matches = stagedMatches(rec, staged);
  const waitsFor = staged_matches.find(m => m.earlier);
  // The marker follows the current earlier match. Once its file has left staging the marker stays, since
  // that file was applied (a removal clears it, in removeStagedUpload). A marker naming a file that is
  // still staged but no longer matches goes too; drafts can't cause that today (a file's own title and
  // authors stay match keys), but nothing then depends on it.
  const waitingOn = waitsFor?.id
    ?? (rec.waiting_on && staged.some(r => r.id === rec.waiting_on) ? undefined : rec.waiting_on);
  if (waitingOn !== rec.waiting_on) {
    if (waitingOn) rec.waiting_on = waitingOn;
    else delete rec.waiting_on;
    saveStagedRecord(dir, rec);
  }
  const suggested_action: UploadAction = blockers.length
    ? "skip"
    : addFormatMatch
    ? "add_format"
    : matches.length || waitsFor
    ? "skip"
    : "add_book";
  const suggested_target = addFormatMatch?.book.id ?? null;

  const allowed_actions: UploadAction[] = ["skip"];
  if (!blockers.length) {
    if (addFormatMatch) allowed_actions.push("add_format");
    allowed_actions.push("add_book");
  }

  const chosenAction: UploadAction = rec.draft.action_explicit && rec.draft.action && allowed_actions.includes(rec.draft.action)
    ? rec.draft.action
    : suggested_action;
  const chosenTarget = chosenAction === "add_format"
    ? (matches.find(m => m.can_add_format && m.book.id === rec.draft.target_book_id)?.book.id ?? suggested_target)
    : null;

  const { sorts, provisional } = estimateAuthorSorts(rec.draft.authors);
  const citekey = proposeCitekey(
    { title: rec.draft.title, authors: rec.draft.authors, authorSorts: sorts, publisher: rec.extracted.publisher, year: rec.draft.year },
    c.citekeyPreset ?? DEFAULT_PRESET,
  );

  return {
    id: rec.id,
    filename: rec.filename,
    ext: rec.ext,
    format: rec.format,
    target_formats: rec.target_formats,
    primary_format: rec.primary_format,
    converts_to: rec.converts_to,
    size: rec.size,
    sha256: rec.sha256,
    staged_at: rec.staged_at,
    staged_by: rec.staged_by,
    problem: rec.problem,
    source: rec.source ?? null,
    extracted: rec.extracted,
    draft: {
      title: rec.draft.title,
      authors: rec.draft.authors,
      editors: editorsAmong(rec.draft.authors, rec.draft.editors ?? []),
      year: rec.draft.year,
      tags: rec.draft.tags,
      action: chosenAction,
      target_book_id: chosenTarget,
    },
    proposed_citekey: { key: citekey.key, blockers: citekey.blockers, provisional },
    contents: stripSketch(uploadContents),
    ...findings,
    content_notes: [...identifierNotes, ...findings.content_notes],
    exact_matches: exactMatches,
    matches,
    /** Books that share an identifier but nothing else (see content_notes): shown, so not news when applying. */
    unrelated_matches: unrelatedMatches.map(b => ({ id: b.id, library: b.library, calibre_id: b.calibre_id, uuid: b.uuid })),
    staged_matches,
    returns_to_intake: returnsToIntake(rec, staged),
    blockers,
    suggested_action,
    suggested_target,
    allowed_actions,
    cover: coverView(config, rec),
    isbn_lookup: isbnLookupView(c, config, rec),
  };
}

/** What the upload page shows about a staged file's cover. */
function coverView(config: Config, rec: StagedUploadRecord) {
  const cover = stagedCover(config, rec);
  if (cover === "pending") return { status: "pending" as const };
  if (cover?.file) {
    return { status: "found" as const, source: cover.source, label: cover.label, page_url: cover.page_url, url: `/api/upload/files/${encodeURIComponent(rec.id)}/cover`, use: rec.draft.use_cover !== false };
  }
  // A failed lookup only gets as far as OTL for a plain cover, so it is shown as one, with the error.
  return { status: cover?.plain || cover?.error ? "plain" as const : "none" as const, error: cover?.error ?? null };
}

/** How much of the staging quota is already used, and which hashes are already staged. */
export function stagedUploadState(config: Config): { files: number; bytes: number; ids: Set<string>; hashes: Map<string, string> } {
  const records = readStagedRecords(uploadDir(config));
  return {
    files: records.length,
    bytes: records.reduce((sum, rec) => sum + rec.size, 0),
    ids: new Set(records.map(rec => rec.id)),
    hashes: new Map(records.map(rec => [rec.sha256, rec.id])),
  };
}

export function listStagedUploads(c: Corpus, config: Config) {
  const records = readStagedRecords(uploadDir(config));
  const books = records.length ? candidateBooks(c) : [];
  const items = records.map(r => evaluateStagedUpload(c, config, r, books, records));
  return {
    items,
    last_scan: c.db.prepare("SELECT value FROM meta WHERE key='last_scan'").pluck().get() ?? null,
    calibre_web_url: config.admin?.calibreWebUrl ?? null,
    writable_library: config.shelvesLibrary,
    max_batch_bytes: MAX_BATCH_BYTES,
  };
}

export interface UploadSelection {
  id: string;
  sha256: string;
  action: "add_book" | "add_format";
  target_book_id?: string | null;
  title?: string;
  authors?: string[];
  editors?: string[];
  year?: number | null;
  tags?: string[];
}

export interface UploadItemPlan {
  id: string;
  filename: string;
  ext: UploadExtension;
  format: string;
  target_formats: string[];
  primary_format: "EPUB" | "PDF";
  converts_to: "EPUB" | "PDF" | null;
  sha256: string;
  size: number;
  action: "add_book" | "add_format";
  target: { id: number; uuid: string; title: string } | null;
  title: string;
  authors: string[];
  /** The names in authors that are editors: recorded in data.db once the book is added. */
  editors?: string[];
  year: number | null;
  tags: string[];
  identifiers?: Record<string, string>;
  printed_isbns?: string[];
  /** The ISBN Calibre gets when it reads none from the file (uploadIsbn). */
  isbn?: string;
  known_matches: { id: number; uuid: string }[];
  /** A cover to set instead of the one Calibre makes (StagedCover); its bytes travel as cover_base64. */
  cover?: { sha256: string; ext: "jpg" | "png"; source: "intake" | "otl"; label: string | null };
  reviewed?: string;
}

export interface UploadBatchPlan {
  library: string;
  items: UploadItemPlan[];
}

export function uploadBatchPlan(c: Corpus, config: Config, selections: UploadSelection[]): UploadBatchPlan {
  if (!selections.length) throw new ToolError("Select at least one staged file to upload.");
  const dir = uploadDir(config);
  const stagedList = readStagedRecords(dir);
  const staged = new Map(stagedList.map(r => [r.id, r]));
  const newBooks: { id: string; filename: string }[] = [];
  const books = candidateBooks(c);
  const seenIds = new Set<string>();
  const seenHashes = new Set<string>();
  const seenTargetFormats = new Set<string>();
  let batchBytes = 0;

  const items: UploadItemPlan[] = selections.map(sel => {
    if (!sel || typeof sel.id !== "string" || typeof sel.sha256 !== "string") {
      throw new ToolError("Invalid upload selection.");
    }
    if (sel.action !== "add_book" && sel.action !== "add_format") {
      throw new ToolError("Choose add_book or add_format for each selected file.");
    }
    if (seenIds.has(sel.id)) throw new ToolError(`File ${sel.id} appears more than once in this batch.`);
    seenIds.add(sel.id);
    const rec = staged.get(sel.id);
    if (!rec || rec.sha256 !== sel.sha256) {
      throw new ToolError("A staged file changed or was removed. Reload and review again.");
    }
    if (seenHashes.has(rec.sha256)) {
      throw new ToolError(`Duplicate file ${rec.filename} appears more than once in this batch.`);
    }
    seenHashes.add(rec.sha256);
    batchBytes += rec.size;
    if (batchBytes > MAX_BATCH_BYTES) throw new ToolError(batchLimitError(batchBytes));

    if (sel.title !== undefined) rec.draft.title = String(sel.title).trim();
    if (Array.isArray(sel.authors)) rec.draft.authors = sel.authors.map(a => String(a).trim()).filter(Boolean);
    if (Array.isArray(sel.editors)) rec.draft.editors = sel.editors.map(a => String(a).trim()).filter(Boolean);
    if (rec.draft.editors) rec.draft.editors = editorsAmong(rec.draft.authors, rec.draft.editors);
    if (sel.year !== undefined) rec.draft.year = sel.year;
    if (Array.isArray(sel.tags)) rec.draft.tags = [...new Set(sel.tags.map(t => String(t).trim()).filter(Boolean))];
    if (sel.target_book_id !== undefined) rec.draft.target_book_id = sel.target_book_id;
    saveStagedRecord(dir, rec);

    const evaluated = evaluateStagedUpload(c, config, rec, books, stagedList);
    if (evaluated.contents_pending.length) {
      throw new ToolError(`The ${evaluated.contents_pending.join(" and ")} contents of ${rec.filename} are still being checked. Wait until the upload page shows them, then preview again.`);
    }
    if (evaluated.blockers.length) {
      throw new ToolError(`${rec.filename}: ${evaluated.blockers.join(" ")}`);
    }
    if (evaluated.isbn_lookup.status === "pending") {
      throw new ToolError(`${rec.filename} is still being looked up by its ISBN. Wait until the upload page shows what was found, then preview again.`);
    }
    if (evaluated.cover.status === "pending") {
      throw new ToolError(`A cover for ${rec.filename} is still being looked for. Wait until the upload page shows it, then preview again.`);
    }

    if (sel.action === "add_format") {
      const targetId = rec.draft.target_book_id ?? evaluated.suggested_target;
      const match = evaluated.matches.find(m => m.book.id === targetId);
      if (!match) {
        throw new ToolError(`${rec.filename}: choose a matching book in ${config.shelvesLibrary} to add the format to.`);
      }
      if (!match.writable) {
        throw new ToolError(`${rec.filename}: ${match.book.id} is not in the writable Calibre library.`);
      }
      if (!match.can_add_format) {
        throw new ToolError(`${rec.filename}: ${match.book.id} already has ${rec.primary_format}.`);
      }
      for (const fmt of match.missing_formats) {
        const key = `${match.book.id}:${fmt}`;
        if (seenTargetFormats.has(key)) {
          throw new ToolError(`More than one uploaded file adds ${fmt} to ${match.book.id}. Choose one.`);
        }
        seenTargetFormats.add(key);
      }
      return {
        id: rec.id,
        filename: rec.filename,
        ext: rec.ext,
        format: rec.format,
        target_formats: rec.target_formats,
        primary_format: rec.primary_format,
        converts_to: rec.converts_to,
        sha256: rec.sha256,
        size: rec.size,
        action: "add_format",
        target: { id: match.book.calibre_id, uuid: match.book.uuid!, title: match.book.title },
        title: match.book.title,
        authors: match.book.authors,
        year: match.book.year,
        tags: [],
        known_matches: [],
      };
    }

    // action === "add_book"
    const title = rec.draft.title.trim();
    if (!title || title.length > 1000 || /[\x00-\x1f]/.test(title)) {
      throw new ToolError(`${rec.filename}: enter a title.`);
    }
    const authors = rec.draft.authors.map(a => a.trim()).filter(Boolean);
    if (!authors.length || authors.length > 100 || authors.some(a => a.length > 300 || /[\x00-\x1f|]/.test(a))) {
      throw new ToolError(`${rec.filename}: enter at least one author.`);
    }
    if (authors.some(a => a.includes("&"))) {
      throw new ToolError(`${rec.filename}: enter each author separately; within one name, use ‘and’ instead of Calibre’s reserved & separator.`);
    }
    if (new Set(authors.map(a => a.toLowerCase())).size !== authors.length) {
      throw new ToolError(`${rec.filename}: an author is listed more than once.`);
    }
    const year = rec.draft.year;
    if (year !== null && (!Number.isInteger(year) || year < 1001 || year > 9999)) {
      throw new ToolError(`${rec.filename}: enter a publication year from 1001 to 9999, or leave it blank.`);
    }
    const tags = rec.draft.tags.filter(Boolean);
    // Two files of one book would become two Calibre records. Add one now; the next preview offers the
    // other as a format of it, or as another edition.
    const twin = newBooks.find(b => evaluated.staged_matches.some(m => m.id === b.id));
    if (twin) {
      throw new ToolError(`${twin.filename} and ${rec.filename} look like the same book, and both would be added as new books. Add one now; after it's applied, the other is offered as a format of it (or add it then as another edition).`);
    }
    newBooks.push({ id: rec.id, filename: rec.filename });
    return {
      id: rec.id,
      filename: rec.filename,
      ext: rec.ext,
      format: rec.format,
      target_formats: rec.target_formats,
      primary_format: rec.primary_format,
      converts_to: rec.converts_to,
      sha256: rec.sha256,
      size: rec.size,
      action: "add_book",
      target: null,
      title,
      authors,
      editors: editorsAmong(authors, rec.draft.editors ?? []),
      year,
      tags,
      identifiers: rec.extracted.identifiers,
      printed_isbns: rec.extracted.printed_isbns,
      ...(uploadIsbn(rec) ? { isbn: uploadIsbn(rec)! } : {}),
      known_matches: [...evaluated.matches.map(m => m.book), ...evaluated.unrelated_matches]
        .filter(b => b.library === config.shelvesLibrary && b.uuid !== null)
        .map(b => ({ id: b.calibre_id, uuid: b.uuid! })),
      ...(rec.cover?.file && rec.cover.sha256 && rec.cover.source && rec.draft.use_cover !== false
        ? { cover: { sha256: rec.cover.sha256, ext: rec.cover.file.endsWith(".png") ? "png" as const : "jpg" as const, source: rec.cover.source, label: rec.cover.label } }
        : {}),
    };
  });

  return { library: config.shelvesLibrary, items };
}

/** Attaches the binary payload of each staged file to the plan sent over SSH stdin (never stored in data.db). */
export function attachUploadPayloads(config: Config, plan: UploadBatchPlan) {
  const dir = uploadDir(config);
  let totalBytes = 0;
  return {
    library: plan.library,
    items: plan.items.map(item => {
      const binPath = path.join(dir, `${item.id}.${item.ext}`);
      if (!fs.existsSync(binPath)) {
        throw new ToolError(`Staged file ${item.filename} is no longer available. Upload it again.`);
      }
      const st = fs.statSync(binPath);
      if (st.size !== item.size || st.size > MAX_UPLOAD_BYTES) {
        throw new ToolError(`Staged file ${item.filename} changed since preview. Preview again.`);
      }
      totalBytes += st.size;
      if (totalBytes > MAX_BATCH_BYTES) throw new ToolError(batchLimitError(totalBytes));
      const data = fs.readFileSync(binPath);
      const actualHash = createHash("sha256").update(data).digest("hex");
      if (actualHash !== item.sha256) {
        throw new ToolError(`Staged file ${item.filename} changed since preview. Preview again.`);
      }
      let cover_base64: string | undefined;
      if (item.cover) {
        const coverPath = path.join(dir, `${item.id}.cover.${item.cover.ext}`);
        const bytes = fs.existsSync(coverPath) ? fs.readFileSync(coverPath) : null;
        if (!bytes || coverSha256(bytes) !== item.cover.sha256) {
          throw new ToolError(`The cover found for ${item.filename} changed since preview. Preview again.`);
        }
        cover_base64 = bytes.toString("base64");
      }
      return { ...item, data_base64: data.toString("base64"), ...(cover_base64 ? { cover_base64 } : {}) };
    }),
  };
}

export function removeAppliedUploads(config: Config, appliedIds: string[]): void {
  for (const id of appliedIds) removeStagedUpload(config, id, { applied: true });
}
