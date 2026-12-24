import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readCatalogue } from "./calibre.js";
import type { Config } from "./config.js";
import type { DataStore } from "./data.js";
import { normal, normalAuthorsKey } from "./duplicates.js";
import { CHECK_JOIN, CHECK_VERSION, type CheckResult, checkCounts, knownRead, pruneChecks } from "./intake-findings.js";
import { isbn13, validIsbn } from "./isbn.js";
import { type Corpus, type IntakeProgress, ToolError } from "./tools.js";
import {
  MAX_BATCH_BYTES,
  MAX_STAGED_FILES,
  MAX_STAGED_TOTAL_BYTES,
  MAX_UPLOAD_BYTES,
  UPLOAD_EXTENSIONS,
  type UploadExtension,
  clearStagedUploads,
  readUpload,
  removeStagedUpload,
  sniffUpload,
  stageFile,
  stagedUploadState,
} from "./upload.js";

export const INTAKE_STATUSES = ["present", "candidate", "staged", "applied", "skipped", "problem", "too_large", "absent"] as const;
export type IntakeStatus = (typeof INTAKE_STATUSES)[number];

const GENERIC_TAGS = new Set(["ebooks", "ebook", "books", "book", "downloads", "download", "documents", "docs"]);
const HEADER_EXTS = new Set<UploadExtension>(["epub", "mobi", "azw", "azw3", "prc", "kfx", "kfx-zip"]);

export interface IntakeFile {
  path: string;
  size: number;
  mtime_ms: number;
  sha256: string | null;
  status: IntakeStatus;
  title: string | null;
  authors: string[];
  problem: string | null;
  staged_id: string | null;
  book_id: string | null;
  seen_at: string;
  /** What Check files found; null when it hasn't been checked. */
  check: CheckResult & { checked_at: string } | null;
  /** Library books it looks like, worked out now from what the check found. */
  looks_like: { id: string; title: string }[];
}

interface IntakeDbRow {
  path: string;
  size: number;
  mtime_ms: number;
  sha256: string | null;
  status: IntakeStatus;
  title: string | null;
  authors: string | null;
  problem: string | null;
  staged_id: string | null;
  book_id: string | null;
  seen_at: string;
}

/** Folder names under the file become suggested tags. They are not used to decide identity. */
export function intakeTags(relPath: string): string[] {
  const tags: string[] = [];
  for (const part of relPath.split("/").slice(0, -1)) {
    const tag = part.replace(/[\x00-\x1f]/g, "").replace(/_/g, " ").replace(/,/g, " ").replace(/\s+/g, " ").trim();
    if (!tag || tag.length > 40 || GENERIC_TAGS.has(tag.toLowerCase())) continue;
    if (tags.some(existing => existing.toLowerCase() === tag.toLowerCase())) continue;
    tags.push(tag);
    if (tags.length >= 5) break;
  }
  return tags;
}

function inside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

/**
 * The real intake directory, or why it cannot be scanned. Refuses a root that is the book
 * mirror, inside it, or a parent of it. Symlinks are resolved before the check.
 */
export function assertIntakeRoot(config: Pick<Config, "intakeRoot" | "booksRoot">): string {
  if (!config.intakeRoot) {
    throw new ToolError("Intake is off. Mount the master ebook directory read-only and set CORPUS_INTAKE_ROOT.");
  }
  let root: string;
  try {
    root = fs.realpathSync(config.intakeRoot);
    if (!fs.statSync(root).isDirectory()) throw new Error("not a directory");
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError(`CORPUS_INTAKE_ROOT is not a directory: ${config.intakeRoot}`);
  }
  let books = path.resolve(config.booksRoot);
  try { books = fs.realpathSync(config.booksRoot); } catch { /* the mirror may be absent in a test */ }
  if (root === books || inside(books, root) || inside(root, books)) {
    throw new ToolError("CORPUS_INTAKE_ROOT must be outside the book mirror (CORPUS_BOOKS_ROOT). Mount the master directory somewhere else.");
  }
  return root;
}

export function intakeAvailability(config: Pick<Config, "intakeRoot" | "booksRoot">): { enabled: boolean; root: string | null; error: string | null } {
  if (!config.intakeRoot) return { enabled: false, root: null, error: null };
  try {
    return { enabled: true, root: assertIntakeRoot(config), error: null };
  } catch (error) {
    return { enabled: true, root: config.intakeRoot, error: (error as Error).message };
  }
}

function uploadExt(name: string): UploadExtension | null {
  const lower = name.toLowerCase();
  return UPLOAD_EXTENSIONS.find(ext => lower.endsWith(`.${ext}`)) ?? null;
}

function filenameTitle(name: string, ext: UploadExtension): string {
  const stem = name.slice(0, name.length - ext.length - 1).replace(/_/g, " ").replace(/\s+/g, " ").trim();
  return (stem || name).slice(0, 1000);
}

