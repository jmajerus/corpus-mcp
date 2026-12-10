import { readerParts } from "@jmajerus/reader";
import { MAX_QUOTE } from "../quotes.js";
import { page } from "./layout.js";

/**
 * /admin/books/<id>/read: a book's text page by page, with its quotes from quote-mcp highlighted, and
 * select-to-quote, saved to quote-mcp. A highlight opens the quote in quote-mcp's admin, to edit or delete, or has its
 * ends dragged to lengthen or trim it.
 * The Reader itself is @jmajerus/reader, shared with papers-mcp; the pages, save, and adjust routes are in server.ts.
 */
const reader = readerParts({
  path: "^/admin/books/([^/]+)/read$",
  pagesUrl: "/api/books/{id}/pages",
  backUrl: "/admin/books/{id}",
  saveUrl: "/api/books/{id}/quotes",
  adjustUrl: "/api/books/{id}/quotes/{quote}",
  quoteUrl: "/admin/quotes/{quote}",
  whoamiUrl: "/api/whoami",
  maxQuote: MAX_QUOTE,
  labels: {
    sections: "Chapters…",
    readOnly: "Read-only: sign in through Cloudflare Access to save quotes.",
    signIn: "Sign in through Cloudflare Access to save quotes.",
    saved: "Saved quote #{id} in quote-mcp.",
  },
});

export const READER_HTML = page({ title: reader.title, nav: "books", css: reader.css, body: reader.body, script: reader.script });
