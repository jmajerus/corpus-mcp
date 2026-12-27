import { createHash } from "node:crypto";
import fs from "node:fs";
import { strFromU8, unzipSync } from "fflate";
import { XMLParser } from "fast-xml-parser";
import * as mupdf from "mupdf";
import { editorsAmong } from "./creator-roles.js";
import { doiKey } from "./duplicates.js";
import { findPrintedIsbns, isbn13, ownPrintedIsbns, validIsbn } from "./isbn.js";
import { mangledTitle, personName, scanTitlePage } from "./titlepage.js";
import { findPrintedYears, printedYear } from "./years.js";

/**
 * What a book file says about itself: its format, damage or DRM, and its metadata. A file in and a plain
 * result out, with no database and no server state, so it can run in a worker thread (src/upload-worker.ts).
 */

export const UPLOAD_EXTENSIONS = ["kfx-zip", "epub", "pdf", "mobi", "azw", "azw3", "prc", "kfx"] as const;
export type UploadExtension = (typeof UPLOAD_EXTENSIONS)[number];

export const MAX_UNCOMPRESSED_ZIP_BYTES = 250 * 1024 * 1024;
export const MAX_ZIP_ENTRY_BYTES = 100 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 10_000;

/**
 * Decompresses a ZIP-based archive (EPUB or KFX-ZIP) while enforcing strict bounds on entry count,
 * individual entry size, total uncompressed size across all central-directory entries, and compression ratio
 * before any entry is expanded. When `select` is provided, every entry in the archive is still checked against
 * the size/count bounds, while only selected entries are inflated.
 */
export function unzipBounded(
  data: Uint8Array,
  opts: {
    maxTotalBytes?: number;
    maxEntryBytes?: number;
    maxEntries?: number;
    select?: (file: { name: string; size: number; originalSize: number }) => boolean;
  } = {},
): Record<string, Uint8Array> {
  const maxTotal = opts.maxTotalBytes ?? MAX_UNCOMPRESSED_ZIP_BYTES;
  const maxEntry = opts.maxEntryBytes ?? MAX_ZIP_ENTRY_BYTES;
  const maxEntries = opts.maxEntries ?? MAX_ZIP_ENTRIES;
  let entries = 0;
  let totalUncompressed = 0;
  return unzipSync(data, {
    filter(file) {
      if (++entries > maxEntries) {
        throw new Error(`Archive contains more than ${maxEntries.toLocaleString("en")} entries.`);
      }
      if (file.originalSize < 0 || file.size < 0 || !Number.isFinite(file.originalSize) || !Number.isFinite(file.size)) {
        throw new Error("Archive has an invalid entry size.");
      }
      // An uncompressed size of 0 with a few compressed bytes is a normal empty directory entry
      // (META-INF/ and OEBPS/ in many EPUBs). fflate allocates the output to the declared size, so it cannot expand.
      if (file.originalSize > maxEntry) {
        throw new Error(`Archive entry ${file.name} exceeds the ${Math.round(maxEntry / (1024 * 1024))} MB uncompressed limit.`);
      }
      if (file.originalSize > 1024 * 1024 && file.originalSize / Math.max(1, file.size) > 200) {
        throw new Error("Archive compression ratio exceeds safety limit.");
      }
      totalUncompressed += file.originalSize;
      if (totalUncompressed > maxTotal) {
        throw new Error(`Archive uncompressed size exceeds the ${Math.round(maxTotal / (1024 * 1024))} MB limit.`);
      }
      return opts.select ? opts.select(file) : true;
    },
  });
}

export interface ExtractedUploadMetadata {
  title: string;
  authors: string[];
  year: number | null;
  publisher: string | null;
  identifiers: Record<string, string>;
  printed_isbns: string[];
  metadata_source: "embedded" | "titlepage" | "filename";
  /** The names in authors the file marks as editors (an EPUB's opf:role or refines role "edt"). */
  editors?: string[];
  /**
   * True when authors were read off the pages (scanTitlePage): a guess, which a catalogue's names
   * replace. Not set for names from a "right to be identified as the author" notice, which gives them all.
   */
  authors_guessed?: boolean;
  author_order_aligned?: boolean;
  /** The UPLOAD_METADATA_SCAN this was read with; older records are read again (evaluateStagedUpload). */
  metadata_scan?: number;
}