function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("error", reject);
    stream.on("data", chunk => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function readHead(file: string, bytes: number): Promise<Buffer> {
  const handle = await fs.promises.open(file, "r");
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(bytes), 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

interface WalkedFile { rel: string; real: string; size: number; mtimeMs: number; ext: UploadExtension }

/**
 * Ebook files under root. Directory symlinks are not followed. A symlink whose target leaves root is ignored.
 * Each call is awaited: root is a network share, where a folder not looked at lately takes many seconds.
 * `found` is told the number of files so far.
 */
export async function walkIntake(root: string, found: (files: number) => void = () => {}): Promise<{ files: WalkedFile[]; outside: number; unreadable: number }> {
  const files: WalkedFile[] = [];
  let outside = 0;
  let unreadable = 0;
  const seenDirs = new Set<string>();
  try { seenDirs.add(await fs.promises.realpath(root)); } catch { seenDirs.add(root); }
  const queue = [root];
  const queueDir = async (full: string, name: string): Promise<void> => {
    if (name.startsWith("_")) return;
    let real: string;
    try { real = await fs.promises.realpath(full); } catch { unreadable++; return; }
    if (!inside(root, real)) { outside++; return; }
    if (seenDirs.has(real)) return;
    seenDirs.add(real);
    queue.push(full);
  };
  while (queue.length) {
    found(files.length);
    const dir = queue.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      unreadable++;
      continue;
    }
    for (const entry of entries) {
      found(files.length);
      if (entry.name === "." || entry.name === "..") continue;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let real: string;
        try { real = await fs.promises.realpath(full); } catch { unreadable++; continue; }
        if (!inside(root, real)) { outside++; continue; }
        let st: fs.Stats;
        try { st = await fs.promises.stat(real); } catch { unreadable++; continue; }
        if (st.isDirectory()) { await queueDir(full, entry.name); continue; }
        const ext = uploadExt(entry.name);
        if (!ext || !st.isFile()) continue;
        const rel = path.relative(root, full).split(path.sep).join("/");
        if (!rel || rel.startsWith("..")) { outside++; continue; }
        files.push({ rel, real, size: st.size, mtimeMs: Math.round(st.mtimeMs), ext });
        continue;
      }
      if (entry.isDirectory()) {
        await queueDir(full, entry.name);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = uploadExt(entry.name);
      if (!ext) continue;
      let st: fs.Stats;
      try { st = await fs.promises.stat(full); } catch { unreadable++; continue; }
      const rel = path.relative(root, full).split(path.sep).join("/");
      if (!rel || rel.startsWith("..")) continue;
      files.push({ rel, real: full, size: st.size, mtimeMs: Math.round(st.mtimeMs), ext });
    }
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { files, outside, unreadable };
}

const INTAKE_PAUSE = "An intake scan is running. Stage or skip files after it finishes.";
const ROOT_KEY = "intake_root";

export function assertIntakeIdle(c: Corpus): void {
  const busy = c.intakePaused ?? c.intakeStaging;
  if (busy) throw new ToolError(busy);
}

/**
 * Remembers the canonical intake directory. A different mount reuses relative paths, so the
 * previous ledger is dropped rather than treated as the same files.
 */
export function adoptIntakeRoot(c: Corpus, config: Config): { root: string; reset: boolean } {
  const root = assertIntakeRoot(config);
  const stored = c.data.prepare("SELECT value FROM meta WHERE key = ?").pluck().get(ROOT_KEY) as string | undefined;
  if (stored === root) return { root, reset: false };
  if (stored) c.data.prepare("DELETE FROM intake_files").run();
  c.data.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(ROOT_KEY, root);
  return { root, reset: Boolean(stored) };
}

/** Libraries on the book mirror, including one the index skipped because every book is excluded or the library is not in `CORPUS_LIBRARIES`. */
function catalogueLibraries(c: Corpus, config: Config): string[] {
  const names = new Set<string>();
  const add = (name: string) => {
    if (name && !name.includes("/") && !name.includes("\\") && !name.includes("\0") && name !== "." && name !== "..") names.add(name);
  };
  for (const name of config.libraries) add(name);
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(c.booksRoot, { withFileTypes: true }); } catch { entries = []; }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    try {
      if (fs.statSync(path.join(c.booksRoot, entry.name, "metadata.db")).isFile()) add(entry.name);
    } catch { /* not a Calibre library */ }
  }
  return [...names];
}

