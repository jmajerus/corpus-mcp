/**
 * What a PDF's own pages say about themselves, beyond its metadata: how clean its extracted text is, the
 * contents it prints, and the page numbers it prints. A PDF with no page-label metadata gets its file
 * positions as labels, which are wrong whenever the printed numbering doesn't start on the first page, so
 * the printed numbers are inferred from the contents and the folios, and a pin (ranges of file page =
 * printed label) can fix the numbering. Pure functions: where pins are kept is the caller's business.
 */

/** A page as the inference reads it: its text, its label, and (optional) the running heads and folios left out of the text. */
export interface LabelPage { page_index: number; label: string | null; text: string; margins?: string[] }

// --- Text quality --------------------------------------------------------------------------------

/**
 * Words a PDF's text spells wrongly when its font maps a ligature glyph to too few letters, by ligature,
 * with the words spelled rightly to compare: a healthy text has many of these and almost none of those.
 */
const LIGATURE_FAMILIES: { ligature: string; lost: RegExp; intact: RegExp }[] = [
  {
    ligature: "Th",
    lost: /\b(?:Te|Tis|Tat|Tey|Teir|Tere|Tese|Tose|Tough|Tus|Terefore|Temselves|Ten,)\b/g,
    intact: /\b(?:The|This|That|They|Their|There|These|Those|Though|Thus|Therefore|Themselves)\b/g,
  },
  { ligature: "ft", lost: /\b(?:afer|aferwards?|ofen|sofware|crafsman\w*|lefover)\b/gi, intact: /\b(?:after|afterwards?|often|software|craftsman\w*|leftover)\b/gi },
  {
    ligature: "fi/ff/fl (whole run lost)",
    lost: /\b(?:dierent|dierence|eect|eects|dicult|diculty|rst|nally|oce|ocial|signicant|inuence)\b/gi,
    intact: /\b(?:different|difference|effect|effects|difficult|difficulty|first|finally|office|official|significant|influence)\b/gi,
  },
  {
    ligature: "fi/ff/fl (second letter lost)",
    lost: /\b(?:frst|fnd|fnally|signifcant|difcult|efect|efects|diferent|ofce|ofcial|infuence)\b/gi,
    intact: /\b(?:first|find|finally|significant|difficult|effect|effects|different|office|official|influence)\b/gi,
  },
];

export interface TextQuality {
  /** Ligatures whose letters the extracted text drops, with examples as the text spells them. */
  dropped_ligatures: { ligature: string; words_affected: number; words_intact: number; examples: string[] }[];
  /** U+FFFD replacement characters: glyphs the PDF gives no text for. */
  unreadable_chars: number;
  unreadable_pages: number[];
  note?: string;
}

/** How clean a book's extracted text is: dropped ligatures and unreadable characters. */
export function textQuality(pages: LabelPage[]): TextQuality {
  const all = pages.map((p) => p.text).join("\n");
  const dropped: TextQuality["dropped_ligatures"] = [];
  for (const family of LIGATURE_FAMILIES) {
    const lost = all.match(family.lost) ?? [];
    const intact = (all.match(family.intact) ?? []).length;
    // Some of each is normal (a Spanish "Te", an abbreviation); a fifth or more lost is a damaged text.
    if (lost.length >= 3 && lost.length * 4 >= lost.length + intact) {
      dropped.push({ ligature: family.ligature, words_affected: lost.length, words_intact: intact, examples: [...new Set(lost)].slice(0, 5) });
    }
  }
  const unreadablePages = pages.filter((p) => p.text.includes("�"));
  const unreadable = (all.match(/�/g) ?? []).length;
  const notes: string[] = [];
  if (dropped.length) {
    notes.push(`This PDF's text drops letters set as ligatures (${dropped.flatMap((d) => d.examples.slice(0, 2)).map((e) => `"${e}"`).join(", ")}). Quote the words as printed: add_quote matches across the missing letters and saves the printed reading. Searches need the damaged spelling, or other words.`);
  }
  if (unreadable) notes.push(`${unreadable} characters on ${unreadablePages.length} page(s) have no text (shown as �). Use render_page to read them.`);
  return {
    dropped_ligatures: dropped, unreadable_chars: unreadable, unreadable_pages: unreadablePages.map((p) => p.page_index + 1).slice(0, 20),
    ...(notes.length ? { note: notes.join(" ") } : {}),
  };
}

