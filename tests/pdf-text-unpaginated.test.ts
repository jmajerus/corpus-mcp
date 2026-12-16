import { describe, expect, it } from "vitest";
import {
  type LabelPage, classifyProducer, decideLabels, detectUnpaginated, extractDocument, labelToSend, positionsOnly, readPdfMetadata,
} from "@jmajerus/pdf-text";
import { makePdf } from "./fixtures.js";

// Unpaginated detection (quote-mcp docs/dev-briefs/unpaginated-locators.md §4): a PDF a converter laid out
// from an e-book or a web page has no edition's page numbers. Tier 1 marks it unpaginated, behind a switch
// that is off by default; tier 2 only hints.

const body = (n: number) => Array.from({ length: n }, (_, i) => [`Body text of page ${i + 1}, long enough to be a paragraph of prose in a book.`]);

const labelPages = (data: Uint8Array): LabelPage[] => extractDocument(data, "pdf", { margins: true }).pages.map((p) => ({
  page_index: p.index, label: p.label, text: p.paragraphs.join("\n\n"), margins: p.margins,
}));

const decide = (data: Uint8Array, options: Parameters<typeof decideLabels>[1] = {}) => {
  const doc = extractDocument(data, "pdf", { margins: true });
  const pages = doc.pages.map((p) => ({ page_index: p.index, label: p.label, text: p.paragraphs.join("\n\n"), margins: p.margins }));
  return decideLabels(pages, { metadata: doc.metadata, ...options });
};

describe("PDF metadata", () => {
  it("reads Producer and Creator into extractDocument's metadata, and from the bytes alone", () => {
    const data = makePdf({ pages: body(2), info: { producer: "calibre 7.2.0 [https://calibre-ebook.com]", creator: "  calibre\n7.2.0 " } });
    const expected = { producer: "calibre 7.2.0 [https://calibre-ebook.com]", creator: "calibre 7.2.0" };
    expect(extractDocument(data, "pdf").metadata).toEqual(expected);
    expect(readPdfMetadata(data)).toEqual(expected);
  });

  it("gives null for a field the PDF leaves out or blank", () => {
    expect(readPdfMetadata(makePdf({ pages: body(1), info: { producer: " " } }))).toEqual({ producer: null, creator: null });
  });
});