/** SHA-256 of every Calibre format file, not only the one format the index selected. */
async function libraryHashes(c: Corpus, config: Config): Promise<Map<string, string>> {
  const byHash = new Map<string, string>();
  const add = (hash: string | null | undefined, bookId: string) => {
    if (hash && !byHash.has(hash)) byHash.set(hash, bookId);
  };
  for (const row of c.db.prepare("SELECT id, sha256 FROM books WHERE sha256 IS NOT NULL").all() as { id: string; sha256: string }[]) {
    add(row.sha256, row.id);
  }
  const cached = c.data.prepare("SELECT sha256 FROM intake_format_hashes WHERE stamp = ?").pluck();
  const store = c.data.prepare("INSERT OR REPLACE INTO intake_format_hashes (stamp, sha256) VALUES (?, ?)");
  for (const library of catalogueLibraries(c, config)) {
    let catalogue;
    try { catalogue = readCatalogue(path.join(c.booksRoot, library)); }
    catch { continue; }
    for (const entry of catalogue) {
      const bookId = `${library}:${entry.metadata.calibreId}`;
      for (const rel of Object.values(entry.files)) {
        const full = path.join(c.booksRoot, library, rel);
        let st: fs.Stats;
        try { st = fs.statSync(full); } catch { continue; }
        if (!st.isFile()) continue;
        const stamp = `${library}/${rel.split(path.sep).join("/")}|${st.size}|${Math.round(st.mtimeMs)}`;
        let hash = cached.get(stamp) as string | undefined;
        if (!hash) {
          try { hash = await hashFile(full); } catch { continue; }
          store.run(stamp, hash);
        }
        add(hash, bookId);
      }
    }
  }
  return byHash;
}

function reconcileStaged(c: Corpus, config: Config): void {
  const live = stagedUploadState(config).ids;
  const rows = c.data.prepare("SELECT path, staged_id FROM intake_files WHERE status = 'staged'").all() as { path: string; staged_id: string | null }[];
  const revert = c.data.prepare("UPDATE intake_files SET status = 'candidate', staged_id = NULL, seen_at = ? WHERE path = ?");
  const now = new Date().toISOString();
  for (const row of rows) {
    if (!row.staged_id || !live.has(row.staged_id)) revert.run(now, row.path);
  }
}

const UPSERT = `
INSERT INTO intake_files (path, size, mtime_ms, sha256, status, title, authors, problem, staged_id, book_id, seen_at)
VALUES (@path, @size, @mtime_ms, @sha256, @status, @title, @authors, @problem, @staged_id, @book_id, @seen_at)
ON CONFLICT(path) DO UPDATE SET
  size = excluded.size, mtime_ms = excluded.mtime_ms, sha256 = excluded.sha256, status = excluded.status,
  title = excluded.title, authors = excluded.authors, problem = excluded.problem,
  staged_id = excluded.staged_id, book_id = excluded.book_id, seen_at = excluded.seen_at`;

interface Classified {
  status: IntakeStatus;
  sha256: string | null;
  title: string | null;
  authors: string[];
  problem: string | null;
  book_id: string | null;
}

async function classifyFile(file: WalkedFile, byHash: Map<string, string>): Promise<Classified> {
  const title = filenameTitle(path.posix.basename(file.rel), file.ext);
  if (file.size > MAX_UPLOAD_BYTES) {
    return { status: "too_large", sha256: null, title, authors: [], problem: "Larger than 250 MB, so it cannot be staged.", book_id: null };
  }
  if (file.size === 0) {
    return { status: "problem", sha256: null, title, authors: [], problem: "The file is empty.", book_id: null };
  }
  // A PDF is only hashed and its header checked; the others are read for their title and authors, in the
  // worker thread that reads files for staging.
  const header = HEADER_EXTS.has(file.ext);
  const { sha256, read } = header
    ? await readUpload({ source: file.real, filename: path.posix.basename(file.rel), ext: file.ext })
    : { sha256: await hashFile(file.real), read: null };
  const bookId = byHash.get(sha256);
  if (bookId) return { status: "present", sha256, title, authors: [], problem: null, book_id: bookId };
  const { problem } = read?.sniff ?? sniffUpload(await readHead(file.real, 1024), file.ext);
  return {
    status: problem ? "problem" : "candidate",
    sha256,
    title: read?.extracted.title.slice(0, 1000) || title,
    authors: read?.extracted.authors ?? [],
    problem,
    book_id: null,
  };
}

export interface IntakeScanSummary {
  root: string;
  seen: number;
  unchanged: number;
  outside: number;
  unreadable: number;
  counts: Record<IntakeStatus, number>;
  /** Files the ledger had not seen (or had marked absent), by the status this scan gave them. */
  added: Record<IntakeStatus, number>;
  /** Files whose size or modification time changed since the last scan, so they were checked again. */
  changed: Record<IntakeStatus, number>;
}

const SINCE_LABELS: Partial<Record<IntakeStatus, string>> = {
  candidate: "to review",
  present: "already in the library",
  problem: "damaged or blocked",
  too_large: "too large",
};

/** "21 (20 to review, 1 already in the library)" for the new-since-last-scan line. */
function sinceCounts(counts: Record<IntakeStatus, number>): string {
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const parts = (Object.keys(SINCE_LABELS) as IntakeStatus[])
    .filter(status => counts[status])
    .map(status => `${counts[status]} ${SINCE_LABELS[status]}`);
  return `${total} (${parts.join(", ")})`;
}