// --- Printed contents and page numbers -----------------------------------------------------------

export interface PrintedContentsEntry {
  title: string;
  /** The page number the contents prints. */
  printed_page: string;
  /** Where the entry's heading starts, when found (found: true), or where the inferred numbering puts it. */
  file_page: number | null;
  found: boolean;
}

/** An entry with a dot leader: "1.1 Te Course of the Research . . . . . .17". */
const LEADER_ENTRY = /\s*(.+?)\s*(?:\.\s?){3,}\s*(\d{1,4}|[ivxlc]{1,7})(?![\p{L}\p{N}])/giu;

/** The contents pages and their entries, from the front of the book: pages with at least three leader entries. */
export function printedContents(pages: LabelPage[]): { pages: number[]; entries: { title: string; printed_page: string }[] } {
  const found: { pages: number[]; entries: { title: string; printed_page: string }[] } = { pages: [], entries: [] };
  const front = pages.slice(0, Math.max(12, Math.min(40, Math.ceil(pages.length * 0.15))));
  for (const page of front) {
    const entries = [...page.text.matchAll(LEADER_ENTRY)]
      .map((m) => ({ title: m[1].replace(/^\d{1,4}\s*\n+/, "").replace(/\s+/g, " ").trim(), printed_page: m[2] }))
      .filter((e) => /\p{L}{2}/u.test(e.title));
    if (entries.length >= 3) {
      found.pages.push(page.page_index);
      found.entries.push(...entries);
    } else if (found.pages.length) break;
  }
  return found;
}

/**
 * Shorter forms of a contents title to look for as a heading: as printed, then from its last section
 * number on ("PART I: The Theories 1. Introduction" → "1. Introduction"), since a part's heading often
 * runs into its first chapter's entry.
 */
function headingCandidates(title: string): string[] {
  const numbered = title.match(/(?:^|\s)((?:\d+\.)*\d+\.?\s+\D.*)$/)?.[1];
  return [...new Set([title, ...(numbered ? [numbered] : [])])];
}

/** Text with every ligature run cut to its first letter, so "The" and a damaged "Te" compare equal. */
const foldLigatures = (text: string) => text.replace(/ff[il]?|f[ilt]|th/gi, (run) => run[0]);

/** What may number a heading: "Chapter 3", "1.2", "IV", as words after normalizing. */
const HEADING_NUMBER = /^(?:(?:chapter|part|section|book) )?(?:\d+(?: \d+)*|[ivxlcdm]+ )?/;

