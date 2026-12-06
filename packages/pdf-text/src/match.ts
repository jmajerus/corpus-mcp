/**
 * Matching a quote against stored page text. A person's or agent's text is matched loosely (Unicode
 * forms, curly quotes, dashes, soft hyphens, spacing, then case), and the document's exact wording, with
 * offsets into each page's text, is what a match gives back. Where a PDF's text lost letters set as
 * ligatures ("Te" for "The"), a ligature-tolerant match gives the printed reading as well.
 */

/** Characters of context kept before and after a match. */
export const CONTEXT = 40;

const QUOTE_MARKS: [RegExp, string][] = [
  [/[‘’‚‛′ʼ]/g, "'"],
  [/[“”„‟″]/g, '"'],
  [/[‐-―−]/g, "-"],
  [/[   ]/g, " "],
  [/[­​-‍﻿]/g, ""],
];

const quoteGraphemes = new Intl.Segmenter("und", { granularity: "grapheme" });

/** Comparison code units mapped to complete original graphemes, including their exclusive ends. */
export function normalizeWithMap(text: string): { norm: string; map: number[]; ends: number[] } {
  let norm = "";
  const map: number[] = [];
  const ends: number[] = [];
  for (const { segment, index } of quoteGraphemes.segment(text)) {
    let ch = segment.normalize("NFKC");
    for (const [pattern, replacement] of QUOTE_MARKS) ch = ch.replace(pattern, replacement);
    for (const c of ch) {
      if (/\s/.test(c)) {
        if (norm.length && norm[norm.length - 1] !== " ") {
          norm += " ";
          map.push(index);
          ends.push(index + segment.length);
        }
      } else {
        norm += c;
        for (let n = 0; n < c.length; n++) {
          map.push(index);
          ends.push(index + segment.length);
        }
      }
    }
  }
  return { norm, map, ends };
}

export function normalizeQuote(text: string): string {
  return normalizeWithMap(text).norm.trim();
}

/** Lower case that never changes the string's length, so a map built for one form fits the other. */
function lowerSameLength(text: string): string {
  let out = "";
  for (const c of text) {
    const lower = c.toLowerCase();
    out += lower.length === c.length ? lower : c;
  }
  return out;
}

export interface MatchPage { page_index: number; label: string | null; section_path: string | null; text: string; separator_before?: string | null }

/** Assemble a stored range with exact source separators, retaining legacy behavior for old pages. */
export function joinedPageText(pages: MatchPage[], start = 0, end = pages.at(-1)?.text.length ?? 0): string {
  return pages.map((p, i) => (i ? p.separator_before ?? "\n" : "") +
    p.text.slice(i === 0 ? start : 0, i === pages.length - 1 ? end : p.text.length)).join("");
}

/**
 * Compatibility reflow for legacy stored text. The extractor treats layout text blocks as paragraphs,
 * and MuPDF sometimes emits one block per visual line, so a break mid-sentence becomes a space. A
 * break after closing punctuation, before anything but a lowercase letter, stays a paragraph break.
 * This heuristic must be bypassed when source-structured EPUB extraction is promoted.
 */
