import { expect, it } from "vitest";
import { HELD_LABELS, PUBLIC_WORDS, publicLabel, readerHtml, readerParts, readerRange } from "@jmajerus/reader";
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

it("offers to move a quote's ends only where it can save, and is given an adjust URL", () => {
  const base = { path: "^/x/([^/]+)$", pagesUrl: "/p/{id}" };
  for (const o of [base, { ...base, saveUrl: "/s/{id}" }, { ...base, adjustUrl: "/s/{id}/{quote}" }]) expect(readerParts(o).body).not.toContain("rd-quotebar");
  const parts = readerParts({ ...base, saveUrl: "/s/{id}", adjustUrl: "/s/{id}/{quote}", labels: { adjust: "Resize" } });
  for (const id of ["rd-quotebar", "rd-hstart", "rd-hend"]) expect(parts.body).toContain(`id="${id}"`);
  expect(parts.body).toContain(">Resize</button>");
  expect(() => new Function(parts.script)).not.toThrow();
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
  for (const url of ["/api/books/{id}/pages", "/api/books/{id}/quotes", "/api/books/{id}/quotes/{quote}", "/api/whoami", "/admin/quotes/{quote}"]) expect(READER_HTML).toContain(JSON.stringify(url));
});

it("labels a quote's place on the public site in the suite's words", () => {
  const t = (pub: Parameters<typeof publicLabel>[0], site?: Parameters<typeof publicLabel>[1]) => publicLabel(pub, site);
  expect(t({ shown: true, held: null }, "quotes")).toEqual({ text: "public", isPublic: true });
  expect(t({ shown: true, held: null, promoted: true }, "quotes")).toEqual({ text: "public · promoted", isPublic: true });
  expect(t({ shown: true, held: "tagged" }, "quotes")).toEqual({ text: "public · leaves at the next build: tagged private", isPublic: true });
  expect(t({ shown: false, held: "unparsed" }, "quotes")).toEqual({ text: "private · couldn't be read", isPublic: false });
  expect(t({ shown: false, held: null, promoted: true }, "quotes")).toEqual({ text: "private · promoted: joins at the next build", isPublic: false });
  expect(t({ shown: false, held: null }, "quotes")).toEqual({ text: "private · joins at the next build", isPublic: false });
  expect(t({ shown: false, held: "embargoed" }, "quotes").text).toBe("private · embargoed");
  expect(t(undefined, "quotes")).toEqual({ text: "public? not known", isPublic: false });
  expect(t({ shown: true, held: null }, "none")).toEqual({ text: "private · the public site shows no quotes' words", isPublic: false });
  expect(t({ shown: true, held: null })).toEqual({ text: "public", isPublic: true });
  // The function's own copy of the words (its source goes to the page alone) matches the exported ones.
  for (const [held, words] of Object.entries(HELD_LABELS)) expect(t({ shown: false, held }, "quotes").text).toBe(`${PUBLIC_WORDS.private} · ${words}`);
  expect(t({ shown: false, held: null }).text).toBe(`${PUBLIC_WORDS.private} · ${PUBLIC_WORDS.joins}`);
  expect(t({ shown: false, held: null, promoted: true }).text).toBe(`${PUBLIC_WORDS.private} · ${PUBLIC_WORDS.promoted}: ${PUBLIC_WORDS.joins}`);
  expect(t({ shown: true, held: null }).text).toBe(PUBLIC_WORDS.public);
  expect(t({ shown: true, held: null, promoted: true }).text).toBe(`${PUBLIC_WORDS.public} · ${PUBLIC_WORDS.promoted}`);
  for (const [held, words] of Object.entries(HELD_LABELS)) {
    expect(t({ shown: true, held }).text).toBe(`${PUBLIC_WORDS.public} · ${PUBLIC_WORDS.leaves}: ${words}`);
  }
  expect(t(null).text).toBe(PUBLIC_WORDS.unknown);
  expect(t(null, "catalogue").text).toBe(`${PUBLIC_WORDS.private} · ${PUBLIC_WORDS.noQuotes}`);
});
