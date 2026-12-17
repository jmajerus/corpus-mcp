import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Anchor, anchorChanges, reanchorAnchors, storeAnchor, verifyPassage } from "../src/anchors.js";
import type { Config } from "../src/config.js";
import { openDataStore } from "../src/data.js";
import { openDatabase } from "../src/db.js";
import { scanLibraries } from "../src/indexer.js";
import { formatDryRun, labelDryRun } from "../src/label-backfill.js";
import { decideFromFile, writeDecision } from "../src/label-decision.js";
import { fillPdfMakers } from "../src/pdf-makers.js";
import { applyPageLabelPins, bookOutline, pinPageLabels } from "../src/printed-pages.js";
import type { Corpus } from "../src/tools.js";
import { Vocabulary } from "../src/vocabulary.js";
import { makeEpub, makeLibrary, makePdf, tempDir } from "./fixtures.js";

// Phase 3 of quote-mcp's unpaginated-locators brief (§9b): a PDF's labels are decided when it is extracted,
// with its margins, and the PDFs indexed before that are decided by a backfill (dry run first).

const body = (n: number) => Array.from({ length: n }, (_, i) => [`Words of page ${i + 1}, long enough to be a paragraph of a book's body text.`]);
const CONVERTED = "It was a dark and stormy night, and the converter had no page numbers to print.";
const SHIFTED = "Words of page 6, long enough to be a paragraph of a book's body text.";

const sourceOf = (db: Database.Database, id: string) => db.prepare("SELECT label_source FROM books WHERE id = ?").pluck().get(id);
const labelsOf = (db: Database.Database, id: string) => db.prepare("SELECT label FROM pages WHERE book_id = ? ORDER BY page_index").pluck().all(id);