/** The scan job's line saying what is new or changed since the previous scan. */
export function sinceLastScanLine(added: Record<IntakeStatus, number>, changed: Record<IntakeStatus, number>): string {
  const sum = (counts: Record<IntakeStatus, number>) => Object.values(counts).reduce((a, b) => a + b, 0);
  if (!sum(added) && !sum(changed)) return "No new or changed files since the last scan.\n";
  return [
    sum(added) ? `New since the last scan: ${sinceCounts(added)}.` : "",
    sum(changed) ? `Changed since the last scan: ${sinceCounts(changed)}.` : "",
  ].filter(Boolean).join(" ") + "\n";
}

/** Hash ebook files under the intake root and record which bytes are already indexed. Does not copy or add anything. */
export async function scanIntake(c: Corpus, config: Config, log: (text: string) => void = () => {}): Promise<IntakeScanSummary> {
  const previousPause = c.intakePaused;
  c.intakePaused = INTAKE_PAUSE;
  const progress: IntakeProgress = { kind: "scan", phase: "library", done: 0, total: null };
  c.intakeProgress = progress;
  try {
    const adopted = adoptIntakeRoot(c, config);
    const root = adopted.root;
    if (adopted.reset) log("The intake directory changed, so the previous ledger was cleared.\n");
    reconcileStaged(c, config);
    const byHash = await libraryHashes(c, config);
    progress.phase = "listing";
    const walked = await walkIntake(root, files => { progress.done = files; });
    Object.assign(progress, { phase: "checking", done: 0, total: walked.files.length });
    const live = stagedUploadState(config).ids;
    const existing = new Map(
      (c.data.prepare("SELECT * FROM intake_files").all() as IntakeDbRow[]).map(row => [row.path, row]),
    );
    const upsert = c.data.prepare(UPSERT);
    // A stage or skip that landed after the snapshot (status or staged_id changed) is left alone.
    const touch = c.data.prepare(`
      UPDATE intake_files SET status = ?, book_id = ?, staged_id = ?, seen_at = ?
      WHERE path = ? AND status = ? AND staged_id IS ?`);
    const currentRow = c.data.prepare("SELECT status, staged_id FROM intake_files WHERE path = ?");
    const now = () => new Date().toISOString();
    let unchanged = 0;
    let seen = 0;
    const added = emptyCounts();
    const changed = emptyCounts();
    const seenPaths = new Set<string>();
    for (const file of walked.files) {
      progress.done = seen;
      seen++;
      seenPaths.add(file.rel);
      const row = existing.get(file.rel);
      const held = row && row.status !== "absent" && row.size === file.size && row.mtime_ms === file.mtimeMs && (row.sha256 !== null || row.status === "too_large");
      if (held && row) {
        let status = row.status;
        let bookId = row.book_id;
        let stagedId = row.staged_id;
        if (status === "staged" && (!stagedId || !live.has(stagedId))) {
          status = "candidate";
          stagedId = null;
        }
        if (status !== "staged" && status !== "applied") {
          if (row.sha256 && byHash.has(row.sha256)) {
            status = "present";
            bookId = byHash.get(row.sha256) ?? bookId;
            stagedId = null;
          } else if (status === "present") {
            status = "candidate";
            bookId = null;
            stagedId = null;
          }
        }
        touch.run(status, bookId, stagedId, now(), file.rel, row.status, row.staged_id);
        unchanged++;
      } else {
        const current = currentRow.get(file.rel) as { status: IntakeStatus; staged_id: string | null } | undefined;
        if (current?.status === "staged" && current.staged_id) removeStagedUpload(config, current.staged_id);
        const since = !row || row.status === "absent" ? added : changed;
        try {
          progress.file = file.rel;
          const classified = await classifyFile(file, byHash);
          upsert.run({
            path: file.rel,
            size: file.size,
            mtime_ms: file.mtimeMs,
            sha256: classified.sha256,
            status: classified.status,
            title: classified.title,
            authors: JSON.stringify(classified.authors),
            problem: classified.problem,
            staged_id: null,
            book_id: classified.book_id,
            seen_at: now(),
          });
          since[classified.status]++;
          if (classified.status === "problem" || classified.status === "too_large") {
            log(`${classified.status === "too_large" ? "too large" : "problem"}  ${file.rel}${classified.problem ? `: ${classified.problem}` : ""}\n`);
          }
        } catch (error) {
          upsert.run({
            path: file.rel, size: file.size, mtime_ms: file.mtimeMs, sha256: null, status: "problem",
            title: filenameTitle(path.posix.basename(file.rel), file.ext), authors: "[]",
            problem: (error as Error).message, staged_id: null, book_id: null, seen_at: now(),
          });
          since.problem++;
          log(`problem  ${file.rel}: ${(error as Error).message}\n`);
        }
      }
      progress.file = undefined;
      if (seen % 50 === 0) log(`Scanned ${seen} files…\n`);
      await new Promise(resolve => setImmediate(resolve));
    }
    const hide = c.data.prepare(`
      UPDATE intake_files SET status = 'absent', seen_at = ?
      WHERE path = ? AND status IN ('candidate', 'problem', 'too_large')`);
    let missing = 0;
    for (const rel of c.data.prepare("SELECT path FROM intake_files WHERE status IN ('candidate', 'problem', 'too_large')").pluck().all() as string[]) {
      if (!seenPaths.has(rel)) { hide.run(now(), rel); missing++; }
    }
    pruneChecks(c.data);
    const counts = statusCounts(c.data);
    log(`Scanned ${seen} ebook files (${unchanged} unchanged). ` +
      `${counts.present} already in the library, ${counts.candidate} to review, ${counts.staged} staged on the Upload page, ` +
      `${counts.problem} damaged or blocked, ${counts.too_large} too large` +
      (missing ? `, ${missing} no longer on the NAS` : "") + ". " +
      (walked.outside ? `Ignored ${walked.outside} symlink${walked.outside === 1 ? "" : "s"} that left the mount. ` : "") +
      (walked.unreadable ? `${walked.unreadable} path${walked.unreadable === 1 ? "" : "s"} could not be read. ` : "") +
      `Nothing was copied.\n`);
    log(sinceLastScanLine(added, changed));
    return { root, seen, unchanged, outside: walked.outside, unreadable: walked.unreadable, counts, added, changed };
  } finally {
    c.intakePaused = previousPause;
    c.intakeProgress = undefined;
  }
}

