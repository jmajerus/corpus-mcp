import { expect, it } from "vitest";
import { JSDOM, VirtualConsole } from "jsdom";
import { readerHtml, type ReaderPagesResponse, type ReaderSaveRequest, type ReaderSaveResponse } from "@jmajerus/reader";

// @jmajerus/reader's browser code, run in jsdom: selecting text, saving it, and each answer the save URL gives.

const PAGES: ReaderPagesResponse = {
  title: "On Trust", authors: ["A. Author"], page_count: 2, page_kind: "page", outline: [], start: 1, end: 2,
  pages: [
    { page: 1, label: "347", section: null, text: "Trust is a bet on the future conduct of others." },
    { page: 2, label: "348", section: null, text: "Second page." },
  ],
  quotes: [{ id: 7, start_page: 1, start_offset: 0, end_page: 1, end_offset: 5, comment: null, tags: [] }],
};

async function mount(answers: ReaderSaveResponse[], pages: ReaderPagesResponse = PAGES) {
  const posts: ReaderSaveRequest[] = [];
  let loads = 0;
  const html = readerHtml({ path: "^/papers/([^/]+)/read$", pagesUrl: "/api/papers/{id}/pages", saveUrl: "/api/papers/{id}/quotes" });
  const dom = new JSDOM(html, {
    url: "http://reader.test/papers/p1/read", runScripts: "dangerously", virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      window.scrollTo = () => {};
      window.fetch = (async (url: string, init?: RequestInit) => {
        const body = String(url).startsWith("/api/papers/p1/pages") ? (loads++, pages) : (posts.push(JSON.parse(String(init!.body))), answers.shift()!);
        return { ok: true, status: 200, json: async () => body } as Response;
      }) as typeof fetch;
    },
  });
  const doc = dom.window.document;
  const $ = (id: string) => doc.getElementById("rd-" + id) as HTMLElement;
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
  await settle();
  function select(from: number, to: number) {
    const text = doc.querySelector('.rd-pg[data-page="1"] .rd-text')!.lastChild!;
    const range = doc.createRange();
    range.setStart(text, from); range.setEnd(text, to);
    const sel = dom.window.getSelection()!;
    sel.removeAllRanges(); sel.addRange(range);
    doc.dispatchEvent(new dom.window.Event("selectionchange"));
  }
  async function save() { $("qsave").click(); await settle(); }
  return { dom, $, posts, select, save, loads: () => loads };
}

it("draws the page, its printed number, and a saved quote's highlight with an rd- id", async () => {
  const { $ } = await mount([]);
  expect($("sub").textContent).toBe("A. Author · pages 1–2 of 2");
  expect($("pages").querySelector("h2")!.textContent).toBe("page 1 · printed 347");
  expect($("quote-7").textContent).toBe("Trust");
});

it("posts the selection with its note and tags, then closes the bar and reloads", async () => {
  const r = await mount([{ saved: true, quote: { id: 8 } }]);
  r.select(10, 16); // the text node after the <mark> is " is a bet on…"
  expect(r.$("savebar").style.display).toBe("block");
  (r.$("qnote") as HTMLInputElement).value = "a definition";
  (r.$("tagin") as HTMLInputElement).value = "trust, risk";
  await r.save();
  expect(r.posts).toHaveLength(1);
  expect(r.posts[0]).toMatchObject({ text: "on the", page: 1, comment: "a definition", tags: ["trust", "risk"] });
  expect(r.posts[0].request_id).toMatch(/^reader-/);
  expect(r.$("toast").textContent).toBe("Saved quote #8.");
  expect(r.$("savebar").style.display).toBe("none");
  expect((r.$("qnote") as HTMLInputElement).value).toBe("");
  expect(r.$("tagchips").textContent).toBe("");
  expect(r.loads()).toBe(2);
});

it("keeps the bar open with the reason when the text isn't found, and retries with the same request id", async () => {
  const r = await mount([{ saved: false, reason: "Not found in the text.", closest: [{ page: 2 }] }, { saved: false, already: true, quote: { id: 8 } }]);
  r.select(10, 16);
  await r.save();
  expect(r.$("qmsg").textContent).toBe("Not found in the text. Closest: page 2.");
  expect(r.$("savebar").style.display).toBe("block");
  await r.save();
  expect(r.posts).toHaveLength(2);
  expect(r.posts[1].request_id).toBe(r.posts[0].request_id);
  expect(r.$("toast").textContent).toBe("Already saved, as quote #8.");
  expect(r.$("savebar").style.display).toBe("none");
});

it("gives a new selection a new request id", async () => {
  const r = await mount([{ saved: false, reason: "No." }, { saved: false, reason: "No." }]);
  r.select(10, 16); await r.save();
  r.select(17, 20); await r.save();
  expect(r.posts[1].request_id).not.toBe(r.posts[0].request_id);
});

it("says on each highlight whether its quote is public, and outlines a public one", async () => {
  const quote = PAGES.quotes[0];
  const page = (quotes: ReaderPagesResponse["quotes"], site?: ReaderPagesResponse["public_site"]) =>
    ({ ...PAGES, quotes, ...(site ? { public_site: site } : {}) });
  const plain = await mount([]);
  expect(plain.$("quote-7").title).toBe("Quote #7");
  expect(plain.$("quote-7").className).toBe("");

  const shown = await mount([], page([{ ...quote, public: { shown: true, held: null } }], "quotes"));
  expect(shown.$("quote-7").title).toBe("Quote #7 · public");
  expect(shown.$("quote-7").className).toBe("rd-public");

  const two = { ...quote, id: 9, start_offset: 9, end_offset: 14 };
  const mixed = await mount([], page([{ ...quote, public: { shown: false, held: "agent" } }, two]));
  expect(mixed.$("quote-7").title).toBe("Quote #7 · private · saved by an agent");
  expect(mixed.$("quote-9").title).toBe("Quote #9 · public? not known");
  expect(mixed.$("quote-9").className).toBe("");

  const off = await mount([], page([{ ...quote, public: { shown: true, held: null } }], "catalogue"));
  expect(off.$("quote-7").title).toBe("Quote #7 · private · the public site shows no quotes' words");
  expect(off.$("quote-7").className).toBe("");
});
