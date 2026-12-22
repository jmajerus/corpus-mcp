import { expect, it } from "vitest";
import { JSDOM, VirtualConsole } from "jsdom";
import { DUPLICATES_HTML } from "../src/web/duplicates.js";

// The Duplicates page's own script, run in jsdom: what each card says a merge does with a record's formats and filing.

type Sizes = Record<string, number>;
const book = (n: number, sizes: Sizes, more: object = {}) => ({
  id: `main:${n}`, uuid: `uuid-${n}`, library: "main", calibre_id: n, title: "The Same Book", authors: ["Ann Author"], year: 2020,
  format: Object.keys(sizes)[0].toLowerCase(), sha256: `sha-${n}`, status: "indexed", error: null, file_size: 1, identifiers: {}, formats: Object.keys(sizes), sizes,
  shelves: [], cover_colour: null, references: {}, filing: {}, contents: {}, fingerprint: `f${n}`, ...more,
});

async function mount(books: ReturnType<typeof book>[]) {
  const pairs = books.flatMap((a, i) => books.slice(i + 1).map(b => ({ books: [a, b], evidence: ["Matching title and authors"], edition_warning: null, writable: true, same_edition: true, dismissed: false, fingerprint: "p" })));
  const data = { groups: [{ key: "g", books, pairs, suggested_keep: books[0].id, suggested_because: "was added first", writable: true, identical: false }], calibre_web_url: null, writable_library: "main", last_scan: null };
  const errors: unknown[] = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", e => errors.push(e));
  const dom = new JSDOM(DUPLICATES_HTML, {
    url: "http://corpus.test/admin/duplicates", runScripts: "dangerously", virtualConsole,
    beforeParse(window) {
      window.fetch = (async (url: string) => ({ ok: true, status: 200, json: async () => String(url).includes("/api/duplicates") ? data : { can_write: true, identity: { email: "me@example.com" } } }) as Response) as typeof fetch;
    },
  });
  const doc = dom.window.document;
  for (let i = 0; i < 200 && !doc.querySelector(".member"); i++) await new Promise(r => setTimeout(r, 5));
  expect(errors).toEqual([]);
  const input = (selector: string) => doc.querySelector(selector) as HTMLInputElement;
  return {
    /** The notes and warnings on a record's card, below its Keep and Trash choice. */
    says: (n: number) => {
      const member = [...doc.querySelectorAll(".member")].find(m => m.querySelector(`[value="main:${n}"]`))!;
      return [...member.querySelectorAll(".choice ~ p")].map(p => [p.className, p.textContent]);
    },
    trash: (n: number) => input(`[data-trash][value="main:${n}"]`),
    click: (selector: string) => input(selector).click(),
  };
}

it("says a format the keeper lacks is added to it, and nothing about a file the keeper has already", async () => {
  const page = await mount([book(1, { EPUB: 10 }), book(2, { EPUB: 10, MOBI: 5, PDF: 20 }, { sha256: "sha-1" }), book(3, { PDF: 20 }, { sha256: "sha-3" })]);
  expect(page.says(1)).toEqual([]);
  expect(page.says(2)).toEqual([["note", "Its MOBI and PDF files are added to the keeper."]]);
  // main:2's PDF is not its indexed file, so equal sizes prove nothing either way.
  expect(page.says(3)).toEqual([["warning", expect.stringMatching(/^main:2, also marked Trash, has a PDF too.*If the two files differ, the merge is blocked\./)]]);
  page.click('[data-trash][value="main:2"]');
  expect(page.says(2)).toEqual([]);
  expect(page.says(3)).toEqual([["note", "Its PDF is added to the keeper."]]);
});

it("warns that a different file in the keeper's format goes to the trash, and what it takes", async () => {
  const page = await mount([book(1, { EPUB: 10, PDF: 7 }), book(2, { EPUB: 10 }), book(3, { PDF: 8 }), book(4, { PDF: 7 })]);
  expect(page.says(2)).toEqual([["warning", "Its EPUB differs from the keeper’s. The merge is blocked until you tick “Retain the keeper’s versions” below; this one then goes to the trash with the record."]]);
  expect(page.says(3)[0][1]).toMatch(/^Its PDF differs from the keeper’s\. /);
  expect(page.says(4)[0][1]).toMatch(/^The keeper has its own PDF\. If the two files differ, the merge is blocked until/);
  page.click("[data-conflicts]");
  expect(page.says(2)).toEqual([["warning", "Its EPUB differs from the keeper’s. This one goes to the trash with the record."]]);
});

it("warns when two trashed records have different files in a format the keeper lacks, whatever is ticked", async () => {
  const page = await mount([book(1, { EPUB: 10 }), book(2, { PDF: 20 }), book(3, { PDF: 20 })]);
  page.click("[data-conflicts]");
  expect(page.says(2)).toEqual([["note", "Its PDF is added to the keeper."]]);
  expect(page.says(3)).toEqual([["warning", "Its PDF differs from the one in main:2, also marked Trash, and the keeper has none. The merge is blocked. Trash one of them at a time, or make one the keeper."]]);
});

it("holds back a second record filed differently from one marked Trash until that one is unticked", async () => {
  const filed = (citekey: string) => ({ references: { citekeys: 1 }, filing: { citekey } });
  const page = await mount([book(1, { EPUB: 10 }), book(2, { PDF: 20 }, filed("a2020")), book(3, { MOBI: 20 }, filed("b2021"))]);
  expect([page.trash(2).checked, page.trash(3).checked, page.trash(3).disabled]).toEqual([true, false, true]);
  expect(page.says(3)).toEqual([["note", expect.stringMatching(/^Cited as b2021, and main:2, marked Trash, as a2020/)]]);
  page.click('[data-trash][value="main:2"]');
  expect(page.trash(3).disabled).toBe(false);
});
