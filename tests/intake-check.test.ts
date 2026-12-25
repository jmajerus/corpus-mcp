import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Config } from "../src/config.js";
import { openDataStore } from "../src/data.js";
import { openDatabase } from "../src/db.js";
import { scanLibraries } from "../src/indexer.js";
import { INTAKE_STATUSES, intakeActivity, intakeFiles, listIntake, scanIntake, stageIntakeBatch } from "../src/intake.js";
import { PdfTimeout, stopPdfWorkers, usePdfWorkers } from "../src/pdf-runner.js";
import { startIntakeCheck, stopIntakeCheck } from "../src/intake-check.js";
import { knownRead, pruneChecks } from "../src/intake-findings.js";
import * as reader from "../src/upload-file.js";
import { checkMetadata, listStagedUploads } from "../src/upload.js";
import { Vocabulary } from "../src/vocabulary.js";
import { makeEpub, makeLibrary, makePdf, tempDir } from "./fixtures.js";

let root: string, books: string, intake: string, outside: string, config: Config, c: any;
const indexedPdf = makePdf({ pages: [["A synthetic book already in the library", "Copyright 2021 by Ada Lovelace"]] });

beforeEach(() => {
  root = tempDir();
  books = path.join(root, "books");
  intake = path.join(root, "intake");
  outside = path.join(root, "outside");
  fs.mkdirSync(intake, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  makeLibrary(books, "main", [
    { id: 1, title: "The Same Book", authors: ["Ada Lovelace"], pubdate: "2021-01-01", files: { pdf: indexedPdf } },
  ]);
  config = {
    booksRoot: books,
    intakeRoot: intake,
    libraries: ["main"],
    excludeTags: [],
    dbPath: path.join(root, "corpus.db"),
    dataDbPath: path.join(root, "data.db"),
    backupDir: path.join(root, "backups"),
    shelvesFile: path.join(root, "shelves.json"),
    shelvesLibrary: "main",
    host: "127.0.0.1",
    port: 0,
    citekeyPreset: "author-year-word",
    vocabularyPath: path.resolve("tests/vocabulary.json"),
  };
  const db = openDatabase(config.dbPath);
  scanLibraries(config, db);
  db.close();
  c = {
    db: openDatabase(config.dbPath, { readonly: true }),
    data: openDataStore(config.dataDbPath),
    booksRoot: books,
    citekeyPreset: "author-year-word",
    vocabulary: Vocabulary.load(config.vocabularyPath),
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  c.db.close();
  c.data.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const write = (name: string, data: Buffer | string) => { fs.mkdirSync(path.dirname(path.join(intake, name)), { recursive: true }); fs.writeFileSync(path.join(intake, name), data); };
const epub = (title: string) => makeEpub(title, [{ title: "One", paragraphs: [`The words of ${title}.`] }]);
const check = async (paths?: string[]) => { const out = startIntakeCheck(c, config, paths); await c.intakeCheck.finished; return out; };
const rowOf = (name: string) => INTAKE_STATUSES.flatMap(status => intakeFiles(c, { status }).items).find(row => row.path === name)!;

it("checks the ready files, saying what needs attention, and stages without reading them again", async () => {
  write("A.epub", epub("The First Book"));
  write("B.epub", epub("The Second Book"));
  await scanIntake(c, config);
  expect(listIntake(c, config).checks).toEqual({ unchecked: 2, attention: 0, ok: 0 });
  expect(rowOf("A.epub").check).toBeNull();
  expect(await check(["A.epub"])).toEqual({ files: 1 });
  expect(rowOf("A.epub")).toMatchObject({ status: "candidate", title: "The First Book", check: { isbn: null, reasons: expect.arrayContaining(["No ISBN found."]) } });
  expect(intakeActivity(c).check).toMatchObject({ progress: null, summary: expect.stringMatching(/^Checked 1 file: 1 to look at\.$/) });
  expect(listIntake(c, config, { check: "attention" }).items.map(i => i.path)).toEqual(["A.epub"]);
  expect(listIntake(c, config, { check: "unchecked" }).items.map(i => i.path)).toEqual(["B.epub"]);
  // With nothing ticked, only what hasn't been checked.
  expect(await check()).toEqual({ files: 1 });
  expect(() => startIntakeCheck(c, config)).toThrow(/Every ready file has been checked/);
  expect(await check(["A.epub"])).toEqual({ files: 1 });

  const known = knownRead(c.data, rowOf("A.epub").sha256!, "A.epub")!;
  known.extracted.title = "From the check";
  c.data.prepare("UPDATE intake_checks SET read = ? WHERE sha256 = ?").run(JSON.stringify(known), rowOf("A.epub").sha256);
  await stageIntakeBatch(c, config, "me@example.com");
  expect(listStagedUploads(c, config).items.map(i => i.draft.title).sort()).toEqual(["From the check", "The Second Book"]);
});

it("keeps findings through a rescan and a move, but not for changed bytes or an older reader", async () => {
  write("A.epub", epub("The First Book"));
  await scanIntake(c, config);
  await check();
  const { sha256 } = rowOf("A.epub");
  c.data.prepare("UPDATE intake_checks SET result = json_set(result, '$.title', 'Found by the check')").run();
  fs.mkdirSync(path.join(intake, "Sorted"));
  fs.renameSync(path.join(intake, "A.epub"), path.join(intake, "Sorted", "A.epub"));
  await scanIntake(c, config);
  expect(rowOf("Sorted/A.epub")).toMatchObject({ title: "Found by the check", check: { reasons: expect.any(Array) } });
  expect(intakeFiles(c, { q: "found by" }).total).toBe(1);
  expect(() => startIntakeCheck(c, config)).toThrow(/Every ready file/);
  // Its title may be guessed from its name, so a renamed file is checked again. So is a copy under another name.
  fs.renameSync(path.join(intake, "Sorted", "A.epub"), path.join(intake, "Sorted", "Renamed.epub"));
  write("Sorted/BA.epub", epub("The First Book"));
  await scanIntake(c, config);
  expect(knownRead(c.data, sha256!, "Renamed.epub")).toBeUndefined();
  expect(listIntake(c, config).checks).toEqual({ unchecked: 2, attention: 0, ok: 0 });
  expect(await check()).toEqual({ files: 2 });
  expect(() => startIntakeCheck(c, config)).toThrow(/Every ready file/);
  fs.rmSync(path.join(intake, "Sorted", "BA.epub"));
  await scanIntake(c, config);
  c.data.prepare("UPDATE intake_checks SET version = 'old'").run();
  expect(rowOf("Sorted/Renamed.epub").check).toBeNull();
  expect(await check()).toEqual({ files: 1 });
  write("Sorted/Renamed.epub", epub("Another Book Entirely"));
  await scanIntake(c, config);
  expect(rowOf("Sorted/Renamed.epub").check).toBeNull();
  c.data.prepare("UPDATE intake_checks SET checked_at = '2020-01-01T00:00:00Z'").run();
  pruneChecks(c.data);
  expect(c.data.prepare("SELECT COUNT(*) FROM intake_checks").pluck().get()).toBe(0);
});

it("sets aside files that are gone, changed or too slow to read, and stops when the share fails", async () => {
  for (const name of ["A", "B", "C", "D", "E"]) write(`${name}.epub`, epub(`Book ${name}`));
  await scanIntake(c, config);
  fs.rmSync(path.join(intake, "A.epub"));
  write("B.epub", epub("Changed since"));
  const real = fs.readFileSync.bind(fs);
  const failing = (name: string, error: Error) => (file: any, ...rest: any[]) => { if (String(file).endsWith(name)) throw error; return (real as any)(file, ...rest); };
  const spy = vi.spyOn(fs, "readFileSync").mockImplementation(failing("C.epub", new PdfTimeout("took too long")) as any);
  await check(["A.epub", "B.epub", "C.epub"]);
  expect(["A.epub", "B.epub"].map(n => [rowOf(n).status, rowOf(n).problem])).toEqual([["problem", expect.stringMatching(/no longer/)], ["problem", expect.stringMatching(/Changed since/)]]);
  expect(rowOf("C.epub")).toMatchObject({ status: "candidate", check: { reasons: [expect.stringMatching(/too long/)] } });
  expect(c.intakeCheck.summary).toBe("Checked 1 file: 1 to look at, and 2 could not be used; see Damaged or DRM.");
  spy.mockImplementation(failing("D.epub", new Error("EIO: i/o error")) as any);
  await check();
  expect(c.intakeCheck.summary).toMatch(/Stopped at D\.epub: EIO/);
  expect([rowOf("D.epub").status, rowOf("D.epub").check, rowOf("E.epub").check]).toEqual(["candidate", null, null]);
  spy.mockRestore();
  expect(await check()).toEqual({ files: 2 });
});

it("waits for other work, refuses a second check, and stops when asked, keeping what it found", async () => {
  for (const name of ["A", "B", "C"]) write(`${name}.epub`, epub(`Book ${name}`));
  await scanIntake(c, config);
  startIntakeCheck(c, config);
  expect(() => startIntakeCheck(c, config)).toThrow(/already being checked/);
  while (c.intakeCheck.progress?.done === 0) await new Promise(resolve => setImmediate(resolve));
  c.writesPaused = "Book upload is running.";
  await expect.poll(() => c.intakeCheck.progress?.phase).toBe("waiting");
  const { done } = c.intakeCheck.progress;
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(c.intakeCheck.progress.done).toBe(done);
  expect(stopIntakeCheck(c)).toEqual({ stopping: true });
  await c.intakeCheck.finished;
  c.writesPaused = undefined;
  expect(c.intakeCheck.summary).toMatch(/Stopped; what was found is kept\.$/);
  expect(stopIntakeCheck(c)).toEqual({ stopping: false });
  expect(await check()).toEqual({ files: 3 - done });
});

it("names a library book with the same ISBN, or title and authors", async () => {
  write("A.epub", epub("The Same Book"));
  await scanIntake(c, config);
  await check();
  expect(rowOf("A.epub").looks_like).toEqual([]);
  c.data.prepare("UPDATE intake_checks SET result = json_set(result, '$.authors', json(?))").run(JSON.stringify(["Lovelace, Ada"]));
  expect(rowOf("A.epub").looks_like).toEqual([{ id: "main:1", title: "The Same Book" }]);
});

it("compares the file with the catalogue, and marks a failed lookup to be tried again", async () => {
  config.isbnLookup = true;
  const isbn = "9780306406157";
  const read = (title: string, authors: string[]) => {
    const r = reader.readUploadData(epub(title), "epub", "A.epub");
    r.extracted.authors = authors;
    r.extracted.identifiers = { isbn };
    return r;
  };
  const answer = { isbn, source: "crossref", title: "The First Book", authors: ["Grace Hopper"], editors: [], year: 1999, publisher: null };
  c.data.prepare("INSERT INTO isbn_lookups (isbn, result, error, looked_up_at) VALUES (?, ?, NULL, ?)").run(isbn, JSON.stringify(answer), new Date().toISOString());
  expect(await checkMetadata(c, config, read("The First Book", ["Hopper, G."]))).toMatchObject({ isbn, reasons: [], failed: false });
  expect(await checkMetadata(c, config, read("The First Book", []))).toMatchObject({ authors: ["Grace Hopper"], reasons: [] });
  expect((await checkMetadata(c, config, read("Unrelated Title", ["Alan Turing"]))).reasons).toEqual([
    `The catalogue gives ISBN ${isbn} to “The First Book”.`, "The file names Alan Turing; the catalogue names Grace Hopper."]);
  c.data.prepare("UPDATE isbn_lookups SET result = NULL, error = 'offline', looked_up_at = ?").run(new Date().toISOString());
  expect(await checkMetadata(c, config, read("The First Book", ["Grace Hopper"]))).toMatchObject({ failed: true, reasons: [expect.stringMatching(/lookup failed \(offline\)/)] });
});

it("takes the ISBN from the book's other format, whichever is checked first", async () => {
  const isbn = "9780306406157";
  // What reading each file gives; checking it again then uses this.
  const reads = async (name: string, authors: string[], own?: string) => {
    write(name, name.endsWith("pdf") ? makePdf({ pages: [[`Words of ${name}`]] }) : epub(`Book ${name}`));
    await scanIntake(c, config);
    await check([name]);
    const { sha256 } = rowOf(name), read = knownRead(c.data, sha256!, name)!;
    Object.assign(read.extracted, { title: "The First Book", authors, identifiers: own ? { isbn: own } : {}, printed_isbns: [] });
    c.data.prepare("UPDATE intake_checks SET read = ? WHERE sha256 = ?").run(JSON.stringify(read), sha256);
  };
  await reads("A.epub", ["Grace Hopper"]);
  await reads("B.pdf", ["Hopper, Grace"], isbn);
  await check(["A.epub"]);
  expect(rowOf("A.epub").check).toMatchObject({ isbn: null, reasons: ["No ISBN found."] });
  await check(["A.epub", "B.pdf"]);
  expect(c.intakeCheck.summary).toBe("Checked 2 files: 0 to look at.");
  expect(rowOf("A.epub").check).toMatchObject({ isbn, isbn_from: "B.pdf", reasons: [] });
  expect(rowOf("B.pdf").check!.isbn_from).toBeUndefined();
  expect(listIntake(c, config).checks).toEqual({ unchecked: 0, attention: 0, ok: 2 });
  await check(["A.epub"]);
  expect(c.intakeCheck.summary).toBe("Checked 1 file: 0 to look at.");
  expect(rowOf("A.epub").check).toMatchObject({ isbn, isbn_from: "B.pdf" });
  // A copy in the same format, or by someone else, gets nothing.
  await reads("D.pdf", ["Grace Hopper"]);
  await reads("E.epub", ["Alan Turing"]);
  await check(["D.pdf", "E.epub"]);
  expect(["D.pdf", "E.epub"].map(name => rowOf(name).check!.isbn)).toEqual([null, null]);
  // Another edition's PDF: no telling which ISBN is right.
  await reads("C.pdf", ["Grace Hopper"], "9780131103627");
  await check(["A.epub", "C.pdf"]);
  expect(c.intakeCheck.summary).toBe("Checked 2 files: 1 to look at.");
  expect(rowOf("A.epub").check).toMatchObject({ isbn: null, reasons: ["No ISBN found."] });
});