/** A heading or paragraph opening for comparing: ligatures folded, lower case, words joined by single spaces, numbering dropped. */
function headingKey(text: string): string {
  return foldLigatures(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(HEADING_NUMBER, "").trim();
}

/** What follows each paragraph start on a page, across line breaks (a long heading wraps), as headingKey gives it. */
function paragraphKeys(text: string): string[] {
  const starts = [0, ...[...text.matchAll(/\n+/g)].map((m) => m.index! + m[0].length)];
  return starts.map((at) => headingKey(text.slice(at, at + 300))).filter(Boolean);
}

/** Whether a paragraph on the page starts with the title, as a whole-word prefix. */
function headingOn(keys: string[], titles: string[]): boolean {
  return titles.some((t) => t && keys.some((k) => k.startsWith(t) && (k.length === t.length || k[t.length] === " ")));
}

/** The offset (file page = printed page + offset) that most agree on, with how many agree. */
function vote(offsets: number[][]): { offset: number; agree: number } | null {
  const counts = new Map<number, number>();
  for (const options of offsets) for (const k of new Set(options)) counts.set(k, (counts.get(k) ?? 0) + 1);
  const best = [...counts].sort((a, b) => b[1] - a[1] || Math.abs(a[0]) - Math.abs(b[0]))[0];
  return best ? { offset: best[0], agree: best[1] } : null;
}

/** Offsets (file page − printed page) a book's numbering may have: front matter of up to 40 pages, or a few pages lost. */
const BOOK_OFFSETS = { min: -10, max: 40 };

export interface InferOptions {
  /**
   * The offsets (file page = printed page + offset) to consider; a book's by default, -10 to 40. A journal
   * article starts mid-volume (its file page 1 printed as 347, offset -346), so pass a wider range for
   * papers, such as { min: -9999, max: 40 }.
   */
  offsets?: { min: number; max: number };
}

export interface PrintedNumbering {
  /** file_page = printed page + offset, for the arabic numbering. */
  offset: number;
  evidence: {
    contents_entries: number; contents_entries_checked: number; folios: number; folios_checked: number;
    /**
     * How much of the file the agreeing contents entries span, first to last heading: 0 to 1. Optional
     * because it came in 1.3.0: meetsInferredBar counts a numbering without it as spanning nothing.
     */
    contents_span?: number;
  };
  /** The pin that would apply it (pin_page_labels). */
  suggested_pin: { file_page: number; page_label: string };
}

/**
 * The printed numbering, inferred from two kinds of evidence: where the printed contents' headings start
 * (an entry printed at 15 whose heading starts on file page 16 says +1), and folios (a page whose first or
 * last paragraph is only its number, or, given a page's margins, a running head or foot that starts or
 * ends with its number). Null without enough agreement: three contents entries, or two folios, and more
 * for than against. A number that doesn't change from page to page (a volume, a year) never agrees with
 * itself, so it can't outvote the folios.
 */
export function inferNumbering(
  pages: LabelPage[], contents = printedContents(pages), options: InferOptions = {},
): { numbering: PrintedNumbering | null; entries: PrintedContentsEntry[] } {
  const { min, max } = options.offsets ?? BOOK_OFFSETS;
  const inRange = (k: number) => k >= min && k <= max;
  const contentsPages = new Set(contents.pages);
  const keys = new Map(pages.filter((p) => !contentsPages.has(p.page_index)).map((p) => [p.page_index, paragraphKeys(p.text)]));
  const arabic = contents.entries.filter((e) => /^\d+$/.test(e.printed_page));
  const entryOffsets = arabic.map((e) => {
    const printed = Number(e.printed_page);
    const titles = [...new Set(headingCandidates(e.title).map(headingKey))];
    const ks: number[] = [];
    // A contents page belongs to a book, so its entries are looked for near where they say they are.
    for (let k = Math.max(min, BOOK_OFFSETS.min); k <= Math.min(max, BOOK_OFFSETS.max); k++) {
      const page = keys.get(printed + k - 1);
      if (page && headingOn(page, titles)) ks.push(k);
    }
    return ks;
  });
  const folioOffsets: number[][] = [];
  for (const page of pages) {
    const ks = new Set<number>();
    const paragraphs = page.text.split(/\n+/).map((s) => s.trim()).filter(Boolean);
    for (const para of [paragraphs[0], paragraphs.at(-1)]) {
      if (para && /^\d{1,4}$/.test(para)) {
        const k = page.page_index + 1 - Number(para);
        if (inRange(k)) { ks.add(k); break; }
      }
    }
    for (const margin of page.margins ?? []) {
      for (const m of [/^(\d{1,5})(?!\S)/.exec(margin), /(?<!\S)(\d{1,5})$/.exec(margin)]) {
        const k = m ? page.page_index + 1 - Number(m[1]) : NaN;
        if (inRange(k)) ks.add(k);
      }
    }
    if (ks.size) folioOffsets.push([...ks]);
  }
  const fromContents = vote(entryOffsets.filter((ks) => ks.length));
  const best = vote([...entryOffsets.filter((ks) => ks.length), ...folioOffsets]);
  let numbering: PrintedNumbering | null = null;
  if (best) {
    const contentsAgree = entryOffsets.filter((ks) => ks.includes(best.offset)).length;
    const contentsChecked = entryOffsets.filter((ks) => ks.length).length;
    const foliosAgree = folioOffsets.filter((ks) => ks.includes(best.offset)).length;
    const enough = contentsAgree >= 3 || foliosAgree >= 2 || (contentsAgree >= 1 && foliosAgree >= 1);
    const against = (contentsChecked - contentsAgree) + (folioOffsets.length - foliosAgree);
    if (enough && contentsAgree + foliosAgree > against && (!fromContents || fromContents.offset === best.offset || contentsAgree * 2 > contentsChecked)) {
      const first = Math.max(1, 1 + best.offset);
      const headings = arabic.filter((_, n) => entryOffsets[n].includes(best.offset)).map((e) => Number(e.printed_page) + best.offset);
      const span = headings.length >= 2 && pages.length ? (Math.max(...headings) - Math.min(...headings) + 1) / pages.length : 0;
      numbering = {
        offset: best.offset,
        evidence: {
          contents_entries: contentsAgree, contents_entries_checked: contentsChecked, folios: foliosAgree, folios_checked: folioOffsets.length,
          contents_span: Math.round(Math.min(1, span) * 100) / 100,
        },
        suggested_pin: { file_page: first, page_label: String(first - best.offset) },
      };
    }
  }
  const entries = contents.entries.map((e) => {
    const n = arabic.indexOf(e);
    const ks = n >= 0 ? entryOffsets[n] : [];
    const found = numbering ? ks.includes(numbering.offset) : ks.length === 1;
    const k = numbering ? numbering.offset : ks.length === 1 ? ks[0] : null;
    const filePage = n >= 0 && k !== null ? Number(e.printed_page) + k : null;
    return { title: e.title, printed_page: e.printed_page, file_page: filePage !== null && filePage >= 1 && filePage <= pages.length ? filePage : null, found };
  });
  return { numbering, entries };
}

// --- The bar for citing an inferred numbering ---------------------------------------------------

/**
 * What an inferred numbering needs before its numbers are cited without a pin (decideLabels): most of the
 * evidence of one kind agreeing, enough of it, and none of the other kind mostly against it.
 *
 *   folios    at least 5 agree (every page, for a PDF of fewer than 5), and most folios checked agree
 *   contents  at least 3 entries agree, most entries checked agree, the agreeing headings span at least
 *             half the file (not only its front), and most folios checked, if any, don't disagree
 *
 * inferNumbering's own threshold (two folios, or three entries, and more for than against) is lower: below
 * this bar a numbering is still worth suggesting as a pin, after a person checks a page.
 */
export const INFERRED_BAR = { folios: 5, contentsEntries: 3, contentsSpan: 0.5 };

export function meetsInferredBar(n: PrintedNumbering, pageCount: number): { ok: boolean; by?: "folios" | "contents"; reason?: string } {
  const e = n.evidence;
  const span = e.contents_span ?? 0;
  const mostly = (agree: number, checked: number) => agree * 2 > checked;
  const folioMin = Math.min(INFERRED_BAR.folios, Math.max(1, pageCount));
  if (e.folios >= folioMin && mostly(e.folios, e.folios_checked)) return { ok: true, by: "folios" };
  // Folios that mostly disagree, however few, outweigh contents: a page's own number is on the page being cited.
  const foliosAgainst = mostly(e.folios_checked - e.folios, e.folios_checked);
  if (e.contents_entries >= INFERRED_BAR.contentsEntries && mostly(e.contents_entries, e.contents_entries_checked) && span >= INFERRED_BAR.contentsSpan && !foliosAgainst) {
    return { ok: true, by: "contents" };
  }
  const why: string[] = [];
  if (e.folios_checked) why.push(`${e.folios} of ${e.folios_checked} folios agree`);
  if (e.contents_entries_checked) why.push(`${e.contents_entries} of ${e.contents_entries_checked} contents entries agree, spanning ${Math.round(span * 100)}% of the file`);
  return { ok: false, reason: `too little agreement to cite without a pin: ${why.join("; ") || "no evidence"}` };
}

// --- Pinned page labels --------------------------------------------------------------------------

export interface LabelRange {
  /** 1-based file page where this numbering starts. */
  file_page: number;
  /** The number printed on that page: arabic ("15") or roman ("xii", "XII"). */
  page_label: string;
}

const ROMAN: [number, string][] = [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];

function toRoman(n: number): string {
  let out = "";
  for (const [value, letters] of ROMAN) while (n >= value) { out += letters; n -= value; }
  return out;
}

function fromRoman(text: string): number | null {
  const s = text.toLowerCase();
  if (!/^[ivxlcdm]+$/.test(s)) return null;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const v = ROMAN.find(([, l]) => l === s[i])![0];
    const next = i + 1 < s.length ? ROMAN.find(([, l]) => l === s[i + 1])![0] : 0;
    n += v < next ? -v : v;
  }
  return toRoman(n) === s ? n : null;
}

