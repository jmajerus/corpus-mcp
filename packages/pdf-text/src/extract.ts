import * as mupdf from "mupdf";

/** The formats MuPDF opens: PDF with fixed pages, the others laid out to a fixed size. */
export type DocumentFormat = "pdf" | "epub" | "mobi" | "azw3";

type OutlineItem = NonNullable<ReturnType<mupdf.Document["loadOutline"]>>[number];

/**
 * Reflowable documents are laid out at one fixed size so location numbers stay stable.
 * Changing this changes every location, so bump EXTRACTOR_VERSION with it.
 */
const REFLOW_LAYOUT = { width: 450, height: 600, em: 11 };
/**
 * What extractDocument reads by default; a stored text with another version should be read again.
 * 1: MuPDF's own lines and blocks. 2: words spaced from the glyphs' positions, overprinted accents
 * composed, a PDF's blocks joined where a sentence runs on, and line-end hyphens resolved.
 */
export const EXTRACTOR_VERSION = 2;
export type ExtractorVersion = 1 | 2;

/** Blocks this close to the top or bottom edge of a PDF page, and this short, are running heads or folios. */
const MARGIN_BAND = 0.08;
const MARGIN_MAX_CHARS = 120;

export interface OutlineEntry {
  ord: number;
  level: number;
  title: string;
  /** Titles from the root down to this entry, joined with " › ". */
  path: string;
  /** 0-based page or location index, or null when the link does not resolve. */
  startPage: number | null;
}

export interface ExtractedPage {
  index: number;
  /** The page label the PDF itself carries (PDF only). */
  label: string | null;
  /** Paragraphs in reading order, without running heads and folios. */
  paragraphs: string[];
  /** Source text between the preceding location and this one; absent for MuPDF extraction. */
  separatorBefore?: string;
  /**
   * The running heads and folios left out of paragraphs, top then bottom (PDF only, with
   * `margins: true`). inferNumbering reads printed page numbers from them.
   */
  margins?: string[];
}

export interface ExtractedDocument {
  reflowable: boolean;
  outline: OutlineEntry[];
  pages: ExtractedPage[];
  /** The PDF's Producer and Creator (PDF only): what made the file, which detectUnpaginated reads. */
  metadata?: PdfMetadata;
}

/** What a PDF's document info says made it: Producer (the PDF writer) and Creator (the program it came from); null when absent or blank. */
export interface PdfMetadata { producer: string | null; creator: string | null }

export interface ExtractOptions {
  /** Keep the running heads and folios each PDF page leaves out, as `margins`. */
  margins?: boolean;
  /**
   * Which extraction to run; EXTRACTOR_VERSION when omitted. Pass 1 to read text exactly as an
   * older store has it, so saved offsets into that text stay right.
   */
  version?: ExtractorVersion;
}

export function isReflowable(format: DocumentFormat): boolean {
  return format !== "pdf";
}

/** Opens a document from its bytes; the caller destroys it. */
export function openDocument(data: Uint8Array, format: DocumentFormat): mupdf.Document {
  const doc = mupdf.Document.openDocument(data, `document.${format}`);
  if (isReflowable(format)) doc.layout(REFLOW_LAYOUT.width, REFLOW_LAYOUT.height, REFLOW_LAYOUT.em);
  return doc;
}

/** Every page's paragraphs and label, and the outline, from a document's bytes. */
export function extractDocument(data: Uint8Array, format: DocumentFormat, options: ExtractOptions = {}): ExtractedDocument {
  const reflowable = isReflowable(format);
  const doc = openDocument(data, format);
  try {
    return {
      reflowable, outline: flattenOutline(doc), pages: extractPages(doc, reflowable, options),
      ...(reflowable ? {} : { metadata: pdfMetadata(doc) }),
    };
  } finally {
    doc.destroy();
  }
}

/**
 * A PDF's Producer and Creator from its open document. Reading them loads no page, so a caller with a
 * stored text can read them from the file alone (readPdfMetadata).
 */
