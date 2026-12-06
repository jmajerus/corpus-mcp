import { type DocumentFormat, type ExtractedDocument, extractDocument, flattenOutline, isReflowable, openDocument } from "@jmajerus/pdf-text";
import { extractEpubSourcePages } from "./epub.js";
import { extractPandocEpub } from "./pandoc.js";

// MuPDF extraction is shared with papers-mcp through @jmajerus/pdf-text; the EPUB profiles stay here.
export {
  type ExtractedPage, type OutlineEntry, EXTRACTOR_VERSION, isReflowable, openDocument as openBook, sectionPaths,
} from "@jmajerus/pdf-text";

/** Formats in order of preference: PDF has citable printed pages, MOBI and AZW3 have no outline in MuPDF. */
export const FORMAT_PREFERENCE = ["pdf", "epub", "mobi", "azw3"] as const satisfies readonly DocumentFormat[];
export type BookFormat = (typeof FORMAT_PREFERENCE)[number];

export interface ExtractedBook extends ExtractedDocument {
  pandocVersion?: string;
  pandocWarnings?: string;
  pandocAdapterVersion?: number;
  preprocessedTargets?: boolean;
  /** Confirmed non-linear covers retained in the outline without primary-text locations. */
  auxiliaryCovers?: { file: string; evidence: "guide" | "body-type" | "declared-image" }[];
}

export interface ExtractionOptions {
  /** Explicit EPUB profile; existing indexes migrate through the snapshot staging workflow. */
  epubParagraphs?: "source" | "pandoc";
}

export function extractBook(data: Uint8Array, format: BookFormat, options: ExtractionOptions = {}): ExtractedBook {
  if (options.epubParagraphs && format !== "epub") throw new Error("Source paragraph extraction is only supported for EPUB.");
  if (options.epubParagraphs === "pandoc") return extractPandocEpub(data);
  if (options.epubParagraphs !== "source") return extractDocument(data, format);
  const doc = openDocument(data, format);
  try {
    return { reflowable: isReflowable(format), outline: flattenOutline(doc), pages: extractEpubSourcePages(data, doc) };
  } finally {
    doc.destroy();
  }
}
