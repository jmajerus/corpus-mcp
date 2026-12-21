import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { bookEditors } from "../src/creator-roles.js";
import { openDataStore } from "../src/data.js";
import { openDatabase } from "../src/db.js";
import { catalogueEvidence } from "../src/collectors.js";
import { applyEditorFills, enrichmentReport, fillPlan, libraryFills, runEnrichment } from "../src/enrichment.js";
import { scanLibraries } from "../src/indexer.js";
import { HOST_SPACING_MS, isbnNet } from "../src/isbn-lookup.js";
import { type JobCommands, JobRunner } from "../src/jobs.js";
import { uploadIsbn } from "../src/upload.js";
import { Vocabulary } from "../src/vocabulary.js";
import { makeLibrary, makePdf, tempDir } from "./fixtures.js";

const EDITED = "9783030528287";
const MONOGRAPH = "9781776438884";
const UNKNOWN = "9780306406157";

let root: string, config: Config, c: any, requests: string[];
const realFetch = isbnNet.fetch;
const realSpacing = { ...HOST_SPACING_MS };

/** Crossref knows the edited volume, with its editors; Open Library knows the monograph. */
function fakeCatalogues() {
  isbnNet.fetch = (async (input: string | URL) => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith("https://api.crossref.org/works")) {
      const items = url.includes(EDITED) ? [{
        type: "edited-book", title: ["Towards Interoperable Research Infrastructures"], publisher: "Springer",
        editor: [{ given: "Zhiming", family: "Zhao" }, { given: "Margareta", family: "Hellström" }], published: { "date-parts": [[2020]] },
      }] : [];
      return Response.json({ status: "ok", message: { items } });
    }
    if (url.startsWith("https://openlibrary.org/api/books")) {
      if (url.includes(MONOGRAPH)) {
        return Response.json({ [`ISBN:${MONOGRAPH}`]: { title: "Linguistics for Legal Interpretation", authors: [{ name: "Terrence R. Carney" }], publish_date: "July 2023", publishers: [{ name: "Wits University Press" }] } });
      }
      return Response.json({});
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

const prints = (...isbns: string[]) => ({ pdf: makePdf({ pages: [["Copyright page", ...isbns.map(i => `ISBN ${i}`)], ["Chapter 1 Introduction"]] }) });

beforeEach(() => {
  for (const host of Object.keys(HOST_SPACING_MS)) HOST_SPACING_MS[host] = 0;
  requests = [];
  root = tempDir();
  makeLibrary(root, "main", [
    // No author, year, ISBN or publisher in Calibre; prints the edited volume's ISBN.
    { id: 1, title: "Towards Interoperable Research Infrastructures", files: prints(EDITED) },
    // Calibre has the ISBN; Open Library adds the publisher.
    { id: 2, title: "Linguistics for Legal Interpretation", authors: ["Terrence R. Carney"], pubdate: "2023-07-01", isbn: MONOGRAPH, files: prints() },
    // Prints two ISBNs that belong to other books: nothing is trusted.
    { id: 3, title: "Some Other Book", authors: ["Sam Other"], pubdate: "2010-01-01", files: prints(EDITED, MONOGRAPH) },
    // Prints one ISBN no catalogue knows: the ISBN alone can fill.
    { id: 4, title: "A Lonely Book", authors: ["Lee Lonely"], pubdate: "2011-01-01", files: prints(UNKNOWN) },
    // Calibre's ISBN is the edited volume's, and its authors are the editors.
    { id: 5, title: "Interoperable Infrastructures", authors: ["Zhiming Zhao", "Margareta Hellström"], publisher: "Springer", pubdate: "2020-01-01", isbn: EDITED, files: prints() },
    // Filed in Zotero, which has its year.
    { id: 6, title: "A Filed Book", authors: ["Fay Filed"], files: prints() },
  ]);
  config = {
    booksRoot: root, libraries: ["main"], excludeTags: [], dbPath: path.join(root, "corpus.db"), dataDbPath: path.join(root, "data.db"),
    backupDir: path.join(root, "backups"), shelvesFile: path.join(root, "shelves.json"), shelvesLibrary: "main", host: "127.0.0.1", port: 0,
    citekeyPreset: "author-year-word", vocabularyPath: path.resolve("tests/vocabulary.json"), isbnLookup: true,
  };
  const db = openDatabase(config.dbPath);
  scanLibraries(config, db);
  db.close();
  c = {
    db: openDatabase(config.dbPath, { readonly: true }), data: openDataStore(config.dataDbPath), booksRoot: root,
    citekeyPreset: "author-year-word", vocabulary: Vocabulary.load(config.vocabularyPath),
  };
  c.data.prepare("INSERT INTO zotero_items (key, version, item_type, title, year, calibre_uuid, synced_at) VALUES ('Z1', 1, 'book', 'A Filed Book', 1999, 'uuid-6', ?)")
    .run(new Date().toISOString());
  fakeCatalogues();
});

afterEach(() => {
  isbnNet.fetch = realFetch;
  Object.assign(HOST_SPACING_MS, realSpacing);
  c.db.close(); c.data.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const quiet = () => {};
const fillsOf = (id: string) => libraryFills(c, config).find(b => b.book_id === id)?.fills ?? {};

describe("the library pass", () => {
  it("stamps each finding with its collector's version and input, and doesn't look a book up twice", async () => {
    const first = await runEnrichment(c, config, quiet);
    expect(first).toMatchObject({ catalogue: 5, chosen: 3 });
    const rows = c.data.prepare("SELECT calibre_uuid, collector, version FROM metadata_findings ORDER BY calibre_uuid, collector").all();
    expect(rows).toContainEqual({ calibre_uuid: "uuid-1", collector: "catalogue", version: 1 });
    expect(rows).toContainEqual({ calibre_uuid: "uuid-1", collector: "printed_isbn", version: 1 });

    requests.length = 0;
    const again = await runEnrichment(c, config, quiet);
    expect(again).toMatchObject({ printed_isbn: 0, catalogue: 0 });
    expect(requests).toEqual([]);

    // An older collector version is gathered again, for that book only (the lookup itself comes from the cache).
    c.data.prepare("UPDATE metadata_findings SET version = 0 WHERE calibre_uuid = 'uuid-2' AND collector = 'catalogue'").run();
    expect(await runEnrichment(c, config, quiet)).toMatchObject({ catalogue: 1 });
    expect(requests).toEqual([]);
  });

  it("stops looking up when its time is up, and the next pass carries on", async () => {
    const logs: string[] = [];
    const cut = await runEnrichment(c, config, t => logs.push(t), { budgetMs: -1 });
    expect(cut).toMatchObject({ catalogue: 0, remaining: 5 });
    expect(logs.join("")).toMatch(/5 still to look up/);
    expect(await runEnrichment(c, config, quiet)).toMatchObject({ catalogue: 5 });
  });

  it("gathers only printed ISBNs when lookups are off", async () => {
    config.isbnLookup = false;
    expect(await runEnrichment(c, config, quiet)).toMatchObject({ printed_isbn: 6, catalogue: 0 });
    expect(requests).toEqual([]);
    expect(fillsOf("main:4").isbn).toEqual({ value: UNKNOWN, source: "printed" });
  });
});

describe("fills", () => {
  beforeEach(async () => { await runEnrichment(c, config, quiet); });

  it("fills only empty fields, from evidence still tied to the book", () => {
    expect(fillsOf("main:1")).toEqual({
      isbn: expect.objectContaining({ value: EDITED, source: "crossref", isbn: EDITED }),
      year: { value: 2020, source: "crossref", isbn: EDITED },
      authors: { value: ["Zhiming Zhao", "Margareta Hellström"], source: "crossref", isbn: EDITED, editors: ["Zhiming Zhao", "Margareta Hellström"] },
      publisher: { value: "Springer", source: "crossref", isbn: EDITED },
    });
    expect(fillsOf("main:2")).toEqual({ publisher: { value: "Wits University Press", source: "openlibrary", isbn: MONOGRAPH } });
    expect(fillsOf("main:3")).toEqual({});
    expect(fillsOf("main:4")).toEqual({ isbn: { value: UNKNOWN, source: "printed" } });
    expect(fillsOf("main:5")).toEqual({ editors: { value: ["Zhiming Zhao", "Margareta Hellström"], source: "crossref", isbn: EDITED } });
    expect(fillsOf("main:6")).toEqual({ year: { value: 1999, source: "zotero" } });

    const report = enrichmentReport(c, config);
    expect(report.counts).toEqual({ isbn: 2, year: 2, authors: 1, publisher: 2, editors: 1 });
    expect(report.collectors.find(s => s.name === "catalogue")).toMatchObject({ applicable: 5, current: 5, stale: 0, found: 3 });
  });

  it("records the catalogue's editors among a book's authors, once", () => {
    expect(applyEditorFills(c, config, ["main:5", "main:4"], "me@example.com")).toEqual({ marked: 1 });
    expect(bookEditors(c.data, "uuid-5", ["Zhiming Zhao", "Margareta Hellström"])).toEqual(["Zhiming Zhao", "Margareta Hellström"]);
    expect(fillsOf("main:5")).toEqual({});
    expect(c.data.prepare("SELECT kind, detail FROM changes").all()).toEqual([{ kind: "editors_set", detail: "Zhiming Zhao; Margareta Hellström (from Crossref)" }]);
  });

  it("plans only the fields chosen that are still empty, with values worked out again", () => {
    const plan = fillPlan(c, config, [{ book_id: "main:1", fields: ["year", "authors"] }, { book_id: "main:3", fields: ["isbn"] }, { book_id: "main:4", fields: ["isbn", "year"] }]);
    expect(plan.books).toEqual([
      { calibre_id: 1, uuid: "uuid-1", title: "Towards Interoperable Research Infrastructures", before: { isbn: null, year: null, authors: [], publisher: null },
        set: { year: 2020, authors: ["Zhiming Zhao", "Margareta Hellström"] }, sources: { year: "crossref", authors: "crossref" }, editors: ["Zhiming Zhao", "Margareta Hellström"] },
      { calibre_id: 4, uuid: "uuid-4", title: "A Lonely Book", before: { isbn: null, year: 2011, authors: ["Lee Lonely"], publisher: null },
        set: { isbn: UNKNOWN }, sources: { isbn: "printed" } },
    ]);
    expect(() => fillPlan(c, config, [{ book_id: "main:3", fields: ["isbn"] }])).toThrow(/None of the chosen books/);
  });

  it("previews a fill here and sends exactly that plan to Calibre, then records what was filled", async () => {
    let sent: any = null, refreshes = 0;
    const commands: JobCommands = {
      refresh: async () => { refreshes++; },
      calibre: async (command, stdin, log) => {
        expect(command).toBe("metadata-fill-apply");
        sent = JSON.parse(stdin!);
        log("@@change " + JSON.stringify({ calibre_id: 1, uuid: "uuid-1", title: "Towards Interoperable Research Infrastructures",
          metadata_filled: { before: { authors: ["Unknown"], year: null }, after: { authors: ["Zhiming Zhao", "Margareta Hellström"], year: 2020 } } }) + "\n");
        log("@@change " + JSON.stringify({ calibre_id: 4, uuid: "uuid-4", title: "A Lonely Book", metadata_fill_skipped: "Its ISBN, year, authors or publisher changed in Calibre since the preview. Preview again." }) + "\n");
      },
    };
    const r = new JobRunner(c, config, commands);
    const wait = async (id: number) => {
      for (let i = 0; i < 200; i++) { const j = r.get(id); if (j.status !== "running") return j; await new Promise(ok => setTimeout(ok, 10)); }
      throw new Error("Timed out");
    };
    const preview = await wait(r.start("fill", "preview", { fill: [{ book_id: "main:1", fields: ["year", "authors"] }, { book_id: "main:4", fields: ["isbn"] }] }, "me@example.com"));
    expect(preview.status, preview.log).toBe("succeeded");
    expect(preview.items.map(it => [it.calibre_id, it.metadata_fill?.set])).toEqual([[1, { year: 2020, authors: ["Zhiming Zhao", "Margareta Hellström"] }], [4, { isbn: UNKNOWN }]]);
    expect(sent).toBeNull();

    const apply = await wait(r.start("fill", "apply", { previewOf: preview.id }, "me@example.com"));
    expect(apply.status, apply.log).toBe("succeeded");
    expect(sent.books.map((b: any) => b.calibre_id)).toEqual([1, 4]);
    expect(refreshes).toBe(1);
    expect(c.data.prepare("SELECT kind, book_id FROM changes WHERE job_id = ?").all(apply.id)).toEqual([{ kind: "metadata_filled", book_id: "main:1" }]);
    expect(c.data.prepare("SELECT field, value FROM sync_baselines WHERE calibre_uuid = 'uuid-1' ORDER BY field").all())
      .toEqual([{ field: "authors", value: '["Zhiming Zhao","Margareta Hellström"]' }, { field: "year", value: "2020" }]);
    expect(bookEditors(c.data, "uuid-1", ["Zhiming Zhao", "Margareta Hellström"])).toEqual(["Zhiming Zhao", "Margareta Hellström"]);
  });
});

describe("evidence with a failure beside it", () => {
  it("keeps a failed lookup's error when a later ISBN is chosen, so the book is looked at again", async () => {
    const fetchBefore = isbnNet.fetch;
    isbnNet.fetch = (async (input: string | URL, init?: RequestInit) =>
      String(input).includes(UNKNOWN) ? new Response("down", { status: 503 }) : fetchBefore(input, init)) as typeof fetch;
    const evidence = await catalogueEvidence(c.data, [UNKNOWN, EDITED], { title: "Towards Interoperable Research Infrastructures" });
    expect(evidence.chosen).toMatchObject({ isbn: EDITED, basis: "title" });
    expect(evidence.error).toMatch(/503/);
  });

  it("uses a title-matched printed ISBN's record when Calibre has another ISBN the catalogues don't know", async () => {
    c.db.close();
    const meta = new Database(path.join(root, "main", "metadata.db"));
    meta.prepare("INSERT INTO identifiers (book, type, val) VALUES (1, 'isbn', ?)").run(UNKNOWN);
    meta.close();
    const db = openDatabase(config.dbPath);
    scanLibraries(config, db);
    db.close();
    c.db = openDatabase(config.dbPath, { readonly: true });
    await runEnrichment(c, config, quiet);
    // The same work in another format: its year, authors and publisher hold; Calibre's ISBN stays.
    expect(Object.keys(fillsOf("main:1")).sort()).toEqual(["authors", "publisher", "year"]);
  });
});

describe("the ISBN a new book is uploaded with", () => {
  const rec = (identifiers: Record<string, string>, printed: string[], found?: string) =>
    ({ extracted: { identifiers, printed_isbns: printed }, ...(found ? { isbn_lookup: { found: { isbn: found } } } : {}) }) as any;
  it("is the catalogue's, the file's own, or the only one printed; never a guess among several", () => {
    expect(uploadIsbn(rec({ isbn: UNKNOWN }, [UNKNOWN, EDITED], EDITED))).toBe(EDITED);
    expect(uploadIsbn(rec({ isbn: MONOGRAPH }, [UNKNOWN, EDITED]))).toBe(MONOGRAPH);
    expect(uploadIsbn(rec({ isbn: UNKNOWN }, [UNKNOWN]))).toBe(UNKNOWN);
    expect(uploadIsbn(rec({ isbn: UNKNOWN }, [UNKNOWN, EDITED]))).toBeNull();
    expect(uploadIsbn(rec({}, []))).toBeNull();
  });
});

describe("tools/calibre-metadata-fill.py", () => {
  const UUID = (n: number) => `${String(n).repeat(8)}-aaaa-aaaa-aaaa-aaaaaaaaaaaa`;
  let dir: string, pyRoot: string, lib: string, backups: string;
  beforeEach(() => {
    dir = tempDir();
    pyRoot = path.join(dir, "py"); lib = path.join(dir, "main"); backups = path.join(dir, "backups");
    for (const d of ["calibre", "calibre/db"]) { fs.mkdirSync(path.join(pyRoot, d), { recursive: true }); fs.writeFileSync(path.join(pyRoot, d, "__init__.py"), ""); }
    // A Calibre API over a JSON file, so each run sees the last one's writes.
    fs.writeFileSync(path.join(pyRoot, "calibre/db/legacy.py"), `from contextlib import nullcontext
import datetime, json, pathlib
class LibraryDatabase:
 def __init__(self, library):
  self.file = pathlib.Path(library) / 'books.json'; self.new_api = self; self.write_lock = nullcontext()
  self.books = {int(k): v for k, v in json.loads(self.file.read_text()).items()}
 def close(self): self.file.write_text(json.dumps(self.books))
 def has_id(self, i): return i in self.books
 def field_for(self, f, i):
  v = self.books[i].get(f)
  if f == 'pubdate': return datetime.datetime(v or 101, 1, 1)
  if f == 'authors': return tuple(v or ['Unknown'])
  return v
 def set_field(self, f, m):
  for i, v in m.items(): self.books[i][f] = v.year if f == 'pubdate' else v
 def author_sort_from_authors(self, a): return ' & '.join(a)
`);
    fs.mkdirSync(path.join(lib, "Unknown/One (1)"), { recursive: true });
    fs.writeFileSync(path.join(lib, "Unknown/One (1)/one.pdf"), "pdf");
    fs.writeFileSync(path.join(lib, "books.json"), JSON.stringify({
      1: { uuid: UUID(1), path: "Unknown/One (1)", identifiers: {}, publisher: null, authors: null, pubdate: null },
      2: { uuid: UUID(2), path: "B/Two (2)", identifiers: { isbn: MONOGRAPH }, publisher: null, authors: ["Bo Two"], pubdate: 2001 },
    }));
    const meta = new Database(path.join(lib, "metadata.db"));
    meta.exec("CREATE TABLE t (x)"); meta.close();
    fs.mkdirSync(backups);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const run = (books: unknown[]) => spawnSync("python3", ["-B", path.resolve("tools/calibre-metadata-fill.py"), lib, "--apply"], {
    input: JSON.stringify({ library: "main", books }), encoding: "utf8", env: { ...process.env, PYTHONPATH: pyRoot, CORPUS_BACKUP_DIR: backups },
  });
  const events = (out: string) => out.split("\n").filter(l => l.startsWith("@@change ")).map(l => JSON.parse(l.slice(9)));

  it("fills a book's empty fields while they are as previewed, and leaves a changed book alone", () => {
    const one = { calibre_id: 1, uuid: UUID(1), title: "One", before: { isbn: null, year: null, authors: ["Unknown"], publisher: null },
      set: { isbn: EDITED, year: 2020, authors: ["Zhiming Zhao", "Margareta Hellström"], publisher: "Springer" } };
    // Someone set its year in Calibre since the preview.
    const two = { calibre_id: 2, uuid: UUID(2), title: "Two", before: { isbn: MONOGRAPH, year: null, authors: ["Bo Two"], publisher: null }, set: { publisher: "Wits" } };
    const result = run([one, two]);
    expect(result.status, result.stderr).toBe(0);
    expect(events(result.stdout)).toEqual([
      expect.objectContaining({ calibre_id: 2, metadata_fill_skipped: expect.stringMatching(/changed in Calibre since the preview/) }),
      expect.objectContaining({ calibre_id: 1, metadata_filled: {
        before: { isbn: null, year: null, authors: ["Unknown"], publisher: null },
        after: { isbn: EDITED, year: 2020, authors: ["Zhiming Zhao", "Margareta Hellström"], publisher: "Springer" } } }),
    ]);
    const books = JSON.parse(fs.readFileSync(path.join(lib, "books.json"), "utf8"));
    expect(books[2].publisher).toBeNull();
    const saved = fs.readdirSync(backups);
    expect(saved.some(n => /^metadata\.db\.before-fill-.*\.files$/.test(n))).toBe(true);
    expect(fs.existsSync(path.join(backups, saved.find(n => n.endsWith(".files"))!, "1", "one.pdf"))).toBe(true);

    // Applied again, the book is no longer as previewed: nothing is overwritten.
    const again = run([one]);
    expect(events(again.stdout)).toEqual([expect.objectContaining({ calibre_id: 1, metadata_fill_skipped: expect.any(String) })]);
  });

  it("refuses a plan that would replace a value", () => {
    const over = run([{ calibre_id: 2, uuid: UUID(2), title: "Two", before: { isbn: MONOGRAPH, year: 2001, authors: ["Bo Two"], publisher: null }, set: { isbn: EDITED } }]);
    expect(over.status).toBe(1);
    expect(over.stderr.trim()).toBe("Book 2: an ISBN fills only an empty ISBN, and must be a valid ISBN-13.");
    const authors = run([{ calibre_id: 2, uuid: UUID(2), title: "Two", before: { isbn: MONOGRAPH, year: 2001, authors: ["Bo Two"], publisher: null }, set: { authors: ["X Y"] } }]);
    expect(authors.status).toBe(1);
    expect(authors.stderr.trim()).toBe("Book 2: authors fill only a book whose author is unknown.");
  });
});