export function pdfMetadata(doc: mupdf.Document): PdfMetadata {
  const field = (key: string) => doc.getMetaData(key)?.replace(/\s+/g, " ").trim() || null;
  return { producer: field("info:Producer"), creator: field("info:Creator") };
}

/** A PDF's Producer and Creator, read from its bytes. */
export function readPdfMetadata(data: Uint8Array): PdfMetadata {
  const doc = mupdf.Document.openDocument(data, "document.pdf");
  try {
    return pdfMetadata(doc);
  } finally {
    doc.destroy();
  }
}

/** Every page of an open document, as extractDocument reads them. */
export function extractPages(doc: mupdf.Document, reflowable: boolean, options: ExtractOptions = {}): ExtractedPage[] {
  const version = options.version ?? EXTRACTOR_VERSION;
  const raw: { label: string | null; blocks: Block[]; margins: string[] }[] = [];
  const count = doc.countPages();
  for (let index = 0; index < count; index++) {
    const page = doc.loadPage(index);
    try {
      const { blocks, margins } = pageBlocks(page, !reflowable, version);
      raw.push({ label: reflowable ? null : page.getLabel() || null, blocks, margins });
    } finally {
      page.destroy();
    }
  }
  const vocabulary = version === 1 ? null : wordsOf(raw.flatMap((p) => p.blocks.flatMap((b) => b.lines)));
  return raw.map((p, index) => ({
    index,
    label: p.label,
    paragraphs: vocabulary ? paragraphsOf(p.blocks, !reflowable, vocabulary) : p.blocks.map((b) => tidy(b.lines.join(" "))),
    ...(options.margins && !reflowable ? { margins: p.margins } : {}),
  }));
}

/** The outline as a flat list in document order, each entry with its path from the root. */
export function flattenOutline(doc: mupdf.Document): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  const walk = (items: OutlineItem[], level: number, parents: string[]) => {
    for (const item of items) {
      const title = (item.title ?? "").replace(/\s+/g, " ").trim();
      const trail = title ? [...parents, title] : parents;
      if (title) {
        let startPage: number | null = item.page ?? null;
        if (startPage === null && item.uri) {
          const resolved = doc.resolveLink(item.uri);
          startPage = resolved >= 0 ? resolved : null;
        }
        entries.push({ ord: entries.length, level, title, path: trail.join(" › "), startPage });
      }
      if (item.down) walk(item.down, level + 1, trail);
    }
  };
  walk(doc.loadOutline() ?? [], 0, []);
  return entries;
}

interface StextLine { text: string }
interface StextBlock { type: string; bbox: { y: number; h: number }; lines?: StextLine[] }
interface Block { top: number; bottom: number; lines: string[] }

const tidy = (text: string) => text.replace(/\s+/g, " ").trim();

/** A page's text blocks, each as its lines, with the running heads and folios set apart. */
function pageBlocks(page: mupdf.Page, stripMargins: boolean, version: ExtractorVersion): { blocks: Block[]; margins: string[] } {
  const all: Block[] = [];
  if (version === 1) {
    const stext = page.toStructuredText("preserve-whitespace,dehyphenate");
    const { blocks } = JSON.parse(stext.asJSON()) as { blocks: StextBlock[] };
    stext.destroy();
    for (const b of blocks) if (b.type === "text" && b.lines) all.push({ top: b.bbox.y, bottom: b.bbox.y + b.bbox.h, lines: b.lines.map((l) => l.text) });
  } else {
    const stext = page.toStructuredText("preserve-whitespace");
    let block: Block = { top: 0, bottom: 0, lines: [] };
    let glyphs: Glyph[] = [];
    let across = true;
    stext.walk({
      beginTextBlock(bbox) { block = { top: bbox[1], bottom: bbox[3], lines: [] }; },
      endTextBlock() { all.push(block); },
      beginLine(_bbox, wmode, direction) { glyphs = []; across = wmode === 0 && Math.abs(direction[1]) < 0.1 && direction[0] > 0; },
      onChar(c, _origin, _font, size, quad) { addGlyph(glyphs, c, Math.min(quad[0], quad[4]), Math.max(quad[2], quad[6]), size); },
      endLine() { block.lines.push(across ? spacedLine(glyphs) : glyphs.map((g) => g.c).join("")); },
    });
    stext.destroy();
  }
  const [, top, , bottom] = page.getBounds();
  const band = (bottom - top) * MARGIN_BAND;
  const blocks: Block[] = [];
  const margins: string[] = [];
  for (const block of all) {
    const text = tidy(block.lines.join(" "));
    if (!text) continue;
    if (stripMargins && text.length <= MARGIN_MAX_CHARS && (block.bottom <= top + band || block.top >= bottom - band)) margins.push(text);
    else blocks.push(block);
  }
  return { blocks, margins };
}