export function reflow(text: string): string {
  return text.replace(/[ \t]*\n\s*/g, (brk: string, at: number, all: string) =>
    /[.!?:;"'”’)\]]/.test(all[at - 1] ?? "") && !/\p{Ll}/u.test(all[at + brk.length] ?? "") ? "\n\n" : " ");
}

export interface QuoteAnchor {
  start_page: number; start_offset: number; end_page: number; end_offset: number; text: string; prefix: string; suffix: string;
  /**
   * Set only by a ligature-tolerant match: the book's wording with the letters its PDF text dropped put
   * back from the quote ("This" where the stored text has "Tis"), and how many letters were put back.
   * `text` stays the stored wording, which is what the offsets and the anchor check refer to.
   */
  reading?: string; restored?: number;
}

/**
 * Letter runs a PDF font may set as one ligature glyph. When the font maps such a glyph to too few
 * characters, the extracted text loses letters: "Te" for "The", "afer" for "after", or the whole run
 * ("dierent", "rst"). Longest first, so "ffi" is tried before "ff" and "fi".
 */
const LIGATURES = ["ffi", "ffl", "ff", "fi", "fl", "ft", "th"];
/** A ligature-tolerant match needs this much of a quote, so a short one can't match a different word by losing letters. */
const LIGATURE_MIN_CHARS = 12;
export const HAS_LIGATURE = /ff|fi|fl|ft|th/i;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A pattern for a normalized quote in which each ligature run may have lost its tail ("th", "t", or
 * nothing): every run is a capture group, so a match says which letters the book's text is missing.
 * Null when the quote has no ligature runs (or is too short to try).
 */
function ligaturePattern(want: string): { pattern: RegExp; sites: string[] } | null {
  if (want.length < LIGATURE_MIN_CHARS) return null;
  let source = "";
  const sites: string[] = [];
  for (let i = 0; i < want.length;) {
    const run = LIGATURES.find((l) => want.slice(i, i + l.length).toLowerCase() === l);
    if (run) {
      const seq = want.slice(i, i + run.length);
      const prefixes = Array.from({ length: seq.length + 1 }, (_, n) => escapeRegExp(seq.slice(0, seq.length - n)));
      source += `(${prefixes.join("|")})`;
      sites.push(seq);
      i += run.length;
    } else {
      const ch = String.fromCodePoint(want.codePointAt(i)!);
      source += escapeRegExp(ch);
      i += ch.length;
    }
  }
  return sites.length ? { pattern: new RegExp(source, "diu"), sites } : null;
}

/**
 * How a word may be spelled in a text that lost letters to ligatures: each run cut to its first letter
 * ("afer", "Te"), or lost whole ("dierent"). A damaged text loses them the same way throughout, so these two
 * cover it without trying every mix. Empty when the word has no ligature runs.
 */
export function damagedSpellings(word: string): string[] {
  if (!HAS_LIGATURE.test(word)) return [];
  const runs = new RegExp(LIGATURES.join("|"), "gi");
  return [...new Set([word.replace(runs, (run) => run[0]), word.replace(runs, "")])].filter((v) => v && v !== word);
}

export interface LocateOptions {
  /** Also match where the book's text lost letters to ligature glyphs, giving the restored reading. */
  ligatures?: boolean;
}

/** Finds `needle` across consecutive pages; offsets are into each page's stored text. */
export function locate(pages: MatchPage[], needle: string, options: LocateOptions = {}): QuoteAnchor | null {
  const want = normalizeQuote(needle);
  if (!want) return null;
  let hay = "";
  const where: { page: number; offset: number; end: number }[] = [];
  pages.forEach((p, n) => {
    const { norm, map, ends } = normalizeWithMap(p.text);
    if (n > 0 && hay.length && hay[hay.length - 1] !== " " && ((p.separator_before ?? "\n").length > 0 || /^\s/u.test(p.text))) {
      hay += " ";
      where.push({ page: n - 1, offset: pages[n - 1].text.length, end: pages[n - 1].text.length });
    }
    hay += norm;
    map.forEach((offset, i) => where.push({ page: n, offset, end: ends[i] }));
  });
  let at = hay.indexOf(want);
  let length = want.length;
  if (at < 0) at = lowerSameLength(hay).indexOf(lowerSameLength(want));
  // Letters the book's text lost to ligatures, as (page, offset) places to put them back.
  const inserts: { page: number; offset: number; letters: string }[] = [];
  if (at < 0 && options.ligatures) {
    const lig = ligaturePattern(want);
    const m = lig?.pattern.exec(hay);
    if (!lig || !m?.indices) return null;
    at = m.index;
    length = m[0].length;
    lig.sites.forEach((seq, k) => {
      const [from, to] = m.indices![k + 1]!;
      const missing = seq.slice(to - from);
      if (!missing) return;
      // After the last character kept before the gap, or where the match starts when nothing comes before it.
      const place = to > at ? { page: where[to - 1].page, offset: where[to - 1].end } : { page: where[to].page, offset: where[to].offset };
      inserts.push({ ...place, letters: missing });
    });
    if (!inserts.length) return null;
  }
  if (at < 0) return null;
  const first = where[at];
  const last = where[at + length - 1];
  const start = { page: first.page, offset: first.offset };
  const end = { page: last.page, offset: last.end };
  const startText = pages[start.page].text;
  const endText = pages[end.page].text;
  const range = pages.slice(start.page, end.page + 1);
  const anchor: QuoteAnchor = {
    start_page: pages[start.page].page_index, start_offset: start.offset,
    end_page: pages[end.page].page_index, end_offset: end.offset,
    text: joinedPageText(range, start.offset, end.offset).trim(),
    prefix: startText.slice(Math.max(0, start.offset - CONTEXT), start.offset),
    suffix: endText.slice(end.offset, end.offset + CONTEXT),
  };
  if (!inserts.length) return anchor;
  // The same assembly as joinedPageText, with the missing letters spliced in.
  const reading = range.map((p, i) => {
    const page = start.page + i;
    const from = i === 0 ? start.offset : 0;
    const to = i === range.length - 1 ? end.offset : p.text.length;
    let text = "";
    let cursor = from;
    for (const ins of inserts.filter((x) => x.page === page).sort((a, b) => a.offset - b.offset)) {
      text += p.text.slice(cursor, ins.offset) + ins.letters;
      cursor = ins.offset;
    }
    return (i ? p.separator_before ?? "\n" : "") + text + p.text.slice(cursor, to);
  }).join("").trim();
  return { ...anchor, reading, restored: inserts.reduce((n, x) => n + x.letters.length, 0) };
}