function statusCounts(data: DataStore): Record<IntakeStatus, number> {
  const counts = emptyCounts();
  for (const row of data.prepare("SELECT status, COUNT(*) AS n FROM intake_files GROUP BY status").all() as { status: IntakeStatus; n: number }[]) {
    if (row.status in counts) counts[row.status] = row.n;
  }
  return counts;
}

function emptyCounts(): Record<IntakeStatus, number> {
  return { present: 0, candidate: 0, staged: 0, applied: 0, skipped: 0, problem: 0, too_large: 0, absent: 0 };
}

type CheckedDbRow = IntakeDbRow & { check_result: string | null; checked_at: string | null };
const CHECKED_ROWS = `SELECT f.*, k.result AS check_result, k.checked_at FROM intake_files f ${CHECK_JOIN}`;

function presentRows(c: Corpus, rows: CheckedDbRow[]): IntakeFile[] {
  const similar = rows.some(row => row.check_result && row.status === "candidate") ? libraryLookup(c) : null;
  return rows.map(({ check_result, checked_at, ...row }) => {
    let authors: string[] = [];
    try { authors = row.authors ? JSON.parse(row.authors) as string[] : []; } catch { authors = []; }
    const check = check_result ? { ...JSON.parse(check_result) as CheckResult, checked_at: checked_at! } : null;
    return { ...row, authors, check, looks_like: check && similar && row.status === "candidate" ? similar(row.title, authors, check.isbn) : [] };
  });
}

type LibraryLookup = (title: string | null, authors: string[], isbn: string | null) => { id: string; title: string }[];
const lookups = new WeakMap<Corpus["db"], { version: number; lookup: LibraryLookup }>();

/**
 * Finds indexed books with a file's ISBN, or its title and authors. Only a hint: the Upload page compares
 * more, and the library may change before then, so it is never saved.
 */
function libraryLookup(c: Corpus): LibraryLookup {
  // The page asks every second while files are checked; the index changes only when it is refreshed.
  const version = c.db.pragma("data_version", { simple: true }) as number, kept = lookups.get(c.db);
  if (kept?.version === version) return kept.lookup;
  const byKey = new Map<string, { id: string; title: string }[]>();
  const add = (key: string | null, book: { id: string; title: string }) => { if (key) byKey.set(key, [...byKey.get(key) ?? [], book]); };
  const isbnKey = (raw: string | null) => { const valid = raw && validIsbn(raw); return valid ? `isbn ${isbn13(valid)}` : null; };
  const nameKey = (title: string | null, authors: string[]) => {
    const t = normal(title ?? ""), a = normalAuthorsKey(authors);
    return t && a ? `name ${t}|${a}` : null;
  };
  for (const b of c.db.prepare("SELECT id, title, authors, isbn FROM books").all() as { id: string; title: string; authors: string; isbn: string | null }[]) {
    const book = { id: b.id, title: b.title };
    add(isbnKey(b.isbn), book);
    add(nameKey(b.title, JSON.parse(b.authors) as string[]), book);
  }
  const lookup: LibraryLookup = (title, authors, isbn) => [...new Set([isbnKey(isbn), nameKey(title, authors)].flatMap(key => (key && byKey.get(key)) || []))].slice(0, 3);
  lookups.set(c.db, { version, lookup });
  return lookup;
}