describe("classifyProducer", () => {
  it.each([
    [{ producer: "calibre 3.48.0 [https://calibre-ebook.com]", creator: null }, "converter", "calibre"],
    // wkhtmltopdf and older calibre name themselves only in Creator.
    [{ producer: "Qt 4.8.7", creator: "wkhtmltopdf 0.12.6" }, "converter", "wkhtmltopdf"],
    [{ producer: "Qt 4.8.4", creator: "calibre 1.48.0" }, "converter", "calibre"],
    [{ producer: "Skia/PDF m120", creator: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0 Safari/537.36" }, "converter", "HeadlessChrome"],
    [{ producer: "Skia/PDF m118", creator: "Chromium" }, "converter", "Chromium"],
    [{ producer: "Skia/PDF m116 Google Docs Renderer", creator: null }, "converter", "Skia/PDF"],
    [{ producer: "pdfTeX-1.40.21", creator: "LaTeX with hyperref; pandoc" }, "ambiguous", "Pandoc"],
    [{ producer: "WeasyPrint 60.1", creator: null }, "ambiguous", "WeasyPrint"],
    [{ producer: "GPL Ghostscript 9.50", creator: null }, "ambiguous", "Ghostscript"],
    [{ producer: "LibreOffice 7.3", creator: "Writer" }, "ambiguous", "LibreOffice"],
    [{ producer: null, creator: null }, "ambiguous", null],
    [{ producer: "Adobe PDF Library 15.0", creator: "Adobe InDesign 16.0 (Macintosh)" }, "other", null],
    [{ producer: "ABBYY FineReader 15", creator: null }, "other", null],
  ])("%j is %s (%s)", (info, kind, name) => {
    expect(classifyProducer(info)).toEqual({ kind, name });
  });
});

describe("detectUnpaginated", () => {
  const plain = [{ label: "1" }, { label: "2" }];
  const calibre = { producer: "calibre 7.2.0", creator: null };

  it("needs positions-only labels, no numbering, and a known maker", () => {
    expect(positionsOnly(plain)).toBe(true);
    expect(positionsOnly([{ label: "i" }, { label: "1" }])).toBe(false);
    expect(detectUnpaginated(plain, null, calibre)).toEqual({ tier: 1, producer: "calibre" });
    expect(detectUnpaginated(plain, null, { producer: "Prince 15", creator: null })).toEqual({ tier: 2, producer: "Prince" });
    expect(detectUnpaginated(plain, null, { producer: null, creator: null })).toEqual({ tier: 2, producer: null });
    expect(detectUnpaginated(plain, null, { producer: "Adobe PDF Library 15.0", creator: null })).toBeNull();
    expect(detectUnpaginated([{ label: "i" }, { label: "1" }], null, calibre)).toBeNull();
    // Not read: no tier, not even the hint.
    expect(detectUnpaginated(plain, null, undefined)).toBeNull();
  });
});

describe("decideLabels", () => {
  const calibrePdf = () => makePdf({ pages: body(4), info: { producer: "calibre 7.2.0 [https://calibre-ebook.com]" } });

  it("leaves a converter's PDF as file, with the hint, while tier 1 is off", () => {
    const d = decide(calibrePdf());
    expect(d.source).toBe("file");
    expect(d.labels).toEqual(["1", "2", "3", "4"]);
    expect(d.detected).toEqual({ tier: 1, producer: "calibre" });
    expect(d.unpaginated_hint).toBe(true);
  });

  it("marks it unpaginated with tier 1 on", () => {
    const d = decide(calibrePdf(), { autoUnpaginated: true });
    expect(d.source).toBe("unpaginated");
    expect(d.labels).toEqual([null, null, null, null]);
    expect(d.unpaginated_hint).toBe(false);
  });

  it("doesn't mark a converter's PDF that prints its page numbers: the folios win", () => {
    // Printed from a web page with page numbers in the footer, offset 0.
    const d = decide(makePdf({ pages: body(4), footer: (i) => String(i + 1), info: { producer: "Skia/PDF m116 Google Docs Renderer" } }), { autoUnpaginated: true });
    expect(d.source).toBe("inferred");
    expect(d.inferred?.offset).toBe(0);
    expect(d.detected).toBeNull();
  });

  it("gives an ambiguous maker's PDF the hint only, and an unremarkable one neither", () => {
    const pandoc = decide(makePdf({ pages: body(3), info: { creator: "pandoc" } }), { autoUnpaginated: true });
    expect([pandoc.source, pandoc.unpaginated_hint, pandoc.detected?.tier]).toEqual(["file", true, 2]);
    const unnamed = decide(makePdf({ pages: body(3) }), { autoUnpaginated: true });
    expect([unnamed.source, unnamed.unpaginated_hint]).toEqual(["file", true]);
    const indesign = decide(makePdf({ pages: body(3), info: { producer: "Adobe PDF Library 15.0" } }), { autoUnpaginated: true });
    expect([indesign.source, indesign.unpaginated_hint, indesign.detected]).toEqual(["file", false, null]);
  });

  it("puts a pin first, either way, and the PDF's own labels before any detection", () => {
    const data = calibrePdf();
    expect(decide(data, { autoUnpaginated: true, pin: [{ file_page: 2, page_label: "1" }] })).toMatchObject({ source: "pinned", labels: [null, "1", "2", "3"] });
    expect(decide(makePdf({ pages: body(3), info: { producer: "Adobe PDF Library 15.0" } }), { pin: "unpaginated" })).toMatchObject({ source: "unpaginated", labels: [null, null, null] });
    const labelled = decide(makePdf({ pages: body(3), labels: [[0, "r", 1], [1, "D", 1]], info: { producer: "calibre 7.2.0" } }), { autoUnpaginated: true });
    expect(labelled).toMatchObject({ source: "pdf", labels: ["i", "1", "2"], detected: null });
  });

  it("infers a numbering before a reference manager's range, and uses the range when nothing is printed", () => {
    const folios = makePdf({ pages: body(4), footer: (i) => String(i + 9) });
    expect(decide(folios, { offsets: { min: -9999, max: 40 }, zoteroPages: "9-12" })).toMatchObject({ source: "inferred", labels: ["9", "10", "11", "12"] });
    expect(decide(makePdf({ pages: body(3), info: { producer: "calibre 7.2.0" } }), { zoteroPages: "40-42", autoUnpaginated: true }))
      .toMatchObject({ source: "zotero_pages", labels: ["40", "41", "42"] });
  });

  it("treats a reflowable document as unpaginated", () => {
    const pages = labelPages(calibrePdf());
    expect(decideLabels(pages, { reflowable: true })).toMatchObject({ source: "unpaginated", labels: [null, null, null, null], inferred: null });
  });

  it("sends labels only for printed sources", () => {
    expect(labelToSend("12", "inferred")).toBe("12");
    expect(labelToSend("12", "file")).toBeNull();
    expect(labelToSend("12", null)).toBeNull();
  });
});
