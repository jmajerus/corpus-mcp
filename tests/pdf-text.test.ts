import { describe, expect, it } from "vitest";
import { extractDocument, inferNumbering, pinnedLabels, renderPage } from "@jmajerus/pdf-text";
import { makePdf } from "./fixtures.js";

// @jmajerus/pdf-text as papers-mcp uses it: bytes in (an attachment unzipped in memory), no file path, and
// a journal article's numbering, which starts mid-volume and has no contents page.

const ARTICLE_FIRST_PAGE = 347;
const article = () => makePdf({
  pages: Array.from({ length: 6 }, (_, i) => [`Paragraph on page ${i + 1} of the article, long enough to be body text.`]),
  // A running foot with a volume and a year that never change, and the folio that does.
  footer: (i) => `Journal of Things 12 (2019) ${ARTICLE_FIRST_PAGE + i}`,
});

const labelPages = (data: Uint8Array) => extractDocument(data, "pdf", { margins: true }).pages.map((p) => ({
  page_index: p.index, label: p.label, text: p.paragraphs.join("\n\n"), margins: p.margins,
}));

describe("@jmajerus/pdf-text", () => {
  it("keeps running heads and folios out of the text, and gives them as margins when asked", () => {
    const data = article();
    const [first] = extractDocument(data, "pdf", { margins: true }).pages;
    expect(first.paragraphs.join(" ")).not.toContain("Journal of Things");
    expect(first.margins).toEqual([`Journal of Things 12 (2019) ${ARTICLE_FIRST_PAGE}`]);
    expect(extractDocument(data, "pdf").pages[0]).not.toHaveProperty("margins");
  });

  it("infers a journal article's numbering from its running foot alone, given a paper's offsets", () => {
    const pages = labelPages(article());
    // A book's offsets (-10 to 40) can't reach page 347.
    expect(inferNumbering(pages).numbering).toBeNull();
    const { numbering } = inferNumbering(pages, undefined, { offsets: { min: -9999, max: 40 } });
    expect(numbering?.offset).toBe(1 - ARTICLE_FIRST_PAGE);
    expect(numbering?.evidence.folios).toBe(6);
    expect(numbering?.suggested_pin).toEqual({ file_page: 1, page_label: String(ARTICLE_FIRST_PAGE) });
    // The pin "file page 1 = 347" labels every page.
    expect(pinnedLabels([numbering!.suggested_pin], 6)).toEqual(["347", "348", "349", "350", "351", "352"]);
  });

  it("doesn't take a number that stays the same on every page for a folio", () => {
    const pages = labelPages(makePdf({
      pages: Array.from({ length: 5 }, (_, i) => [`Body text on page ${i + 1}, which has no folio of its own.`]),
      footer: () => "Journal of Things 12 (2019) 88",
    }));
    expect(inferNumbering(pages, undefined, { offsets: { min: -9999, max: 40 } }).numbering).toBeNull();
  });

  it("renders a page from bytes", () => {
    const image = renderPage(article(), "pdf", 2, 0.5);
    expect(image.width).toBe(306);
    expect(Buffer.from(image.png, "base64").subarray(1, 4).toString()).toBe("PNG");
  });
});
