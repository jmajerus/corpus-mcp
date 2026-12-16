import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { storeAnchor, verifyPassage } from "../src/anchors.js";
import type { Config } from "../src/config.js";
import { openDataStore } from "../src/data.js";
import { openDatabase } from "../src/db.js";
import { scanLibraries } from "../src/indexer.js";
import { formatDryRun, labelDryRun } from "../src/label-dry-run.js";
import { fillPdfMakers } from "../src/pdf-makers.js";
import { applyPageLabelPins, pinPageLabels } from "../src/printed-pages.js";
import type { Corpus } from "../src/tools.js";
import { Vocabulary } from "../src/vocabulary.js";
import { makeEpub, makeLibrary, makePdf, tempDir } from "./fixtures.js";

// The Phase 2 dry run (quote-mcp docs/dev-briefs/unpaginated-locators.md §4): what the shared label
// decision would change for the "file" PDFs, changing nothing, and books.pdf_producer / pdf_creator.

const body = (n: number) => Array.from({ length: n }, (_, i) => [`Words of page ${i + 1}, long enough to be a paragraph of a book's body text.`]);

describe("label dry run", () => {
  let root: string;
  let c: Corpus;
  let config: Config;
  const o = { excludeTags: [], zoteroLibrary: "users/1" };

  beforeAll(() => {
    root = tempDir();
    const converted = body(6);
    converted[2] = ["Chapter Two", "It was a dark and stormy night, and the converter had no page numbers to print."];
    makeLibrary(root, "main", [
      { id: 1, title: "Converted", authors: ["A Writer"], files: { pdf: makePdf({ pages: converted, info: { producer: "calibre 7.2.0 [https://calibre-ebook.com]" } }) } },
      // Folios in the foot, which the index's text leaves out: offset 0, then offset 2.
      { id: 2, title: "Same Numbers", authors: ["B Writer"], files: { pdf: makePdf({ pages: body(6), footer: (i) => String(i + 1), info: { producer: "Adobe PDF Library 15.0" } }) } },
      { id: 3, title: "Front Matter", authors: ["C Writer"], files: { pdf: makePdf({ pages: body(8), footer: (i) => (i < 2 ? "" : String(i - 1)), info: { producer: "Adobe PDF Library 15.0" } }) } },
      { id: 4, title: "Pandoc Thing", authors: ["D Writer"], files: { pdf: makePdf({ pages: body(4), info: { creator: "pandoc" } }) } },
      { id: 5, title: "Typeset", authors: ["E Writer"], files: { pdf: makePdf({ pages: body(4), info: { producer: "Adobe PDF Library 15.0" } }) } },
      { id: 6, title: "Labelled", authors: ["F Writer"], files: { pdf: makePdf({ pages: body(3), labels: [[0, "r", 1], [1, "D", 1]], info: { producer: "calibre 7.2.0" } }) } },
      { id: 7, title: "Pinned", authors: ["G Writer"], files: { pdf: makePdf({ pages: body(4), info: { producer: "calibre 7.2.0" } }) } },
      { id: 8, title: "An EPUB", authors: ["H Writer"], files: { epub: makeEpub("An EPUB", [{ title: "One", paragraphs: ["Some text."] }]) } },
    ]);
    config = {
      booksRoot: root, libraries: ["main"], excludeTags: [], dbPath: path.join(root, "corpus.db"), dataDbPath: path.join(root, "data.db"),
      backupDir: path.join(root, "backups"), shelvesFile: path.join(root, "shelves.json"), shelvesLibrary: "main", host: "127.0.0.1", port: 0,
      citekeyPreset: "author-year-word", vocabularyPath: path.join(import.meta.dirname, "vocabulary.json"),
    };
    const db = openDatabase(config.dbPath);
    scanLibraries(config, db);
    c = { db, data: openDataStore(config.dataDbPath), booksRoot: root, vocabulary: Vocabulary.load(config.vocabularyPath) };
    applyPageLabelPins(c.db, c.data, root);
    const v = verifyPassage(c, o, { book: "main:1", text: "It was a dark and stormy night, and the converter had no page numbers to print." }).body as { anchor: unknown };
    expect(storeAnchor(c, o, { quote_id: 1, anchor: v.anchor }).status).toBe(201);
    // A pin waiting for the refresh: the book is left out.
    pinPageLabels(c, { book_id: "main:7", unpaginated: true });
  });

  afterAll(() => {
    c.db.close();
    c.data.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("keeps what made each PDF from its extraction, '' for a field the PDF leaves out, nothing for an EPUB", () => {
    const makers = c.db.prepare("SELECT id, pdf_producer, pdf_creator FROM books WHERE id IN ('main:1', 'main:4', 'main:8') ORDER BY id").all();
    expect(makers).toEqual([
      { id: "main:1", pdf_producer: "calibre 7.2.0 [https://calibre-ebook.com]", pdf_creator: "" },
      { id: "main:4", pdf_producer: "", pdf_creator: "pandoc" },
      { id: "main:8", pdf_producer: null, pdf_creator: null },
    ]);
  });

  it("fills them in for PDFs indexed before, within the refresh's budget", () => {
    c.db.prepare("UPDATE books SET pdf_producer = NULL, pdf_creator = NULL").run();
    expect(fillPdfMakers(c.db, root, { budgetMs: 0 })).toEqual({ read: 0, failed: 0, left: 7 });
    expect(fillPdfMakers(c.db, root)).toEqual({ read: 7, failed: 0, left: 0 });
    expect(c.db.prepare("SELECT pdf_producer FROM books WHERE id = 'main:1'").pluck().get()).toBe("calibre 7.2.0 [https://calibre-ebook.com]");
    expect(c.db.prepare("SELECT COUNT(*) FROM books WHERE pdf_producer IS NULL").pluck().get()).toBe(1);
  });

  it("reports what the decision would change for the file PDFs, from read-only databases", async () => {
    const index = new Database(config.dbPath, { readonly: true });
    const data = new Database(config.dataDbPath, { readonly: true });
    const report = await labelDryRun(index, data, { booksRoot: root });
    index.close();
    data.close();
    const outcome = Object.fromEntries(report.books.map((b) => [b.id, [b.outcome, b.anchors, b.matched ?? null, b.inferred?.offset ?? null, b.needs_margins ?? null]]));
    expect(outcome).toEqual({
      "main:1": ["unpaginated", 1, "calibre", null, null],
      "main:2": ["inferred", 0, null, 0, true],
      "main:3": ["inferred", 0, null, 2, true],
      "main:4": ["hint", 0, "Pandoc", null, null],
      "main:5": ["file", 0, null, null, null],
    });
    // main:6 has page labels and main:8 is an EPUB: neither is a "file" PDF.
    expect(report.scope).toMatchObject({ file_pdfs: 6, examined: 5, skipped: [{ id: "main:7", reason: "a pin is waiting for the refresh" }] });
    const text = formatDryRun(report);
    if (process.env.SHOW) console.log(text);
    expect(text).toContain("(a) tier 1 → unpaginated:            1 / 1");
    expect(text).toContain("main:1  1 quote(s)  Converted");
    expect(text).toContain('1 × Producer "calibre 7.2.0 [https://calibre-ebook.com]"');
    expect(text).toContain("→ inferred, offset ≠ 0:          1 / 0");
  });
});