/** How a range's first label counts on: its number and style; null when it is neither arabic nor roman. */
export function labelStyle(label: string): { start: number; style: "arabic" | "roman" | "ROMAN" } | null {
  const t = label.trim();
  if (/^\d{1,5}$/.test(t)) return { start: Number(t), style: "arabic" };
  const n = fromRoman(t);
  if (n === null) return null;
  return { start: n, style: t === t.toUpperCase() ? "ROMAN" : "roman" };
}

/** The label every page gets under the pinned ranges; pages before the first range get none. */
export function pinnedLabels(ranges: LabelRange[], pageCount: number): (string | null)[] {
  const sorted = [...ranges].sort((a, b) => a.file_page - b.file_page);
  const labels: (string | null)[] = new Array(pageCount).fill(null);
  sorted.forEach((r, i) => {
    const style = labelStyle(r.page_label)!;
    const end = i + 1 < sorted.length ? sorted[i + 1].file_page - 1 : pageCount;
    for (let page = r.file_page; page <= end && page <= pageCount; page++) {
      const n = style.start + (page - r.file_page);
      labels[page - 1] = style.style === "arabic" ? String(n) : style.style === "roman" ? toRoman(n) : toRoman(n).toUpperCase();
    }
  });
  return labels;
}

// --- Where a PDF's labels come from --------------------------------------------------------------