/** Sniffs the uploaded file bytes for format, DRM encryption, print-replica PDFs, and structural validity. */
export function sniffUpload(data: Buffer, ext: UploadExtension): {
  kind: string;
  problem: string | null;
  target_formats: string[];
  primary_format: "EPUB" | "PDF";
  converts_to: "EPUB" | "PDF" | null;
} {
  if (!data.length) {
    return { kind: ext, problem: "The uploaded file is empty.", target_formats: [ext.toUpperCase()], primary_format: "EPUB", converts_to: null };
  }
  const head = data.subarray(0, 128);
  if (head.subarray(0, 8).equals(Buffer.from("\xeaDRMION\xee", "latin1"))) {
    return {
      kind: "kfx",
      problem: "DRM-encrypted (KFX DRMION); download it again and add it through DeDRM.",
      target_formats: ["KFX", "EPUB"],
      primary_format: "EPUB",
      converts_to: "EPUB",
    };
  }
  if (head.subarray(0, 4).toString("latin1") === "CONT") {
    const replica = data.includes(Buffer.from("%PDF-", "latin1")) && (data.includes(Buffer.from("yj_textbook", "latin1")) || data.includes(Buffer.from("yj_fixed_layout", "latin1")));
    const conv = replica ? "PDF" : "EPUB";
    return { kind: replica ? "kfx-replica" : "kfx", problem: null, target_formats: ["KFX", conv], primary_format: conv, converts_to: conv };
  }
  if (head.length >= 82 && (head.subarray(60, 68).toString("latin1") === "BOOKMOBI" || head.subarray(60, 68).toString("latin1") === "TEXtREAd")) {
    const rec0 = head.readUInt32BE(78);
    const encrypted = data.length >= rec0 + 14 && data.readUInt16BE(rec0 + 12) !== 0;
    const fmt = ext === "epub" || ext === "pdf" ? "MOBI" : ext.toUpperCase();
    return {
      kind: "mobi",
      problem: encrypted ? "DRM-encrypted (MOBI/AZW); download it again and add it through DeDRM." : null,
      target_formats: [fmt, "EPUB"],
      primary_format: "EPUB",
      converts_to: "EPUB",
    };
  }
  if (ext === "epub") {
    try {
      const files = unzipBounded(new Uint8Array(data), {
        select: f => f.name === "META-INF/container.xml" || f.name === "META-INF/encryption.xml",
      });
      if (!files["META-INF/container.xml"]) {
        return { kind: "epub", problem: "Damaged EPUB: META-INF/container.xml is missing.", target_formats: ["EPUB"], primary_format: "EPUB", converts_to: null };
      }
      if (files["META-INF/encryption.xml"]) {
        const enc = strFromU8(files["META-INF/encryption.xml"]);
        // Font obfuscation is standard in EPUBs; encrypted content documents are DRM.
        if (/<EncryptedData\b/i.test(enc) && /\.(x?html?|xml|ncx|opf)\b/i.test(enc)) {
          return { kind: "epub", problem: "DRM-encrypted EPUB; remove DRM before uploading.", target_formats: ["EPUB"], primary_format: "EPUB", converts_to: null };
        }
      }
      return { kind: "epub", problem: null, target_formats: ["EPUB"], primary_format: "EPUB", converts_to: null };
    } catch (error) {
      return { kind: "epub", problem: `Damaged EPUB archive: ${(error as Error).message}`, target_formats: ["EPUB"], primary_format: "EPUB", converts_to: null };
    }
  }
  if (ext === "pdf") {
    const header = data.subarray(0, 1024).toString("latin1");
    if (!header.includes("%PDF-")) {
      return { kind: "pdf", problem: "Damaged PDF: missing %PDF- header.", target_formats: ["PDF"], primary_format: "PDF", converts_to: null };
    }
    return { kind: "pdf", problem: null, target_formats: ["PDF"], primary_format: "PDF", converts_to: null };
  }
  if (ext === "kfx-zip") {
    try {
      const files = unzipBounded(new Uint8Array(data));
      const names = Object.keys(files);
      if (!names.length) {
        return { kind: "kfx-zip", problem: "Empty KFX-ZIP archive.", target_formats: ["KFX", "EPUB"], primary_format: "EPUB", converts_to: "EPUB" };
      }
      const buffers = Object.values(files).map(b => Buffer.from(b));
      if (buffers.some(buf => buf.subarray(0, 8).equals(Buffer.from("\xeaDRMION\xee", "latin1")))) {
        return {
          kind: "kfx-zip",
          problem: "DRM-encrypted (KFX DRMION); download it again and add it through DeDRM.",
          target_formats: ["KFX", "EPUB"],
          primary_format: "EPUB",
          converts_to: "EPUB",
        };
      }
      const replica = buffers.some(buf =>
        buf.includes(Buffer.from("%PDF-", "latin1")) && (buf.includes(Buffer.from("yj_textbook", "latin1")) || buf.includes(Buffer.from("yj_fixed_layout", "latin1"))),
      );
      const conv = replica ? "PDF" : "EPUB";
      return { kind: "kfx-zip", problem: null, target_formats: ["KFX", conv], primary_format: conv, converts_to: conv };
    } catch (error) {
      return { kind: "kfx-zip", problem: `Damaged KFX-ZIP archive: ${(error as Error).message}`, target_formats: ["KFX", "EPUB"], primary_format: "EPUB", converts_to: "EPUB" };
    }
  }
  return {
    kind: "unrecognized",
    problem: `Unrecognized ${ext.toUpperCase()} file.`,
    target_formats: [ext.toUpperCase(), "EPUB"],
    primary_format: "EPUB",
    converts_to: "EPUB",
  };
}

