import { describe, expect, it } from "vitest";
import {
  type LabelPage, classifyProducer, decideLabels, detectUnpaginated, extractDocument, labelToSend, meetsInferredBar, positionsOnly, readPdfMetadata,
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

describe("the bar for citing an inferred numbering", () => {
  const TITLES = ["Harbour Lights", "Northern Tides", "Gathering Storms", "Quiet Waters", "Shoreline Watch", "Tangled Nets", "Rocky Headlands", "Sunken Wrecks"];
  /** A book of n pages; contents on file page 2 listing [title, printed page] entries; headings placed at file page = printed + offset. */
  function book(n: number, o: {
    contents?: [string, number][]; headings?: [string, number][]; folios?: [number, string][];
  }): LabelPage[] {
    const pages: LabelPage[] = Array.from({ length: n }, (_, i) => ({ page_index: i, label: String(i + 1), text: `Plain body text on file page ${i + 1}, nothing numbered here.`, margins: [] }));
    if (o.contents) pages[1].text = ["Contents", ...o.contents.map(([t, p]) => `${t} . . . . . . .${p}`)].join("\n");
    for (const [t, filePage] of o.headings ?? []) pages[filePage - 1].text = `${t}\n\nThe chapter's first paragraph, about ${t.toLowerCase()}.`;
    for (const [filePage, folio] of o.folios ?? []) pages[filePage - 1].margins = [`Running head ${folio}`];
    return pages;
  }
  const decideBook = (pages: LabelPage[]) => decideLabels(pages, { metadata: { producer: "Adobe PDF Library 15.0", creator: null } });

  it("cites a numbering most folios agree on, five or more (main:1535, 1346 of 1346)", () => {
    const pages = book(30, { folios: [10, 11, 12, 13, 14, 15].map((p) => [p, String(p - 10)] as [number, string]) });
    const d = decideBook(pages);
    expect(d.inferred?.evidence).toMatchObject({ folios: 6, folios_checked: 6 });
    expect(meetsInferredBar(d.inferred!, 30)).toEqual({ ok: true, by: "folios" });
    expect(d).toMatchObject({ source: "inferred", labels: expect.arrayContaining(["1", "20"]) });
  });

  it("doesn't cite two folios of three (main:51 and main:686), but keeps them to suggest as a pin", () => {
    const pages = book(40, { folios: [[20, "5"], [21, "6"], [30, "35"]] });
    const d = decideBook(pages);
    expect(d.inferred).toMatchObject({ offset: 15, evidence: { folios: 2, folios_checked: 3 }, suggested_pin: { file_page: 16, page_label: "1" } });
    expect(meetsInferredBar(d.inferred!, 40)).toMatchObject({ ok: false, reason: expect.stringContaining("2 of 3 folios agree") });
    expect(d.source).toBe("file");
    expect(d.labels[19]).toBe("20");
    expect(d.notes.join(" ")).toMatch(/file_page 16 = "1".*isn't cited without a pin/);
    // A numbering, even a weak one, means it may print page numbers: no unpaginated detection either.
    expect(d.detected).toBeNull();
  });

  it("asks for every page's folio in a PDF shorter than five pages", () => {
    const short = book(4, { folios: [[1, "47"], [2, "48"], [3, "49"], [4, "50"]] });
    const d = decideLabels(short, { offsets: { min: -9999, max: 40 } });
    expect(d).toMatchObject({ source: "inferred", labels: ["47", "48", "49", "50"] });
  });

  it("cites a numbering most contents entries agree on when their headings span the book (main:1567, contents only)", () => {
    const entries = TITLES.slice(0, 5).map((t, i) => [t, 1 + i * 20] as [string, number]);
    const pages = book(110, { contents: entries, headings: entries.map(([t, p]) => [t, p + 4] as [string, number]) });
    const d = decideBook(pages);
    expect(d.inferred?.evidence).toMatchObject({ contents_entries: 5, contents_entries_checked: 5, folios_checked: 0, contents_span: 0.74 });
    expect(meetsInferredBar(d.inferred!, 110)).toEqual({ ok: true, by: "contents" });
    expect(d.source).toBe("inferred");
  });

  it("doesn't cite contents that agree only at the front of the book", () => {
    const entries = TITLES.slice(0, 4).map((t, i) => [t, 1 + i * 3] as [string, number]);
    const pages = book(100, { contents: entries, headings: entries.map(([t, p]) => [t, p + 4] as [string, number]) });
    const d = decideBook(pages);
    expect(d.inferred?.evidence.contents_span).toBeLessThan(0.5);
    expect(d.source).toBe("file");
  });

  it("doesn't cite contents that even two folios both disagree with; one of two is no majority against", () => {
    const entries = TITLES.slice(0, 5).map((t, i) => [t, 1 + i * 20] as [string, number]);
    const headings = entries.map(([t, p]) => [t, p + 4] as [string, number]);
    const against = decideBook(book(110, { contents: entries, headings, folios: [[50, "40"], [60, "50"]] }));
    expect(against.inferred).toMatchObject({ offset: 4, evidence: { contents_entries: 5, folios: 0, folios_checked: 2 } });
    expect(meetsInferredBar(against.inferred!, 110)).toMatchObject({ ok: false });
    const split = decideBook(book(110, { contents: entries, headings, folios: [[50, "46"], [60, "50"]] }));
    expect(split.inferred?.evidence).toMatchObject({ folios: 1, folios_checked: 2 });
    expect(meetsInferredBar(split.inferred!, 110)).toEqual({ ok: true, by: "contents" });
  });

  it("counts a numbering without contents_span (built before 1.3.0) as spanning nothing", () => {
    const evidence = { contents_entries: 5, contents_entries_checked: 5, folios: 0, folios_checked: 0 };
    const n = { offset: 4, evidence, suggested_pin: { file_page: 5, page_label: "1" } };
    expect(meetsInferredBar(n, 110)).toMatchObject({ ok: false, reason: expect.stringContaining("spanning 0%") });
    expect(meetsInferredBar({ ...n, evidence: { ...evidence, folios: 5, folios_checked: 5 } }, 110)).toEqual({ ok: true, by: "folios" });
  });

  it("doesn't cite contents the folios mostly disagree with (main:163: 61 of 96 entries, 1 of 11 folios)", () => {
    // Six entries agree at offset 0 across the book, one is found three pages later; one folio agrees, four say offset 3.
    const entries = TITLES.slice(0, 7).map((t, i) => [t, 5 + i * 14] as [string, number]);
    const headings = entries.map(([t, p], i) => [t, i === 6 ? p + 3 : p] as [string, number]);
    const folios: [number, string][] = [[50, "50"], [60, "57"], [61, "58"], [62, "59"], [63, "60"]];
    const d = decideBook(book(100, { contents: entries, headings, folios }));
    expect(d.inferred).toMatchObject({ offset: 0, evidence: { contents_entries: 6, contents_entries_checked: 7, folios: 1, folios_checked: 5 } });
    expect(meetsInferredBar(d.inferred!, 100)).toMatchObject({ ok: false });
    expect(d.source).toBe("file");
  });
});