/**
 * Where a document's page labels come from, the same in every service that cites pages (quote-mcp
 * docs/dev-briefs/unpaginated-locators.md §3):
 *
 *   pinned        a printed numbering someone checked, or a pin that the PDF has none (then unpaginated)
 *   pdf           the PDF's own page labels, unless they are only 1, 2, 3… (which say nothing)
 *   inferred      the printed numbering read from the contents and folios (inferNumbering)
 *   zotero_pages  a reference manager's page range, when it spans exactly the file's pages (papers)
 *   file          the file positions, when nothing better is known: not printed numbers, never cited as pages
 *   unpaginated   no printed pages to cite: an EPUB or MOBI, a PDF pinned so, or (Tier 1, when switched
 *                 on) a PDF a converter made from one
 */
export type LabelSource = "pinned" | "pdf" | "inferred" | "zotero_pages" | "file" | "unpaginated";

/** Sources whose labels are printed page numbers, which a citation can give as "p. N". */
export const PRINTED_SOURCES: readonly LabelSource[] = ["pinned", "pdf", "inferred", "zotero_pages"];

/** The page label to give a citation for a page with this label: null unless the source is printed numbering. */
export const labelToSend = (label: string | null, source: string | null): string | null =>
  source !== null && (PRINTED_SOURCES as readonly string[]).includes(source) ? label : null;

/** A pin: a checked printed numbering, or that the PDF has no printed pages to cite. */
export type LabelPin = LabelRange[] | "unpaginated";

/** Whether a PDF's own labels are only its file positions (1, 2, 3…) or absent: it has no page-label metadata worth the name. */
export function positionsOnly(pages: Pick<LabelPage, "label">[]): boolean {
  return pages.every((p, i) => p.label === null || p.label === String(i + 1));
}

/** What a PDF's document info says made it (ExtractedDocument.metadata, readPdfMetadata). */
export interface ProducerInfo { producer: string | null; creator: string | null }

/**
 * Programs that make a PDF by laying out a reflowable text (an e-book, a web page) on pages of their own:
 * its page numbers, if it prints any, are the converter's, not an edition's. Looked for in Producer and
 * Creator both, since wkhtmltopdf and older calibre name themselves only in Creator, over a Producer of "Qt".
 * The more particular name first: HeadlessChrome before Chrome.
 */
const CONVERTERS: { name: string; pattern: RegExp }[] = [
  { name: "calibre", pattern: /\bcalibre\b/i },
  { name: "ebook-convert", pattern: /\bebook-convert\b/i },
  { name: "wkhtmltopdf", pattern: /\bwkhtmltopdf\b/i },
  { name: "HeadlessChrome", pattern: /\bHeadlessChrome\b/i },
  { name: "Chromium", pattern: /\bChromium\b/i },
  { name: "Chrome", pattern: /\bChrome\b/i },
  // Chrome's PDF writer; also Google Docs' export and Android's print, which have no printed edition either.
  { name: "Skia/PDF", pattern: /\bSkia\/PDF\b/i },
];

/** Programs that make PDFs of both kinds, typeset books and converted texts, so they say nothing either way. */
const AMBIGUOUS: { name: string; pattern: RegExp }[] = [
  { name: "Pandoc", pattern: /\bpandoc\b/i },
  { name: "WeasyPrint", pattern: /\bWeasyPrint\b/i },
  { name: "Prince", pattern: /\bPrince\b/i },
  { name: "Ghostscript", pattern: /\bGhostscript\b/i },
  { name: "LibreOffice", pattern: /\b(?:LibreOffice|OpenOffice)\b/i },
];

