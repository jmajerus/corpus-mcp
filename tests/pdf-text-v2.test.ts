import { describe, expect, it } from "vitest";
import * as mupdf from "mupdf";
import { EXTRACTOR_VERSION, extractDocument } from "@jmajerus/pdf-text";

// Extraction version 2, on PDFs written the way the ones that needed it were: words set apart by
// positioning alone, sentences broken across blocks, words broken with a hyphen at a line's end, and
// accents drawn as their own glyph back over the letter. The wording here is made up.

/** One page from raw content: each entry is a block, an array of lines, each line a TJ array's insides. */
function pdf(blocks: string[][]): Uint8Array {
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font("Times-Roman"));
  const resources = doc.addObject({ Font: { F1: font } });
  let y = 720, content = "";
  for (const lines of blocks) {
    content += `BT /F1 11 Tf 72 ${y} Td 13 TL\n` + lines.map((l) => `[${l}] TJ T*`).join("\n") + "\nET\n";
    y -= lines.length * 13 + 60;
  }
  doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, resources, content));
  const out = doc.saveToBuffer("compress").asUint8Array();
  doc.destroy();
  return out;
}

const text = (data: Uint8Array, version?: 1 | 2) => extractDocument(data, "pdf", version ? { version } : {}).pages[0].paragraphs;

describe("pdf-text extraction version 2", () => {
  it("is the default", () => expect(EXTRACTOR_VERSION).toBe(2));

  it("spaces words the PDF sets apart without a space character", () => {
    const data = pdf([["(sponsors) -150 (to) -150 (consider) -150 (when) -150 (designing)"]]);
    expect(text(data)).toEqual(["sponsors to consider when designing"]);
    // Version 1, MuPDF's own spacing, misses some of these gaps.
    expect(text(data, 1)[0]).toMatch(/\p{L}{14,}/u);
  });

  it("keeps an evenly letterspaced word whole", () => {
    expect(text(pdf([["(use the ) (t) -110 (h) -110 (e) ( simple one)"]]))).toEqual(["use the the simple one"]);
  });

  it("joins an accent drawn back over its letter", () => {
    expect(text(pdf([["(G) (u) 500 (\\250) -167 (lmezoglu and) ( others)"]]))).toEqual(["Gülmezoglu and others"]);
  });

  it("joins a sentence broken across blocks, and not one that ended", () => {
    const data = pdf([["(Failure to show a difference does)"], ["(not mean they are equivalent.)"], ["(but that is a matter for later.)"], ["(Methods)"], ["(We searched the records.)"]]);
    expect(text(data)).toEqual(["Failure to show a difference does not mean they are equivalent.", "but that is a matter for later.", "Methods", "We searched the records."]);
  });

  it("resolves hyphens at a line's end by the document's own words", () => {
    const data = pdf([[
      "(The new one is superior to an-)", "(other, as the con-)", "(ference heard. It was evidence-)", "(based, face-)",
      "(to-face, and the HY-)", "(POTHESIS held for Anglo-)", "(Saxon readers. Evidence and)", "(other things based on it.)",
    ]]);
    expect(text(data)).toEqual([
      "The new one is superior to another, as the conference heard. It was evidence-based, face-to-face, " +
      "and the HYPOTHESIS held for Anglo-Saxon readers. Evidence and other things based on it.",
    ]);
  });
});
