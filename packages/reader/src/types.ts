import type { PublicSite, QuotePublic } from "./public.js";

/** A quote the Reader highlights: pages 1-based, offsets into the page's text as the pages response gives it. */
export interface ReaderQuote {
  id: number | string;
  start_page: number; start_offset: number; end_page: number; end_offset: number;
  comment: string | null; tags: string[];
  /** Where a click on the highlight goes; else the quoteUrl option, else nowhere. */
  href?: string;
  /** Whether quote-mcp's public site shows it (see publicLabel); absent when that isn't known. */
  public?: QuotePublic;
  /** Why its ends can't be moved, when they can't: the Reader says so instead of offering to (see adjustUrl). */
  not_adjustable?: string | null;
  [extra: string]: unknown;
}

/** What the pages URL answers (GET <pagesUrl>?start=&count=); extra fields are ignored. */
export interface ReaderPagesResponse {
  title: string;
  authors: string[];
  page_count: number;
  /** "location" for reflowable documents, whose positions aren't printed pages; anything else reads "page". */
  page_kind: string;
  /** Sections to jump to; `page` is 1-based. */
  outline: { level: number; title: string; page: number }[];
  /** The range served, after clamping. */
  start: number; end: number;
  /** `page` is 1-based; `label` is the printed page number to show, `section` the section path. */
  pages: {
    page: number; label: string | null; section: string | null; text: string;
    /** What joins this page's text to the one before it; a newline when absent. */
    separator_before?: string | null;
  }[];
  quotes: ReaderQuote[];
  /** Tags to suggest for a new quote. */
  quote_tags?: string[];
  /** Why quotes couldn't be shown, when they couldn't. */
  quotes_error?: string;
  /**
   * How much quote-mcp's public site shows. With this or any quote's `public`, each highlight says whether
   * the quote is public, and a public one is outlined.
   */
  public_site?: PublicSite;
  [extra: string]: unknown;
}

/** What the page posts to the save URL. */
export interface ReaderSaveRequest { text: string; page: number; comment: string; tags: string[]; request_id: string }

/** What the page posts to the adjust URL: a saved quote's new words, the ones it had, and where its new ends are. */
export interface ReaderAdjustRequest {
  text: string; was: string;
  at: { start_page: number; start_offset: number; end_page: number; end_offset: number };
  request_id: string;
}

/** What the save and adjust URLs answer: saved, already saved, or not saved with a reason. */
export interface ReaderSaveResponse {
  saved: boolean;
  already?: boolean;
  quote?: { id: number | string };
  warnings?: string[];
  reason?: string;
  closest?: { page: number }[];
  [extra: string]: unknown;
}

/** Words the page shows; `{…}` are filled in. */
export interface ReaderLabels {
  reader: string;
  page: string;
  location: string;
  printed: string;
  locationNote: string;
  pageRange: string;
  locationRange: string;
  sections: string;
  previous: string;
  next: string;
  goTo: string;
  selectToSave: string;
  readOnly: string;
  signIn: string;
  quotesNotShown: string;
  quote: string;
  saveQuote: string;
  cancel: string;
  note: string;
  tags: string;
  addTag: string;
  removeTag: string;
  add: string;
  tooLong: string;
  closest: string;
  saved: string;
  alreadySaved: string;
  openQuote: string;
  adjust: string;
  close: string;
  saveEnds: string;
  startHandle: string;
  endHandle: string;
  adjustHint: string;
  dropsWords: string;
  notAdjustable: string;
  adjusted: string;
  alreadyAdjusted: string;
}

export const DEFAULT_LABELS: ReaderLabels = {
  reader: "Reader",
  page: "page",
  location: "location",
  printed: "printed",
  locationNote: "locations are reading positions, not page numbers",
  pageRange: "pages {start}–{end} of {count}",
  locationRange: "locations {start}–{end} of {count}",
  sections: "Sections…",
  previous: "← Previous",
  next: "Next →",
  goTo: "Page",
  selectToSave: "Select text to save it as a quote.",
  readOnly: "Read-only: sign in to save quotes.",
  signIn: "Sign in to save quotes.",
  quotesNotShown: "Quotes not shown:",
  quote: "Quote #{id}",
  saveQuote: "Save as quote",
  cancel: "Cancel",
  note: "Note (optional)",
  tags: "Tags",
  addTag: "Add a tag: a theme, a form, a link",
  removeTag: "Remove tag {tag}",
  add: "Add",
  tooLong: "Too long: quotes are limited to {max} characters.",
  closest: "Closest: page {pages}.",
  saved: "Saved quote #{id}.",
  alreadySaved: "Already saved, as quote #{id}.",
  openQuote: "Open",
  adjust: "Adjust",
  close: "Close",
  saveEnds: "Save",
  startHandle: "Start of the quote",
  endHandle: "End of the quote",
  adjustHint: "Drag either handle, or use the arrow keys, to move that end.",
  dropsWords: "This cuts words from the quote. A piece that already quotes them won't match it any more.",
  notAdjustable: "Its ends can't be moved: {reason}.",
  adjusted: "Saved quote #{id} with its new ends.",
  alreadyAdjusted: "Quote #{id} already has these words.",
};

export interface ReaderOptions {
  /**
   * A regular expression (source) matched against location.pathname, whose first group is the document's
   * id, e.g. "^/admin/books/([^/]+)/read$". Ids are opaque.
   */
  path: string;
  /** GET, answering ReaderPagesResponse; "{id}" is filled in, e.g. "/api/books/{id}/pages". */
  pagesUrl: string;
  /** The link back from the Reader, e.g. "/admin/books/{id}"; none when omitted. */
  backUrl?: string;
  /** POST ReaderSaveRequest, answering ReaderSaveResponse. Omit it and the Reader is read-only, with no save bar. */
  saveUrl?: string;
  /**
   * POST ReaderAdjustRequest, answering ReaderSaveResponse: moves the ends of a saved quote. "{id}" and "{quote}" are
   * filled in. With it (and a saveUrl), someone who may save and clicks a highlight can open the quote or drag its ends.
   */
  adjustUrl?: string;
  /** Where a highlight goes when its quote has no href: "{id}" and "{quote}" are filled in. */
  quoteUrl?: string;
  /** GET, answering { can_write }; without it, a Reader with a saveUrl assumes it may save. */
  whoamiUrl?: string;
  /** Pages per screen; 4 by default. */
  pageSize?: number;
  /** The longest quote the save bar accepts; 2000 by default. */
  maxQuote?: number;
  labels?: Partial<ReaderLabels>;
}

/** The options as the page's code receives them. */
export type ClientConfig = Required<Pick<ReaderOptions, "path" | "pagesUrl" | "pageSize" | "maxQuote">> &
  Pick<ReaderOptions, "backUrl" | "saveUrl" | "adjustUrl" | "quoteUrl" | "whoamiUrl"> & { labels: ReaderLabels };