interface Glyph { c: string; x0: number; x1: number; size: number; accented?: boolean }

/** Accents some PDFs set as their own glyph, drawn back over the letter before: "u" then "¨" for "ü". */
const SPACING_ACCENTS: Record<string, string> = {
  "¨": "̈", "´": "́", "˝": "̋", "ˆ": "̂", "˜": "̃",
  "¸": "̧", "˚": "̊", "ˇ": "̌", "¯": "̄", "˘": "̆", "˙": "̇", "˛": "̨",
};

function addGlyph(glyphs: Glyph[], c: string, x0: number, x1: number, size: number) {
  const last = glyphs.at(-1);
  const mark = SPACING_ACCENTS[c];
  // An accent drawn over the letter before joins it, as one letter.
  if (mark && last && /\p{L}/u.test(last.c) && x0 < last.x1) {
    last.c = (last.c + mark).normalize("NFC");
    last.accented = true;
    return;
  }
  glyphs.push({ c, x0, x1, size });
}

/** How much wider than the gaps around it a gap must be, in ems, to be a space the PDF didn't write. */
const WORD_GAP = 0.1;

/**
 * A line's text, with a space wherever the glyphs leave a word gap: tightly justified text often
 * positions its words without a space character, and MuPDF only sees the wider gaps. A gap counts
 * when it is wider, by WORD_GAP, than the line's usual gap between letters and than a gap beside it,
 * so a word whose letters are spread out evenly (letterspaced, or an OCR layer's) stays one word.
 */
function spacedLine(glyphs: Glyph[]): string {
  const ink = (g: Glyph | undefined) => Boolean(g && g.c.trim());
  // Measured from the furthest ink so far, so a mark drawn back over a letter doesn't open a gap.
  const reach: number[] = [];
  glyphs.forEach((g, i) => { reach[i] = ink(glyphs[i - 1]) ? Math.max(g.x1, reach[i - 1]) : g.x1; });
  const gap = (i: number) => (i >= 1 && i < glyphs.length && ink(glyphs[i]) && ink(glyphs[i - 1]) ? (glyphs[i].x0 - reach[i - 1]) / glyphs[i].size : null);
  const gaps: number[] = [];
  for (let i = 1; i < glyphs.length; i++) { const g = gap(i); if (g !== null) gaps.push(g); }
  gaps.sort((a, b) => a - b);
  const usual = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0;
  let text = "";
  for (let i = 0; i < glyphs.length; i++) {
    const g = glyphs[i];
    // A space MuPDF put after an accent it saw as its own glyph, where the word goes on: "Ju¨ ni".
    if (!g.c.trim() && glyphs[i - 1]?.accented && ink(glyphs[i + 1]) && (glyphs[i + 1].x0 - glyphs[i - 1].x1) / glyphs[i + 1].size <= usual + WORD_GAP) continue;
    const here = gap(i);
    if (here !== null && here > usual + WORD_GAP) {
      const beside = [gap(i - 1), gap(i + 1)].filter((x): x is number => x !== null);
      if (!beside.length || here > Math.min(...beside) + WORD_GAP) text += " ";
    }
    text += g.c;
  }
  return text;
}