/** The state of these files now, for a page that shows them while they are being checked. */
export function intakeRows(c: Corpus, paths: string[]) {
  const get = c.data.prepare(`${CHECKED_ROWS} WHERE f.path = @path`);
  const rows = paths.map(rel => get.get({ version: CHECK_VERSION, path: safeRelative(rel) }) as CheckedDbRow | undefined).filter(row => !!row);
  return { items: presentRows(c, rows), checks: checkCounts(c.data), counts: statusCounts(c.data) };
}

/** What the Intake page follows while anything runs. */
export function intakeActivity(c: Corpus) {
  const check = c.intakeCheck;
  return { progress: c.intakeProgress ?? null, check: check ? { progress: check.progress, stopping: check.stopping, summary: check.summary } : null };
}

/** Filters of the ready list by what Check files found. */
const CHECK_FILTERS: Record<string, string> = { unchecked: "k.sha256 IS NULL", attention: "k.attention = 1", ok: "k.attention = 0" };

export function listIntake(c: Corpus, config: Config, query: { status?: string; check?: string; q?: string; limit?: number; offset?: number } = {}) {
  const availability = intakeAvailability(config);
  let reset = false;
  if (availability.enabled && !availability.error) {
    reset = adoptIntakeRoot(c, config).reset;
    if (!reset) reconcileStaged(c, config);
  }
  const counts = statusCounts(c.data);
  const status = query.status && (INTAKE_STATUSES as readonly string[]).includes(query.status) ? query.status : "candidate";
  const where = ["f.status = @status"];
  const params: Record<string, unknown> = { status, version: CHECK_VERSION };
  const check = status === "candidate" && query.check && Object.hasOwn(CHECK_FILTERS, query.check) ? query.check : null;
  if (check) where.push(CHECK_FILTERS[check]);
  if (query.q?.trim()) {
    where.push("(lower(f.path) LIKE @q OR lower(COALESCE(f.title, '')) LIKE @q)");
    params.q = `%${query.q.trim().toLowerCase()}%`;
  }
  const filtered = `WHERE ${where.join(" AND ")}`;
  const total = c.data.prepare(`SELECT COUNT(*) FROM intake_files f ${CHECK_JOIN} ${filtered}`).pluck().get(params) as number;
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
  const offset = Math.max(query.offset ?? 0, 0);
  const items = presentRows(c, c.data.prepare(`${CHECKED_ROWS} ${filtered} ORDER BY f.path LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit, offset }) as CheckedDbRow[]);
  const staging = stagedUploadState(config);
  return {
    ...availability,
    counts,
    total,
    status,
    check_filter: check,
    checks: checkCounts(c.data),
    limit,
    offset,
    items,
    reset,
    ...intakeActivity(c),
    staging: { files: staging.files, bytes: staging.bytes, max_files: MAX_STAGED_FILES, max_bytes: MAX_STAGED_TOTAL_BYTES },
  };
}

export function safeRelative(rel: string): string {
  if (!rel || rel.includes("\0") || rel.startsWith("/") || rel.includes("\\")) throw new ToolError("Choose a file from the intake list.");
  const parts = rel.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) throw new ToolError("Choose a file from the intake list.");
  return parts.join("/");
}

/** The real path of a file in the intake directory. Asynchronous, since the directory is a network share. */
export async function resolveIntakeFile(root: string, rel: string): Promise<string> {
  const safe = safeRelative(rel);
  const full = path.resolve(root, ...safe.split("/"));
  const back = path.relative(root, full);
  if (!back || back.startsWith("..") || path.isAbsolute(back)) throw new ToolError("Choose a file from the intake list.");
  let real: string;
  try { real = await fs.promises.realpath(full); } catch (error) {
    // Any other failure is the share's, not the file's.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new ToolError(`${safe} is no longer in the intake directory.`);
  }
  if (!inside(root, real)) throw new ToolError(`${safe} is outside the intake directory.`);
  return real;
}

export interface StageIntakeOptions {
  maxFiles?: number;
  maxBytes?: number;
  /** Only these files of the intake list, instead of the next ready ones. */
  paths?: string[];
}

/**
 * Copy the next ready files, or the ones chosen, into upload staging, stopping at the staging quota. Does not modify the NAS copy.
 * The files are read and copied in a worker thread, one at a time, so the server keeps answering; a scan, a
 * skip, a second batch or clearing staging is refused until this one ends. Removing or applying a staged file
 * isn't, so what is staged is read again after each file. A file that can't be read ends the batch (`stopped`
 * says why) and stays on the ready list: the share may be down, which is no fault of the file's.
 */
export async function stageIntakeBatch(c: Corpus, config: Config, actor?: string, limits: StageIntakeOptions = {}) {
  assertIntakeIdle(c);
  c.intakeStaging = "Files are being staged from the intake directory. Try again when that finishes.";
  try {
    return await stageBatch(c, config, actor, limits);
  } finally {
    c.intakeStaging = undefined;
    c.intakeProgress = undefined;
  }
}

async function stageBatch(c: Corpus, config: Config, actor: string | undefined, limits: StageIntakeOptions) {
  const root = adoptIntakeRoot(c, config).root;
  reconcileStaged(c, config);
  const maxFiles = limits.maxFiles ?? MAX_STAGED_FILES;
  const maxBytes = limits.maxBytes ?? MAX_STAGED_TOTAL_BYTES;
  let state = stagedUploadState(config);
  // One preview holds 250 MB. Leave the rest of the 500 MB staging room for the next batch.
  const storageRoom = () => maxBytes - state.bytes;
  const previewRoom = () => MAX_BATCH_BYTES - state.bytes;
  const chosen = limits.paths && new Set(limits.paths.map(safeRelative));
  const ready = () => (c.data.prepare("SELECT * FROM intake_files WHERE status = 'candidate' ORDER BY path").all() as IntakeDbRow[])
    .filter(row => !chosen || chosen.has(row.path));
  const rows = ready();
  if (chosen && !rows.length) throw new ToolError("None of the chosen files are ready to stage any more. Reload the list and choose again.");
  if (!rows.length) return { staged: 0, linked: 0, remaining: 0, problems: 0 };
  const mark = c.data.prepare("UPDATE intake_files SET status = 'staged', staged_id = ?, seen_at = ? WHERE path = ?");
  const note = c.data.prepare("UPDATE intake_files SET status = 'problem', problem = ?, seen_at = ? WHERE path = ?");
  const now = () => new Date().toISOString();
  // What will fit, worked out ahead for the progress shown. The loop decides for itself: a file that turns out
  // to be damaged leaves room for another, and one removed meanwhile does too.
  const fits = { files: 0, bytes: 0 }, counted = new Set(state.hashes.keys());
  for (const row of rows) {
    if (row.sha256 && counted.has(row.sha256)) continue;
    if (state.files + fits.files >= maxFiles || row.size > Math.min(storageRoom(), Math.max(0, previewRoom())) - fits.bytes) continue;
    fits.files++;
    fits.bytes += row.size;
    if (row.sha256) counted.add(row.sha256);
  }
  const progress: IntakeProgress = { kind: "stage", phase: "staging", done: 0, total: fits.files, bytes: 0, total_bytes: fits.bytes };
  c.intakeProgress = progress;
  let staged = 0;
  let linked = 0;
  let stopped: string | undefined;
  for (const row of rows) {
    if (row.sha256 && state.hashes.has(row.sha256)) {
      mark.run(state.hashes.get(row.sha256), now(), row.path);
      linked++;
      continue;
    }
    if (state.files >= maxFiles || row.size > Math.min(storageRoom(), Math.max(0, previewRoom()))) continue;
    let real: string | null = null;
    progress.file = row.path;
    progress.total = Math.max(progress.total!, progress.done + 1);
    progress.total_bytes = Math.max(progress.total_bytes!, progress.bytes! + row.size);
    try {
      real = await resolveIntakeFile(root, row.path).catch((error: Error) => {
        if (!(error instanceof ToolError)) throw error;
        note.run(error.message, now(), row.path);
        return null;
      });
      if (!real) continue;
      const st = await fs.promises.stat(real);
      const record = st.size === row.size && Math.round(st.mtimeMs) === row.mtime_ms && row.sha256
        ? await stageFile(c, config, real, row.sha256, actor, { filename: path.posix.basename(row.path), sourceDir: path.dirname(real), tags: intakeTags(row.path), known: knownRead(c.data, row.sha256, path.posix.basename(row.path)) })
        : null;
      if (!record) {
        note.run("Changed since the last scan. Scan again before staging it.", now(), row.path);
        continue;
      }
      mark.run(record.id, now(), row.path);
      staged++;
    } catch (error) {
      // The file itself went meanwhile; anything else may be the share's fault.
      const source = real;
      if (source && await fs.promises.stat(source).then(() => false, (e: NodeJS.ErrnoException) => e.code === "ENOENT")) {
        note.run(`${row.path} is no longer in the intake directory.`, now(), row.path);
        continue;
      }
      stopped = error instanceof ToolError ? error.message
        : `${row.path} could not be read (${(error as Error).message}), so staging stopped there. If the NAS is working, leave that file on the NAS and stage the rest.`;
      break;
    } finally {
      state = stagedUploadState(config);
      progress.done++;
      progress.bytes! += row.size;
    }
  }
  if (stopped && !staged && !linked) throw new ToolError(stopped);
  const remaining = c.data.prepare("SELECT COUNT(*) FROM intake_files WHERE status = 'candidate'").pluck().get() as number;
  const waiting = ready().length;
  if (!staged && !linked && waiting) {
    throw new ToolError(previewRoom() < storageRoom()
      ? `None of the ${chosen ? "chosen" : "ready"} files fit in this preview. Preview and apply the files already staged (250 MB at a time), then stage more.`
      : `None of the ${chosen ? "chosen" : "ready"} files fit in the remaining staging room. Apply or clear staged files on the Upload page first.`);
  }
  return {
    staged, linked, remaining,
    // Found damaged, changed or gone.
    problems: rows.length - staged - linked - waiting,
    // Of the chosen files: those there was no room for (or after the one that stopped it), and those not on the ready list.
    ...(chosen ? { chosen: { waiting, not_ready: chosen.size - rows.length } } : {}),
    ...(stopped ? { stopped } : {}),
  };
}

/** Remember that these files should stay on the NAS. Does not delete them. */
export function skipIntakeFiles(c: Corpus, config: Config, paths: string[]): { skipped: number } {
  assertIntakeIdle(c);
  adoptIntakeRoot(c, config);
  const update = c.data.prepare(`
    UPDATE intake_files SET status = 'skipped', seen_at = ?
    WHERE path = ? AND status IN ('candidate', 'problem', 'too_large')`);
  const now = new Date().toISOString();
  let skipped = 0;
  for (const rel of paths) {
    skipped += update.run(now, safeRelative(rel)).changes;
  }
  return { skipped };
}

/** After a successful upload apply, the NAS paths that were staged are recorded as added. */
export function markIntakeApplied(data: DataStore, library: string, items: { calibre_id?: number; upload_applied?: { id: string } }[]): void {
  const stmt = data.prepare("UPDATE intake_files SET status = 'applied', book_id = COALESCE(?, book_id), seen_at = ? WHERE staged_id = ?");
  const now = new Date().toISOString();
  for (const item of items) {
    const id = item.upload_applied?.id;
    if (!id) continue;
    const bookId = Number.isInteger(item.calibre_id) ? `${library}:${item.calibre_id}` : null;
    stmt.run(bookId, now, id);
  }
}

/**
 * Offer files that were left on the NAS again. Each goes back to the status the scan gave it: a file
 * too large to stage or with a recorded problem returns to that list, not to the ready list.
 */
export function unskipIntakeFiles(c: Corpus, config: Config, paths: string[]): { restored: number } {
  assertIntakeIdle(c);
  adoptIntakeRoot(c, config);
  const update = c.data.prepare(`
    UPDATE intake_files SET seen_at = @now, status = CASE
      WHEN size > @maxBytes THEN 'too_large'
      WHEN problem IS NOT NULL OR sha256 IS NULL THEN 'problem'
      ELSE 'candidate' END
    WHERE path = @path AND status = 'skipped'`);
  const now = new Date().toISOString();
  let restored = 0;
  for (const rel of paths) {
    restored += update.run({ now, maxBytes: MAX_UPLOAD_BYTES, path: safeRelative(rel) }).changes;
  }
  return { restored };
}

/**
 * Staged intake files cleared from the Upload page while waiting on a pair that was applied: they go back
 * on the review list (status candidate, no staged id), to be staged again with the next batch.
 */
export function returnIntakeStaging(data: DataStore, stagedIds: string[]): { returned: number } {
  const now = new Date().toISOString();
  const back = data.prepare("UPDATE intake_files SET status = 'candidate', staged_id = NULL, seen_at = ? WHERE status = 'staged' AND staged_id = ?");
  let returned = 0;
  for (const id of stagedIds) returned += back.run(now, id).changes;
  return { returned };
}

/**
 * Removes every staged file, for the Upload page. Files waiting on an applied pair go back on the review list;
 * the rest are left on the NAS. Refused while a batch is being staged, which would go on adding files.
 */
export function clearStaging(c: Corpus, config: Config): { cleared: number; returned_to_intake: number } {
  if (c.intakeStaging) throw new ToolError(c.intakeStaging);
  const { cleared, returned } = clearStagedUploads(config);
  const back = returnIntakeStaging(c.data, returned).returned;
  skipIntakeStaging(c.data);
  return { cleared, returned_to_intake: back };
}

/**
 * A staged upload was removed on the Upload page before Apply. Removing is a decision about the file,
 * so its NAS path is recorded as left on the NAS rather than offered again in the next batch;
 * the Intake page can offer it again.
 */
export function skipIntakeStaging(data: DataStore, stagedId?: string): { skipped: number } {
  const now = new Date().toISOString();
  const info = stagedId
    ? data.prepare("UPDATE intake_files SET status = 'skipped', staged_id = NULL, seen_at = ? WHERE status = 'staged' AND staged_id = ?").run(now, stagedId)
    : data.prepare("UPDATE intake_files SET status = 'skipped', staged_id = NULL, seen_at = ? WHERE status = 'staged'").run(now);
  return { skipped: info.changes };
}
