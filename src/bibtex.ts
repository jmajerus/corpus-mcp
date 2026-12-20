/** BibTeX for filing a Calibre book in Zotero from its own metadata (no ISBN lookup). */
import { validIsbn } from "./isbn.js";

const SPECIAL = /[\\{}&%$#_~^]/g;
const ESCAPES: Record<string, string> = {
  "\\": "\\textbackslash{}", "{": "\\{", "}": "\\}", "&": "\\&", "%": "\\%", "$": "\\$", "#": "\\#", "_": "\\_",
  "~": "\\textasciitilde{}", "^": "\\textasciicircum{}",
};

export function escapeBibtex(value: string): string {
  return value.replace(SPECIAL, (c) => ESCAPES[c]).replace(/\s+/g, " ").trim();
}

/** "Gough, James" for a person (Calibre's sort form), "{Apple Inc.}" for an organization. */
export function bibtexName(name: string, sort: string | undefined): string {
  return sort?.includes(",") ? escapeBibtex(sort) : `{${escapeBibtex(name)}}`;
}

export interface BibtexBook {
  citekey: string;
  title: string;
  authors: string[];
  authorSorts: string[];
  /** The names in authors that are editors: filed as BibTeX editor, which Zotero imports as its editor role. */
  editors?: string[];
  publisher: string | null;
  year: number | null;
  isbn: string | null;
  calibreUuid: string | null;
}

export function bookBibtex(b: BibtexBook): string {
  const editors = new Set(b.editors ?? []);
  const named = (want: boolean) => b.authors
    .map((name, i) => (name && name !== "Unknown" && editors.has(name) === want ? bibtexName(name, b.authorSorts[i]) : null))
    .filter((n): n is string => n !== null);
  const names = named(false);
  const editorNames = named(true);
  const fields: [string, string | null][] = [
    ["title", escapeBibtex(b.title)],
    ["author", names.length ? names.join(" and ") : null],
    ["editor", editorNames.length ? editorNames.join(" and ") : null],
    ["publisher", b.publisher ? escapeBibtex(b.publisher) : null],
    ["year", b.year ? String(b.year) : null],
    // An ISBN that fails its check digit is left out; reference managers reject it.
    ["isbn", b.isbn ? validIsbn(b.isbn) : null],
    ["note", b.calibreUuid ? `Calibre UUID: ${b.calibreUuid}` : null],
  ];
  const body = fields.filter(([, v]) => v).map(([k, v]) => `  ${k} = {${v}},`).join("\n");
  return `@book{${b.citekey},\n${body}\n}`;
}