/** Words a title keeps in lower case, but for its first. */
const MINOR_WORDS = /^(?:a|an|the|and|or|nor|but|of|for|in|on|at|to|by|from|with|as|vs)$/i;

function fallbackFromFilename(filename: string, ext: UploadExtension): { title: string; authors: string[]; year: number | null } {
  let stem = filename.slice(0, filename.length - ext.length - 1).replace(/_/g, " ").replace(/\s+/g, " ").trim();
  // A publisher's download name, "9781789954050-DEPLOYMENT_OF_MICROSOFT_AZURE_CLOUD_SOLUTIONS": the
  // ISBN is no part of the title (the pages print it), and capitals throughout are no title's casing.
  const isbnPrefix = /^(97[89]\d{10}|\d{9}[\dX])[-\s]+(?=\S)/i.exec(stem);
  if (isbnPrefix && validIsbn(isbnPrefix[1])) stem = stem.slice(isbnPrefix[0].length);
  if (/\p{Lu}/u.test(stem) && !/\p{Ll}/u.test(stem)) {
    stem = stem.toLowerCase().split(" ").map((w, i) => (i > 0 && MINOR_WORDS.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(" ");
  }
  let year: number | null = null;
  const yearMatch = stem.match(/\((1[4-9]\d\d|20\d\d)\)\s*$/);
  if (yearMatch) {
    year = Number(yearMatch[1]);
    stem = stem.slice(0, yearMatch.index).trim();
  }
  const parts = stem.split(/\s+-\s+/);
  if (parts.length >= 2) {
    const first = parts[0].trim();
    const last = parts.at(-1)!.trim();
    // "Title - Author" (Calibre's export convention) or "Author - Title".
    if (personName(last) && !personName(first)) {
      return { title: parts.slice(0, -1).join(" - ").trim() || stem, authors: [last], year };
    }
    if (personName(first) && !personName(last)) {
      return { title: parts.slice(1).join(" - ").trim() || stem, authors: [first], year };
    }
    return { title: parts.slice(0, -1).join(" - ").trim() || stem, authors: [last], year };
  }
  return { title: stem || filename, authors: [], year };
}

export function cleanAuthorList(raw: string[]): string[] {
  const out: string[] = [];
  for (const item of raw) {
    const parts = item.includes(";") || item.includes("|") || item.includes("&")
      ? item.split(/\s*(?:;|\||&)\s*/)
      : [item];
    for (const part of parts) {
      let trimmed = part.replace(/\s+/g, " ").trim();
      // Flip "Last, First" to "First Last" when there is a single comma and it isn't a suffix or organization.
      const comma = /^([^,]+),\s*([^,]+)$/.exec(trimmed);
      if (comma && !/^(?:jr|sr|ii|iii|iv|inc|llc|ltd|co|corp|plc|gmbh|ag|s\.?a|pty|limited|incorporated)\.?$/i.test(comma[2].trim())) {
        const flipped = `${comma[2].trim()} ${comma[1].trim()}`;
        if (personName(flipped)) trimmed = flipped;
      }
      if (trimmed && trimmed.toLowerCase() !== "unknown" && !out.some(a => a.toLowerCase() === trimmed.toLowerCase())) {
        out.push(trimmed);
      }
    }
  }
  return out;
}

function parseYear(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1001 && raw <= 9999) return raw;
  if (typeof raw !== "string") return null;
  const m = raw.match(/\b(1[4-9]\d\d|20\d\d)\b/);
  return m ? Number(m[1]) : null;
}

/** Extracts title, authors, publication year, publisher, and ISBN/ASIN identifiers from a PalmDOC/MOBI/AZW3 EXTH header. */
function extractMobiMetadata(data: Buffer): Partial<ExtractedUploadMetadata> {
  if (data.length < 86) return {};
  const numRecords = data.readUInt16BE(76);
  const rec0 = data.readUInt32BE(78);
  const rec0End = numRecords > 1 && data.length >= 90 ? data.readUInt32BE(86) : data.length;
  if (rec0 >= data.length || rec0 + 16 >= rec0End) return {};
  const record = data.subarray(rec0, Math.min(rec0End, data.length));
  if (record.length < 132 || record.subarray(16, 20).toString("latin1") !== "MOBI") return {};
  const mobiLen = record.readUInt32BE(20);
  const encoding = record.readUInt32BE(28) === 65001 ? "utf8" : "latin1";
  const fullNameOffset = record.readUInt32BE(84);
  const fullNameLen = record.readUInt32BE(88);
  const exthFlags = record.readUInt32BE(128);
  let title = "";
  if (fullNameOffset && fullNameLen && fullNameOffset + fullNameLen <= record.length) {
    title = record.subarray(fullNameOffset, fullNameOffset + fullNameLen).toString(encoding).trim();
  }
  const authors: string[] = [];
  let publisher: string | null = null;
  let year: number | null = null;
  const identifiers: Record<string, string> = {};
  const exthStart = 16 + mobiLen;
  if ((exthFlags & 0x40) !== 0 && exthStart + 12 <= record.length && record.subarray(exthStart, exthStart + 4).toString("latin1") === "EXTH") {
    const count = record.readUInt32BE(exthStart + 8);
    let offset = exthStart + 12;
    for (let i = 0; i < count && offset + 8 <= record.length; i++) {
      const type = record.readUInt32BE(offset);
      const len = record.readUInt32BE(offset + 4);
      if (len < 8 || offset + len > record.length) break;
      const val = record.subarray(offset + 8, offset + len).toString(encoding).trim();
      offset += len;
      if (!val) continue;
      if (type === 100) authors.push(val);
      else if (type === 101 && !publisher) publisher = val;
      else if (type === 104) {
        const clean = validIsbn(val);
        if (clean) identifiers.isbn = isbn13(clean);
      } else if (type === 106 && !year) year = parseYear(val);
      else if ((type === 113 || type === 504) && !identifiers.asin) identifiers.asin = val;
      else if (type === 503) title = val;
    }
  }
  return {
    ...(title ? { title } : {}),
    ...(authors.length ? { authors: cleanAuthorList(authors) } : {}),
    ...(year ? { year } : {}),
    ...(publisher ? { publisher } : {}),
    identifiers,
  };
}

function textValue(node: unknown): string {
  if (typeof node === "string") return node.trim();
  if (typeof node === "number") return String(node);
  if (node && typeof node === "object" && "#text" in node) return String((node as { "#text": unknown })["#text"] ?? "").trim();
  return "";
}

/** The names in `edited` that aren't already in `names`, by sameName. */
function editorsNotAmong(names: string[], edited: string[]): string[] {
  return edited.filter(e => !editorsAmong(names, [e]).length);
}

/**
 * The names an OPF's metadata marks as editors (MARC relator "edt"): an EPUB 2 opf:role attribute on a
 * creator or contributor, or an EPUB 3 <meta refines="#id" property="role">.
 */
function epubEditors(meta: Record<string, unknown>): string[] {
  const refined = new Set([meta.meta].flat().filter(Boolean)
    .filter((m) => (m as Record<string, unknown>)["@_property"] === "role" && textValue(m).toLowerCase() === "edt")
    .map((m) => String((m as Record<string, unknown>)["@_refines"] ?? "").replace(/^#/, "")));
  const nodes = [meta.creator, meta.contributor].flat().filter(Boolean) as Record<string, unknown>[];
  return cleanAuthorList(nodes
    .filter((n) => typeof n === "object" && (String(n["@_role"] ?? "").toLowerCase() === "edt" || refined.has(String(n["@_id"] ?? ""))))
    .map(textValue).filter(Boolean));
}

function recordIdentifier(identifiers: Record<string, string>, scheme: string, rawValue: string): void {
  const val = rawValue.trim();
  if (!val) return;
  const doi = doiKey(scheme, val);
  if (doi) {
    identifiers.doi = doi;
    return;
  }
  const urn = /^urn:(asin|isbn):(.+)$/i.exec(val);
  const s = (urn ? urn[1] : scheme).toLowerCase();
  const body = (urn ? urn[2] : val).trim();
  const isbn = validIsbn(body);
  if (isbn && (s.includes("isbn") || (isbn.length === 13 && /^97[89]/.test(isbn)))) {
    identifiers.isbn = isbn13(isbn);
    return;
  }
  if (s === "asin" || s === "mobi-asin" || s === "amazon") {
    identifiers.asin = body;
  }
}

/**
 * Bump when reading a file's metadata improves, so staged files are read again: 1, printed ISBNs without
 * adverts (ownPrintedIsbns); 2, 20 front pages of a PDF and names under the title (scanTitlePage); 3, the
 * printed title for one from a file name, and "About the author" names only where a paragraph starts; 4,
 * an EPUB's editors (creators and contributors with the role "edt"); 5, no author from a journal named
 * after a © in a reference list, and authors_guessed; 6, authors taken from the notice that
 * asserts their right to be identified, and none from the act it cites. Bump it for a change to sniffUpload too: files checked
 * on the Intake page keep both (src/intake-findings.ts).
 */
export const UPLOAD_METADATA_SCAN = 6;

/** The front pages of a PDF read for its metadata, as many as the indexer reads for a library book. */
const PDF_FRONT_PAGES = 20;

/** The most text an EPUB spine file can hold and still be read as front or back matter, not a chapter. */
const FRONT_MATTER_CHARS = 6000;

export function extractUploadMetadata(data: Buffer, ext: UploadExtension, filename: string, problem: string | null): ExtractedUploadMetadata {
  const fallback = fallbackFromFilename(filename, ext);
  const out: ExtractedUploadMetadata = {
    title: fallback.title,
    authors: fallback.authors,
    year: fallback.year,
    publisher: null,
    identifiers: {},
    printed_isbns: [],
    metadata_source: "filename",
    metadata_scan: UPLOAD_METADATA_SCAN,
  };
  if (problem) return out;

  if (ext === "epub") {
    try {
      const u8 = new Uint8Array(data);
      const containerFiles = unzipBounded(u8, {
        select: f => f.name === "META-INF/container.xml" || f.name.toLowerCase().endsWith(".opf"),
      });
      const xml = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, parseTagValue: false });
      const roots = [xml.parse(strFromU8(containerFiles["META-INF/container.xml"])).container?.rootfiles?.rootfile].flat().filter(Boolean);
      const opfPath = (roots.find(r => r["@_media-type"] === "application/oebps-package+xml") ?? roots[0])?.["@_full-path"];
      if (opfPath && !containerFiles[opfPath]) {
        Object.assign(containerFiles, unzipBounded(u8, { select: f => f.name === opfPath }));
      }
      const pkg = opfPath && containerFiles[opfPath] ? xml.parse(strFromU8(containerFiles[opfPath])).package : null;
      const meta = pkg?.metadata;
      if (meta) {
        const titles = [meta.title].flat().map(textValue).filter(Boolean);
        if (titles.length && !mangledTitle(titles[0])) {
          out.title = titles[0];
          out.metadata_source = "embedded";
        }
        const creators = cleanAuthorList([meta.creator].flat().map(textValue).filter(Boolean));
        // An edited volume may name its editors only as contributors.
        const edited = epubEditors(meta);
        if (creators.length || edited.length) {
          // Creators first, then editors named only as contributors: Calibre's one author list holds both.
          out.authors = [...creators, ...editorsNotAmong(creators, edited)];
          out.metadata_source = "embedded";
          const editors = editorsAmong(out.authors, edited);
          if (editors.length) out.editors = editors;
        }
        const dates = [meta.date].flat().map(textValue).map(parseYear).filter((y): y is number => y !== null);
        if (dates.length) out.year = dates[0];
        const pubs = [meta.publisher].flat().map(textValue).filter(Boolean);
        if (pubs.length) out.publisher = pubs[0];
        for (const idNode of [meta.identifier].flat().filter(Boolean)) {
          const scheme = String(idNode?.["@_scheme"] ?? idNode?.["@_id"] ?? "");
          recordIdentifier(out.identifiers, scheme, textValue(idNode));
        }
      }
      // Scan front/back XHTML spine items for printed ISBNs and copyright years when OPF lacks them.
      const items = new Map([pkg?.manifest?.item].flat().filter(Boolean).map(i => [i["@_id"], i["@_href"]]));
      const spinePaths = [pkg?.spine?.itemref].flat().filter(Boolean).flatMap(r => {
        const href = items.get(r["@_idref"]);
        return href ? [decodeURIComponent(new URL(href, `https://epub.invalid/${opfPath}`).pathname.slice(1))] : [];
      });
      const wantedSample = [...new Set([...spinePaths.slice(0, 6), ...spinePaths.slice(-2)])];
      const wantedSet = new Set(wantedSample);
      const files = wantedSet.size ? unzipBounded(u8, { select: f => wantedSet.has(f.name) }) : {};
      const samplePaths = wantedSample.filter(p => files[p]);
      const pages = samplePaths.map((p, idx) => ({
        page_index: idx,
        label: null,
        section_path: null,
        position: (idx < 6 ? "front" : "back") as "front" | "back",
        text: strFromU8(files[p]).replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, " ").replace(/<\/?(p|div|h[1-6]|li|br|tr)\b[^>]*>/gi, "\n").replace(/<[^>]*>/g, " "),
      }));
      const printed = ownPrintedIsbns(findPrintedIsbns(pages, pages.length, 2));
      out.printed_isbns = printed.map(p => p.isbn13);
      if (!out.identifiers.isbn && printed.length) out.identifiers.isbn = printed[0].isbn13;
      // A sampled spine item is a whole file, which in a book without front matter is a chapter: its
      // headings aren't names on a title page, and its "published in 1911" is no publication year. Years
      // and title-page names come only from files short enough to be front or back matter.
      const matter = pages.filter(p => p.text.replace(/\s+/g, " ").trim().length <= FRONT_MATTER_CHARS);
      if (!out.year) {
        const py = printedYear(findPrintedYears(matter, matter.length, 2));
        if (py) out.year = py.year;
      }
      // A title from the file name is a guess: the printed one replaces it when the pages show it.
      const guessed = out.metadata_source === "filename" || mangledTitle(out.title);
      if (!out.authors.length || guessed) {
        const tp = scanTitlePage(matter, out.title, { findTitle: guessed });
        if (!out.authors.length && tp.authors.length) {
          out.authors = tp.authors.map(a => a.name);
          if (!tp.authors[0].sources.includes("asserted")) out.authors_guessed = true;
          if (out.metadata_source === "filename") out.metadata_source = "titlepage";
        }
        if (guessed && tp.title) {
          out.title = tp.title.title;
          if (out.metadata_source === "filename") out.metadata_source = "titlepage";
        }
      }
    } catch { /* fallback stands */ }
    return out;
  }

  if (ext === "pdf") {
    try {
      const doc = mupdf.Document.openDocument(data, "book.pdf");
      try {
        const infoTitle = (doc.getMetaData("info:Title") ?? "").trim();
        const infoAuthor = (doc.getMetaData("info:Author") ?? "").trim();
        const infoDate = (doc.getMetaData("info:CreationDate") ?? "").trim();
        if (infoTitle && !mangledTitle(infoTitle)) {
          out.title = infoTitle;
          out.metadata_source = "embedded";
        }
        const authors = cleanAuthorList(infoAuthor ? [infoAuthor] : []);
        if (authors.length) {
          out.authors = authors;
          out.metadata_source = "embedded";
        }
        const total = doc.countPages();
        const indices = [...new Set([...Array.from({ length: Math.min(PDF_FRONT_PAGES, total) }, (_, i) => i), ...Array.from({ length: Math.min(2, total) }, (_, i) => total - 2 + i).filter(i => i >= 0)])];
        const pages = indices.map(i => {
          const page = doc.loadPage(i);
          try {
            const stext = page.toStructuredText("preserve-whitespace,dehyphenate");
            try {
              return { page_index: i, label: page.getLabel() || null, section_path: null, position: (i < PDF_FRONT_PAGES ? "front" : "back") as "front" | "back", text: stext.asText() };
            } finally { stext.destroy(); }
          } finally { page.destroy(); }
        });
        const printed = ownPrintedIsbns(findPrintedIsbns(pages, total, 2));
        out.printed_isbns = printed.map(p => p.isbn13);
        if (printed.length) out.identifiers.isbn = printed[0].isbn13;
        const py = printedYear(findPrintedYears(pages, total, 2));
        if (py) out.year = py.year;
        else if (!out.year) out.year = parseYear(infoDate);
        const guessed = out.metadata_source === "filename" || mangledTitle(out.title);
        if (!out.authors.length || guessed) {
          const tp = scanTitlePage(pages, out.title, { findTitle: guessed });
          if (!out.authors.length && tp.authors.length) {
            out.authors = tp.authors.map(a => a.name);
            if (!tp.authors[0].sources.includes("asserted")) out.authors_guessed = true;
            if (out.metadata_source === "filename") out.metadata_source = "titlepage";
          }
          if (guessed && tp.title) {
            out.title = tp.title.title;
            if (out.metadata_source === "filename") out.metadata_source = "titlepage";
          }
        }
      } finally { doc.destroy(); }
    } catch { /* fallback stands */ }
    return out;
  }

  if (ext === "mobi" || ext === "azw" || ext === "azw3" || ext === "prc") {
    const mobi = extractMobiMetadata(data);
    if (mobi.title && !mangledTitle(mobi.title)) {
      out.title = mobi.title;
      out.metadata_source = "embedded";
    }
    if (mobi.authors?.length) {
      out.authors = mobi.authors;
      out.metadata_source = "embedded";
    }
    if (mobi.year) out.year = mobi.year;
    if (mobi.publisher) out.publisher = mobi.publisher;
    if (mobi.identifiers) Object.assign(out.identifiers, mobi.identifiers);
  }

  return out;
}

/** A file to read for staging. With `copyTo`, its bytes are also written there, unless they aren't the ones expected. */
export interface ReadUploadTask {
  source: string;
  /** The name its title and authors are guessed from when nothing better is found. */
  filename: string;
  ext: UploadExtension;
  copyTo?: string;
  /** What reading this very file gave before (it needs `sha256` too), so it is only copied. */
  known?: UploadFileRead;
  /** The SHA-256 the file must have. One that differs is neither copied nor read: `read` is null. */
  sha256?: string;
}

export interface UploadFileRead { sniff: ReturnType<typeof sniffUpload>; extracted: ExtractedUploadMetadata }
export interface ReadUploadResult { sha256: string; size: number; read: UploadFileRead | null }

export function readUploadData(data: Buffer, ext: UploadExtension, filename: string): UploadFileRead {
  const sniff = sniffUpload(data, ext);
  try {
    return { sniff, extracted: extractUploadMetadata(data, ext, filename, sniff.problem) };
  } catch {
    // Metadata too damaged to parse is no reason to refuse the file: like one with a problem, it gets its name's title.
    return { sniff, extracted: extractUploadMetadata(data, ext, filename, "unreadable") };
  }
}

/**
 * Reads, hashes and copies one file, all of it synchronous: a network share or a damaged PDF can take
 * minutes, so the server runs this in a worker thread (pdfWorkers().upload).
 */
export function readUploadFile(task: ReadUploadTask): ReadUploadResult {
  const data = fs.readFileSync(task.source);
  const sha256 = createHash("sha256").update(data).digest("hex");
  if (task.sha256 && sha256 !== task.sha256) return { sha256, size: data.length, read: null };
  if (task.copyTo) fs.writeFileSync(task.copyTo, data, { mode: 0o600 });
  return { sha256, size: data.length, read: (task.sha256 && task.known) || readUploadData(data, task.ext, task.filename) };
}
