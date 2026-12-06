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
  evidence: { contents_entries: number; contents_entries_checked: number; folios: number; folios_checked: number };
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
      numbering = {
        offset: best.offset,
        evidence: { contents_entries: contentsAgree, contents_entries_checked: contentsChecked, folios: foliosAgree, folios_checked: folioOffsets.length },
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
