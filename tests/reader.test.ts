import { expect, it } from "vitest";
import { readerHtml, readerParts, readerRange } from "@jmajerus/reader";
import { READER_HTML } from "../src/web/quotes.js";

// @jmajerus/reader: one page for every document, mounted on the host's routes (corpus-mcp's books,
// papers-mcp's papers). Rendering in a browser was checked by hand against both; these pin the contract.

it("builds a read-only Reader without a save bar, and one with it when given a save URL", () => {
  const readOnly = readerParts({ path: "^/papers/([^/]+)/read$", pagesUrl: "/api/papers/{id}/pages" });
  expect(readOnly.body).not.toContain("rd-savebar");
  const saving = readerParts({ path: "^/x/([^/]+)$", pagesUrl: "/p/{id}", saveUrl: "/s/{id}", labels: { saveQuote: "Keep" } });
  expect(saving.body).toContain('id="rd-savebar"');
  expect(saving.body).toContain(">Keep</button>");
  for (const parts of [readOnly, saving]) expect(() => new Function(parts.script)).not.toThrow();
});

it("keeps option values from closing the script element", () => {
  const { script } = readerParts({ path: "^/x/([^/]+)$", pagesUrl: "/p/{id}", labels: { reader: "</script><b>" } });
  expect(script).not.toContain("</script>");
  expect(readerHtml({ path: "^/x/([^/]+)$", pagesUrl: "/p/{id}", labels: { reader: "A & B" } })).toContain("<title>A &amp; B</title>");
});

it("clamps the range a pages request asks for", () => {
  expect(readerRange(6, "3", "4")).toEqual({ start: 3, end: 6 });
  expect(readerRange(6, null, null)).toEqual({ start: 1, end: 4 });
  expect(readerRange(6, "99", "50")).toEqual({ start: 6, end: 6 });
  expect(readerRange(100, "-2", "50")).toEqual({ start: 1, end: 12 });
});

it("mounts on corpus-mcp's book routes, saving to quote-mcp", () => {
  expect(READER_HTML).toContain('id="rd-savebar"');
  for (const url of ["/api/books/{id}/pages", "/api/books/{id}/quotes", "/api/whoami", "/admin/quotes/{quote}"]) expect(READER_HTML).toContain(JSON.stringify(url));
});