/**
 * What a PDF's Producer and Creator say about whether it has an edition's printed pages:
 *   converter  made by a reflowing converter (CONVERTERS): name is which
 *   ambiguous  made by a program that makes both kinds (AMBIGUOUS), or the PDF names no maker (name null)
 *   other      anything else: a typesetter, a scanner, a word processor; no sign either way
 */
export function classifyProducer(info: ProducerInfo): { kind: "converter" | "ambiguous" | "other"; name: string | null } {
  const fields = [info.producer, info.creator].filter((f): f is string => !!f?.trim());
  const match = (list: typeof CONVERTERS) => list.find((c) => fields.some((f) => c.pattern.test(f)))?.name;
  const converter = match(CONVERTERS);
  if (converter) return { kind: "converter", name: converter };
  if (!fields.length) return { kind: "ambiguous", name: null };
  const ambiguous = match(AMBIGUOUS);
  return ambiguous ? { kind: "ambiguous", name: ambiguous } : { kind: "other", name: null };
}

/**
 * Whether a PDF looks like one with no printed pages to cite. Both tiers need a PDF with no page-label
 * metadata (positionsOnly) whose contents and folios give no numbering (numbering null):
 *   tier 1  and a converter made it (classifyProducer): unpaginated, when the caller switches it on
 *   tier 2  and its maker is ambiguous or unnamed: a hint to check one page, the source stays "file"
 * Null otherwise, and when the maker isn't known (info undefined: the caller didn't read it).
 */
export function detectUnpaginated(
  pages: Pick<LabelPage, "label">[], numbering: PrintedNumbering | null, info: ProducerInfo | undefined,
): { tier: 1 | 2; producer: string | null } | null {
  if (!info || numbering || !positionsOnly(pages)) return null;
  const made = classifyProducer(info);
  if (made.kind === "converter") return { tier: 1, producer: made.name };
  if (made.kind === "ambiguous") return { tier: 2, producer: made.name };
  return null;
}

export interface DecideLabelsOptions {
  /** A pin that holds for this file (the caller checks it was made on this file). It wins over everything. */
  pin?: LabelPin | null;
  /** The document is reflowable (EPUB, MOBI): unpaginated, whatever else is given. */
  reflowable?: boolean;
  /** The PDF's Producer and Creator; without them neither tier of unpaginated detection applies. */
  metadata?: ProducerInfo;
  /** A reference manager's page range for the item, like "347-372" (papers). */
  zoteroPages?: string | null;
  /** inferNumbering's offsets: a book's by default; papers pass { min: -9999, max: 40 }. */
  offsets?: InferOptions["offsets"];
  /**
   * Tier 1 of unpaginated detection: mark a converter's PDF with no numbering "unpaginated". Off by
   * default: then such a PDF stays "file", with unpaginated_hint.
   */
  autoUnpaginated?: boolean;
}

export interface LabelDecision {
  /** Each page's label: printed numbers for a printed source, file positions for "file", null for "unpaginated". */
  labels: (string | null)[];
  source: LabelSource;
  /**
   * The numbering inferred from the contents and folios, with its evidence and the pin that would apply it;
   * cited (source "inferred") only when it meets INFERRED_BAR, else offered as a pin to check.
   */
  inferred: PrintedNumbering | null;
  /** The reference manager's page range, as given. */
  zotero_pages: string | null;
  /**
   * Unpaginated detection, whatever was decided: tier 1 (a converter's PDF) or 2 (an ambiguous maker's),
   * with the maker matched. Null when neither applies.
   */
  detected: { tier: 1 | 2; producer: string | null } | null;
  /** The source is "file" and the PDF may print no page numbers at all: check a page before pinning either way. */
  unpaginated_hint: boolean;
  notes: string[];
}

/** First and last page of a range like "347-372", "347–72", or "e1234"; null when it isn't one. */
export function zoteroRange(pages: string | null | undefined): { first: number; last: number | null } | null {
  const m = /^\s*(\d+)\s*(?:[-–—]\s*(\d+))?\s*$/.exec(pages ?? "");
  if (!m) return null;
  const first = Number(m[1]);
  let last = m[2] ? Number(m[2]) : null;
  // "347–72" abbreviates 372.
  if (last !== null && last < first && m[2].length < m[1].length) last = Number(m[1].slice(0, m[1].length - m[2].length) + m[2]);
  return { first, last: last !== null && last >= first ? last : null };
}