describe("label decision and backfill", () => {
  let root: string;
  let c: Corpus;
  let config: Config;
  const o = { excludeTags: [], zoteroLibrary: "users/1" };
  const legacy = ["main:1", "main:2", "main:3", "main:4", "main:5", "main:7", "main:9"];

  beforeAll(() => {
    root = tempDir();
    const converted = body(6);
    converted[2] = ["Chapter Two", CONVERTED];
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
      // Two folios of three agree (main:51, main:686 in the library): below the bar.
      { id: 9, title: "Weak Folios", authors: ["I Writer"], files: { pdf: makePdf({ pages: body(40), footer: (i) => (i === 19 ? "5" : i === 20 ? "6" : i === 29 ? "35" : ""), info: { producer: "pypdf" } }) } },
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
  });

  afterAll(() => {
    c.db.close();
    c.data.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("decides each PDF's labels when it is extracted, from its margins, with tier 1 on", () => {
    expect(Object.fromEntries(["main:1", "main:2", "main:3", "main:4", "main:5", "main:6", "main:8", "main:9"].map((id) => [id, sourceOf(c.db, id)]))).toEqual({
      "main:1": "unpaginated", "main:2": "inferred", "main:3": "inferred", "main:4": "file", "main:5": "file", "main:6": "pdf", "main:8": "unpaginated", "main:9": "file",
    });
    expect(labelsOf(c.db, "main:1")).toEqual([null, null, null, null, null, null]);
    expect(labelsOf(c.db, "main:3")).toEqual([null, null, "1", "2", "3", "4", "5", "6"]);
    expect(JSON.parse(c.db.prepare("SELECT label_decision FROM books WHERE id = 'main:9'").pluck().get() as string))
      .toMatchObject({ source: "file", inferred: { offset: 15, evidence: { folios: 2, folios_checked: 3 } } });
  });

  it("keeps what made each PDF from its extraction, '' for a field the PDF leaves out, nothing for an EPUB", () => {
    const makers = c.db.prepare("SELECT id, pdf_producer, pdf_creator FROM books WHERE id IN ('main:1', 'main:4', 'main:8') ORDER BY id").all();
    expect(makers).toEqual([
      { id: "main:1", pdf_producer: "calibre 7.2.0 [https://calibre-ebook.com]", pdf_creator: "" },
      { id: "main:4", pdf_producer: "", pdf_creator: "pandoc" },
      { id: "main:8", pdf_producer: null, pdf_creator: null },
    ]);
  });

  it("fills in the makers for PDFs indexed before, within the refresh's budget", () => {
    c.db.prepare("UPDATE books SET pdf_producer = NULL, pdf_creator = NULL").run();
    expect(fillPdfMakers(c.db, root, { budgetMs: 0 })).toEqual({ read: 0, failed: 0, left: 8 });
    expect(fillPdfMakers(c.db, root)).toEqual({ read: 8, failed: 0, left: 0 });
    expect(c.db.prepare("SELECT pdf_producer FROM books WHERE id = 'main:1'").pluck().get()).toBe("calibre 7.2.0 [https://calibre-ebook.com]");
  });

  it("leaves a converter's PDF as file with tier 1 off", () => {
    const off = openDatabase(path.join(root, "off.db"));
    scanLibraries({ ...config, dbPath: path.join(root, "off.db"), autoUnpaginated: false }, off);
    expect(sourceOf(off, "main:1")).toBe("file");
    expect(JSON.parse(off.prepare("SELECT label_decision FROM books WHERE id = 'main:1'").pluck().get() as string))
      .toMatchObject({ source: "file", unpaginated_hint: true, detected: { tier: 1, producer: "calibre" } });
    off.close();
  });

  describe("on an index from before the decision", () => {
    let quotes: Record<string, Anchor>;

    beforeAll(() => {
      // As the live index was: "file", positions as labels, no decision; quotes saved with no page.
      for (const id of legacy) {
        c.db.prepare("UPDATE books SET label_source = 'file', label_decision = NULL WHERE id = ?").run(id);
        c.db.prepare("UPDATE pages SET label = CAST(page_index + 1 AS TEXT) WHERE book_id = ?").run(id);
      }
      const save = (quoteId: number, book: string, text: string) => {
        const v = verifyPassage(c, o, { book, text }).body as { anchor: Anchor };
        expect(v.anchor).toMatchObject({ page_label: null, label_source: "file" });
        expect(storeAnchor(c, o, { quote_id: quoteId, anchor: v.anchor }).status).toBe(201);
        return v.anchor;
      };
      quotes = { converted: save(1, "main:1", CONVERTED), shifted: save(2, "main:3", SHIFTED) };
      // A pin waiting for the refresh: the book is left out.
      pinPageLabels(c, { book_id: "main:7", unpaginated: true });
    });

    it("reports what the decision would change, from read-only databases", async () => {
      const index = new Database(config.dbPath, { readonly: true });
      const data = new Database(config.dataDbPath, { readonly: true });
      const report = await labelDryRun(index, data, { booksRoot: root });
      index.close();
      data.close();
      const outcome = Object.fromEntries(report.books.map((b) => [b.id, [b.outcome, b.anchors, b.matched ?? null, b.inferred?.offset ?? null]]));
      expect(outcome).toEqual({
        "main:1": ["unpaginated", 1, "calibre", null],
        "main:2": ["inferred", 0, null, 0],
        "main:3": ["inferred", 1, null, 2],
        "main:4": ["hint", 0, "Pandoc", null],
        "main:5": ["file", 0, null, null],
        "main:9": ["below_bar", 0, null, 15],
      });
      expect(report).toMatchObject({ applied: false, scope: { file_pdfs: 7, examined: 6, skipped: [{ id: "main:7", reason: "a pin is waiting for the refresh" }] } });
      expect(sourceOf(c.db, "main:1")).toBe("file");
      const text = formatDryRun(report);
      expect(text).toContain("(a) tier 1 → unpaginated:            1 / 1");
      expect(text).toContain("main:1  1 quote(s)  Converted");
      expect(text).toContain('1 × Producer "calibre 7.2.0 [https://calibre-ebook.com]"');
      expect(text).toContain("→ inferred, offset ≠ 0:          1 / 1");
      expect(text).toContain("below the bar, stays file:       1 / 0");
      expect(text).toMatch(/main:9 {2}Weak Folios {2}— offset 15; contents 0\/0 spanning 0%, folios 2\/3/);
    });

    it("writes each decision with apply and relabels its quotes' anchors, once", async () => {
      const since = (anchorChanges(c, "0").body as { last: number }).last;
      const report = await labelDryRun(c.db, c.data, { booksRoot: root, apply: true });
      expect(report.applied).toBe(true);
      expect(Object.fromEntries(report.books.map((b) => [b.id, b.applied]))).toEqual({
        "main:1": { pages: 6, anchors: 1 }, "main:2": { pages: 0, anchors: 0 }, "main:3": { pages: 8, anchors: 1 },
        "main:4": { pages: 0, anchors: 0 }, "main:5": { pages: 0, anchors: 0 }, "main:9": { pages: 0, anchors: 0 },
      });
      expect([1, 2, 3, 4, 5, 9].map((n) => sourceOf(c.db, `main:${n}`))).toEqual(["unpaginated", "inferred", "inferred", "file", "file", "file"]);
      expect(labelsOf(c.db, "main:3")).toEqual([null, null, "1", "2", "3", "4", "5", "6"]);
      const changes = (anchorChanges(c, String(since)).body as { changes: { quote_id: number; kind: string; anchor: Anchor }[] }).changes;
      expect(changes.map((ch) => [ch.quote_id, ch.kind, ch.anchor.label_source, ch.anchor.page_label])).toEqual([
        [1, "reanchored", "unpaginated", null],
        [2, "reanchored", "inferred", "4"],
      ]);
      // Every "file" book left has its decision now: nothing to do again.
      expect((await labelDryRun(c.db, c.data, { booksRoot: root, apply: true })).scope).toMatchObject({ file_pdfs: 1, examined: 0 });
    });

    it("says in the outline where each PDF's labels come from", () => {
      expect(bookOutline(c, "main:1").page_labels).toMatchObject({ source: "unpaginated", detected: { tier: 1, producer: "calibre" }, note: expect.stringMatching(/^Made by calibre, a converter/) });
      expect(bookOutline(c, "main:3").page_labels).toMatchObject({ source: "inferred", inferred: { offset: 2 }, note: expect.stringContaining("No one has checked them") });
      expect(bookOutline(c, "main:4").page_labels).toMatchObject({ source: "file", unpaginated_hint: true, note: expect.stringContaining("Pandoc, which made it") });
      // Below the bar: the numbering read with the margins is offered as a pin to check.
      expect(bookOutline(c, "main:9").page_labels).toMatchObject({ source: "file", inferred: { offset: 15, suggested_pin: { file_page: 16, page_label: "1" } }, note: expect.stringContaining('page_label "1"') });
    });

    it("leaves the anchors to the next refresh when the backfill stops after a book's decision", async () => {
      // main:3 back as it was, its quote too; then only its decision written, as if the backfill stopped there.
      c.db.prepare("UPDATE books SET label_source = 'file', label_decision = NULL WHERE id = 'main:3'").run();
      c.db.prepare("UPDATE pages SET label = CAST(page_index + 1 AS TEXT) WHERE book_id = 'main:3'").run();
      reanchorAnchors(c.db, c.data);
      const since = (anchorChanges(c, "0").body as { last: number }).last;
      writeDecision(c.db, "main:3", decideFromFile(root, { file_path: c.db.prepare("SELECT file_path FROM books WHERE id = 'main:3'").pluck().get() as string, sha256: null }, true)!.decision);
      expect((await labelDryRun(c.db, c.data, { booksRoot: root, apply: true, bookIds: ["main:3"] })).books).toEqual([]);
      expect(reanchorAnchors(c.db, c.data).reanchored).toBe(1);
      const changes = (anchorChanges(c, String(since)).body as { changes: { quote_id: number; anchor: Anchor }[] }).changes;
      expect(changes.map((ch) => [ch.quote_id, ch.anchor.label_source, ch.anchor.page_label])).toEqual([[2, "inferred", "4"]]);
    });

    it("finishes a pin clear that stopped before its row was removed, and leaves no pinned source behind", () => {
      pinPageLabels(c, { book_id: "main:5", file_page: 1, page_label: "1" });
      applyPageLabelPins(c.db, c.data, root);
      expect(sourceOf(c.db, "main:5")).toBe("pinned");
      pinPageLabels(c, { book_id: "main:5", clear: true });
      c.data.exec("CREATE TRIGGER stop_clear BEFORE DELETE ON page_label_pins BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
      expect(() => applyPageLabelPins(c.db, c.data, root)).toThrow(/interrupted/);
      // The book's own source is already back; while the clear row stands, no labels are sent for it.
      expect(sourceOf(c.db, "main:5")).toBe("file");
      c.data.exec("DROP TRIGGER stop_clear");
      applyPageLabelPins(c.db, c.data, root);
      expect(sourceOf(c.db, "main:5")).toBe("file");
      expect(c.data.prepare("SELECT COUNT(*) FROM page_label_pins WHERE calibre_uuid = 'uuid-5'").pluck().get()).toBe(0);
    });

    it("leaves a pin clear for a later refresh when the file can't be extracted, and goes on with the refresh", () => {
      pinPageLabels(c, { book_id: "main:4", file_page: 1, page_label: "1" });
      applyPageLabelPins(c.db, c.data, root);
      pinPageLabels(c, { book_id: "main:4", clear: true });
      // A malformed PDF that is the one indexed (its sha256 matches), so the extraction itself fails.
      const file = path.join(root, c.db.prepare("SELECT file_path FROM books WHERE id = 'main:4'").pluck().get() as string);
      const original = fs.readFileSync(file);
      const broken = Buffer.from("%PDF-1.7\nnot a PDF at all");
      const sha = c.db.prepare("SELECT sha256 FROM books WHERE id = 'main:4'").pluck().get();
      fs.writeFileSync(file, broken);
      c.db.prepare("UPDATE books SET sha256 = ? WHERE id = 'main:4'").run(createHash("sha256").update(broken).digest("hex"));
      try {
        expect(() => applyPageLabelPins(c.db, c.data, root)).not.toThrow();
        expect(c.data.prepare("SELECT COUNT(*) FROM page_label_pins WHERE calibre_uuid = 'uuid-4'").pluck().get()).toBe(1);
      } finally {
        fs.writeFileSync(file, original);
        c.db.prepare("UPDATE books SET sha256 = ? WHERE id = 'main:4'").run(sha);
      }
      applyPageLabelPins(c.db, c.data, root);
      expect(c.data.prepare("SELECT COUNT(*) FROM page_label_pins WHERE calibre_uuid = 'uuid-4'").pluck().get()).toBe(0);
      expect(sourceOf(c.db, "main:4")).toBe("file");
    });

    it("decides again from the file when a pin is cleared", () => {
      pinPageLabels(c, { book_id: "main:1", file_page: 1, page_label: "1" });
      applyPageLabelPins(c.db, c.data, root);
      expect(sourceOf(c.db, "main:1")).toBe("pinned");
      pinPageLabels(c, { book_id: "main:1", clear: true });
      applyPageLabelPins(c.db, c.data, root);
      expect(sourceOf(c.db, "main:1")).toBe("unpaginated");
      expect(labelsOf(c.db, "main:1")).toEqual([null, null, null, null, null, null]);
      expect(c.data.prepare("SELECT COUNT(*) FROM page_label_pins WHERE calibre_uuid = 'uuid-1'").pluck().get()).toBe(0);
    });
  });
});