/**
 * How often each word, and each hyphenated compound, appears within a line of the document. A line's
 * first word and a hyphenated last one are left out: either may be half of a broken word.
 */
function wordsOf(lines: string[]): Map<string, number> {
  const words = new Map<string, number>();
  for (const line of lines) {
    const inner = line.toLowerCase().replace(/^\s*\p{L}+/u, "").replace(/\p{L}+[-\u00AD]\s*$/u, "");
    for (const w of inner.match(/\p{L}+(?:-\p{L}+)*/gu) ?? []) {
      words.set(w, (words.get(w) ?? 0) + 1);
      if (w.includes("-")) for (const part of w.split("-")) words.set(part, (words.get(part) ?? 0) + 1);
    }
  }
  return words;
}

const ENDS_SENTENCE = /[.!?]["”’)\]]*$/;
const LINE_HYPHEN = /(\p{L}+)[-­]$/u;

/**
 * A PDF page's paragraphs: each block's lines joined, and a block joined to the one before when a
 * sentence runs on into it (a column or a page element broke it), with line-end hyphens resolved.
 */
function paragraphsOf(blocks: Block[], fixed: boolean, words: Map<string, number>): string[] {
  const paragraphs: string[] = [];
  let lastBlockEnded = true;
  for (const block of blocks) {
    const text = block.lines.map(tidy).filter(Boolean).reduce((a, b) => joinLines(a, b, words), "");
    if (!text) continue;
    const prev = paragraphs.at(-1);
    if (fixed && prev !== undefined && !lastBlockEnded && /^\p{Ll}/u.test(text)) paragraphs[paragraphs.length - 1] = joinLines(prev, text, words);
    else paragraphs.push(text);
    lastBlockEnded = ENDS_SENTENCE.test(text);
  }
  return paragraphs;
}

/**
 * Two lines as one text. A word broken with a hyphen at the line's end is joined: without the
 * hyphen when the joined word appears in the document, or when its halves aren't both words in it;
 * with the hyphen when the document writes it that way, or both halves are words ("evidence-based"),
 * or the compound goes on ("face-to-face"), or the next line starts with a capital after a lowercase word.
 */
function joinLines(a: string, b: string, words: Map<string, number>): string {
  if (!a) return b;
  const left = LINE_HYPHEN.exec(a)?.[1];
  const right = /^\p{L}+/u.exec(b)?.[0];
  if (!left || !right) return a + " " + b;
  const head = a.slice(0, -1);
  // A broken word goes on in the same case: "con-ference", "HY-POTHESIS"; "Anglo-Saxon" keeps its hyphen.
  const capitals = (w: string) => w === w.toUpperCase() && w !== w.toLowerCase();
  if (!/^\p{Ll}/u.test(right) && !(capitals(left) && capitals(right))) return head + "-" + b;
  // A compound that goes on with another hyphen keeps this one too: "face-to-face".
  if (b[right.length] === "-") return head + "-" + b;
  const l = left.toLowerCase(), r = right.toLowerCase();
  const joined = (words.get(l + r) ?? 0), hyphened = (words.get(l + "-" + r) ?? 0);
  if (joined || hyphened) return joined >= hyphened ? head + b : head + "-" + b;
  const compound = l.length >= 3 && r.length >= 3 && words.has(l) && words.has(r);
  return compound ? head + "-" + b : head + b;
}

/** The outline path of the deepest entry starting at or before each page, or null before the first entry. */
export function sectionPaths(outline: OutlineEntry[], pageCount: number): (string | null)[] {
  const starts = outline
    .filter((e): e is OutlineEntry & { startPage: number } => e.startPage !== null)
    .sort((a, b) => a.startPage - b.startPage || a.ord - b.ord);
  const result: (string | null)[] = new Array(pageCount).fill(null);
  let next = 0;
  let current: string | null = null;
  for (let page = 0; page < pageCount; page++) {
    while (next < starts.length && starts[next].startPage <= page) current = starts[next++].path;
    result[page] = current;
  }
  return result;
}