/** What the inferred numbering prints on file page 1 (file_page = printed + offset). */
const firstPrinted = (n: PrintedNumbering) => 1 - n.offset;

/**
 * Each page's label and where they come from, in one order for every service:
 * pinned (ranges, or unpaginated) → pdf → inferred (meeting INFERRED_BAR) → zotero_pages → unpaginated (tier 1, when switched on)
 * → file (with unpaginated_hint for tier 2, and for tier 1 while it's off). A reflowable document is
 * unpaginated. When the inferred numbering and the reference manager's range disagree, the folios win
 * (they are on the file being cited) and the disagreement is noted.
 */
export function decideLabels(pages: LabelPage[], options: DecideLabelsOptions = {}): LabelDecision {
  const count = pages.length;
  const notes: string[] = [];
  const zoteroPages = options.zoteroPages ?? null;
  if (options.reflowable) {
    return { labels: pages.map(() => null), source: "unpaginated", inferred: null, zotero_pages: zoteroPages, detected: null, unpaginated_hint: false, notes };
  }
  const { numbering: inferred } = inferNumbering(pages, undefined, options.offsets ? { offsets: options.offsets } : {});
  const detected = detectUnpaginated(pages, inferred, options.metadata);
  const base = { inferred, zotero_pages: zoteroPages, detected, unpaginated_hint: false, notes };
  const { pin } = options;
  if (pin === "unpaginated") return { ...base, labels: pages.map(() => null), source: "unpaginated" };
  if (pin?.length) return { ...base, labels: pinnedLabels(pin, count), source: "pinned" };

  if (!positionsOnly(pages)) return { ...base, labels: pages.map((p) => p.label), source: "pdf" };

  const range = zoteroRange(zoteroPages);
  const bar = inferred ? meetsInferredBar(inferred, count) : null;
  if (inferred && !bar!.ok) {
    notes.push(`The contents and folios suggest a printed numbering (file_page ${inferred.suggested_pin.file_page} = "${inferred.suggested_pin.page_label}"), but with ${bar!.reason!.replace(/^too little agreement to cite without a pin: /, "")}, it isn't cited without a pin. Check a page with render_page and pin it if it's right.`);
  }
  if (inferred && bar!.ok) {
    const labels = pinnedLabels([inferred.suggested_pin], count);
    if (range && firstPrinted(inferred) !== range.first) {
      notes.push(`The folios number file page 1 as ${firstPrinted(inferred)}, but Zotero records pages ${zoteroPages}: the file may be another version (a preprint, a manuscript, a reprint or translation) than the one the record describes. The folios were used. Check with render_page before citing the record with these pages.`);
    } else if (range?.last != null) {
      // Pages after the article's last page are a vendor's or archive's additions (a copyright notice), not the article.
      const last = range.last;
      const extra = labels.filter((l) => l !== null && Number(l) > last).length;
      if (extra) {
        notes.push(`${extra} page(s) after page ${last}, where Zotero says the article ends, have no label: they aren't part of the article as printed.`);
        return { ...base, labels: labels.map((l) => (l !== null && Number(l) > last ? null : l)), source: "inferred" };
      }
    }
    return { ...base, labels, source: "inferred" };
  }
  if (range && range.last !== null && range.last - range.first + 1 === count) {
    return { ...base, labels: pinnedLabels([{ file_page: 1, page_label: String(range.first) }], count), source: "zotero_pages" };
  }
  if (detected?.tier === 1 && options.autoUnpaginated) {
    notes.push(`Made by ${detected.producer}, a converter, with no page-label metadata and no printed page numbers found: it has no printed pages to cite, so quotes from it are cited by chapter or section. If it does print an edition's page numbers, pin them.`);
    return { ...base, labels: pages.map(() => null), source: "unpaginated" };
  }
  if (range && range.first !== 1) {
    notes.push(`Zotero records pages ${zoteroPages}, but the file has ${count} pages and no folios to place them, so page_label is the file position. Check with render_page and pin the numbering.`);
  }
  if (detected) {
    notes.push(`This PDF may print no page numbers at all: ${detected.producer ? `${detected.producer} made it` : "it doesn't say what made it"}, and no printed numbering was found. Check a page with render_page: pin its printed number if it has one, or pin it unpaginated if it has none.`);
  }
  return { ...base, labels: pages.map((_, i) => String(i + 1)), source: "file", unpaginated_hint: !!detected };
}
