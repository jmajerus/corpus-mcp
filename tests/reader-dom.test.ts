import { expect, it } from "vitest";
import { JSDOM, VirtualConsole } from "jsdom";
import { readerHtml, type ReaderAdjustRequest, type ReaderOptions, type ReaderPagesResponse, type ReaderSaveRequest, type ReaderSaveResponse } from "@jmajerus/reader";

// @jmajerus/reader's browser code, run in jsdom: selecting text, saving it, and each answer the save URL gives.

const PAGES: ReaderPagesResponse = {
  title: "On Trust", authors: ["A. Author"], page_count: 2, page_kind: "page", outline: [], start: 1, end: 2,
  pages: [
    { page: 1, label: "347", section: null, text: "Trust is a bet on the future conduct of others." },
    { page: 2, label: "348", section: null, text: "Second page." },
  ],
  quotes: [{ id: 7, start_page: 1, start_offset: 0, end_page: 1, end_offset: 5, comment: null, tags: [] }],
};

async function mount(answers: ReaderSaveResponse[], pages: ReaderPagesResponse = PAGES, options: Partial<ReaderOptions> = {}) {
  const posts: ReaderSaveRequest[] = [];
  const urls: string[] = [];
  let loads = 0;
  const html = readerHtml({ path: "^/papers/([^/]+)/read$", pagesUrl: "/api/papers/{id}/pages", saveUrl: "/api/papers/{id}/quotes", ...options });
  const dom = new JSDOM(html, {
    url: "http://reader.test/papers/p1/read", runScripts: "dangerously", virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      window.scrollTo = () => {};
      window.HTMLElement.prototype.scrollIntoView = () => {};
      window.fetch = (async (url: string, init?: RequestInit) => {
        const body = String(url).startsWith("/api/papers/p1/pages") ? (urls.push(String(url)), loads++, { ...pages }) : (urls.push(String(url)), posts.push(JSON.parse(String(init!.body))), answers.shift()!);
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
  return { dom, $, posts, urls, select, save, settle, loads: () => loads };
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

it("saves a selection across pages as the stored text joins them, without the headings between", async () => {
  const pages: ReaderPagesResponse = {
    ...PAGES, page_count: 3, page_kind: "location", end: 3, quotes: [],
    pages: [
      { page: 1, label: null, section: "Risk", text: "First paragraph.", separator_before: "\n\n" },
      { page: 2, label: null, section: "Risk", text: "Second one.", separator_before: "\n\n" },
      { page: 3, label: null, section: "Risk", text: "Third.", separator_before: "" },
    ],
  };
  const r = await mount([{ saved: false, reason: "No." }, { saved: false, reason: "No." }, { saved: false, reason: "No." }], pages);
  const doc = r.dom.window.document;
  const text = (n: number) => doc.querySelector(`.rd-pg[data-page="${n}"] .rd-text`)!.firstChild!;
  const heading = (n: number) => doc.querySelector(`.rd-pg[data-page="${n}"] h2`)!.firstChild!;
  const select = (from: Node, a: number, to: Node, b: number) => {
    // Dragged backwards, so the focus comes before the anchor.
    r.dom.window.getSelection()!.setBaseAndExtent(to, b, from, a);
    doc.dispatchEvent(new r.dom.window.Event("selectionchange"));
  };
  select(text(1), 6, text(3), 5);
  await r.save();
  expect(r.posts[0]).toMatchObject({ text: "paragraph.\n\nSecond one.Third", page: 1 });
  // Ends that fall in a heading take in only the text beside it, and the page is the one the text is on.
  select(text(1), 16, heading(3), 4);
  await r.save();
  expect(r.posts[1]).toMatchObject({ text: "Second one.", page: 2 });
  select(heading(2), 2, text(2), 6);
  await r.save();
  expect(r.posts[2]).toMatchObject({ text: "Second", page: 2 });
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

// Moving a quote's ends by the keyboard; dragging, which needs layout, was checked in a browser.
const ADJUST = { adjustUrl: "/api/papers/{id}/quotes/{quote}", quoteUrl: "/quotes/{quote}" };
const TEXT: ReaderPagesResponse = {
  ...PAGES,
  pages: [
    { page: 1, label: "1", section: null, text: "Before it. “Trust is a bet,” she said, on the fu-\nture conduct" },
    { page: 2, label: "2", section: null, text: "of others. The end." },
  ],
  quotes: [{ id: 7, start_page: 1, start_offset: 12, end_page: 1, end_offset: 26, comment: "c", tags: ["t"] }],
};
async function adjusting(answers: ReaderSaveResponse[] = [], pages = TEXT) {
  const r = await mount(answers, pages, ADJUST);
  const key = (id: string, ...keys: string[]) => { for (const k of keys) r.$(id).dispatchEvent(new r.dom.window.KeyboardEvent("keydown", { key: k, bubbles: true })); };
  const shown = () => Array.from(r.$("pages").querySelectorAll("mark.rd-adjusting"), (m) => m.textContent);
  const open = async () => { r.$("quote-7").click(); r.$("qbadjust").click(); await r.settle(); };
  return { ...r, key, shown, open, adjusts: r.posts as unknown as ReaderAdjustRequest[] };
}

it("offers to open a clicked highlight's quote or move its ends, and closes on Escape", async () => {
  const r = await adjusting();
  expect(r.$("quote-7").textContent).toBe("Trust is a bet");
  r.$("quote-7").click();
  expect(r.$("quotebar").style.display).toBe("block");
  expect(r.$("qbname").textContent).toBe("Quote #7");
  expect(r.$("qbinfo").textContent).toBe("c · t");
  expect((r.$("qbopen") as HTMLAnchorElement).getAttribute("href")).toBe("/quotes/7");
  expect([r.$("qbadjust").hidden, r.$("qbsave").hidden, r.$("hstart").hidden]).toEqual([false, true, true]);
  r.key("quotebar", "Escape");
  expect(r.$("quotebar").style.display).toBe("none");
});

it("says why instead, for a quote whose ends can't be moved", async () => {
  const r = await adjusting([], { ...TEXT, quotes: [{ ...TEXT.quotes[0], not_adjustable: "it has marks" }] });
  r.$("quote-7").click();
  expect(r.$("qbadjust").hidden).toBe(true);
  expect(r.$("qbmsg").textContent).toBe("Its ends can't be moved: it has marks.");
});

it("moves each end by whole words, with or without their punctuation, across a page and no further than the other end", async () => {
  const r = await adjusting();
  await r.open();
  expect([r.$("hstart").hidden, r.$("hend").hidden, (r.$("qbsave") as HTMLButtonElement).disabled]).toEqual([false, false, true]);
  const step = (end: string, key: string) => { r.key(end, key); return r.shown(); };
  expect(step("hstart", "ArrowLeft")).toEqual(["“Trust is a bet"]);
  expect(step("hstart", "ArrowLeft")).toEqual(["it. “Trust is a bet"]);
  expect(step("hend", "ArrowRight")).toEqual(["it. “Trust is a bet,”"]);
  expect((r.$("qbsave") as HTMLButtonElement).disabled).toBe(false);
  expect(r.$("qbmsg").textContent).toBe("");
  // A word broken by a hyphen at a line's end is one word.
  for (let i = 0; i < 4; i++) step("hend", "ArrowRight");
  expect(step("hend", "ArrowRight")).toEqual(["it. “Trust is a bet,” she said, on the"]);
  expect(step("hend", "ArrowRight")).toEqual(["it. “Trust is a bet,” she said, on the fu-\nture"]);
  step("hend", "ArrowRight");
  expect(step("hend", "ArrowRight")).toEqual(["it. “Trust is a bet,” she said, on the fu-\nture conduct", "of"]);
  expect(r.$("qbtext").textContent).toMatch(/conduct\nof$/);
  for (let i = 0; i < 40; i++) step("hstart", "ArrowRight");
  expect(r.shown()).toEqual(["of"]);
  expect(step("hend", "ArrowLeft")).toEqual(["of"]);
  expect(r.$("qbmsg").textContent).toMatch(/cuts words/);
  // Cancelling puts the highlights back.
  r.$("qbclose").click();
  expect(r.shown()).toEqual([]);
  expect(r.$("quote-7").textContent).toBe("Trust is a bet");
  expect(r.$("hend").hidden).toBe(true);
});

it("posts the new words, the old ones, and where the new ends are, then reloads at the quote", async () => {
  const r = await adjusting([{ saved: true, quote: { id: 7 }, warnings: ["Posted later."] }]);
  await r.open();
  r.key("hend", "ArrowRight");
  r.$("qbsave").click();
  await r.settle();
  expect(r.urls).toEqual(["/api/papers/p1/pages?start=1&count=4", "/api/papers/p1/quotes/7", "/api/papers/p1/pages?start=1&count=4"]);
  expect(r.adjusts).toEqual([{ text: "Trust is a bet,”", was: "Trust is a bet", at: { start_page: 1, start_offset: 12, end_page: 1, end_offset: 28 }, request_id: expect.stringMatching(/^adjust-/) }]);
  expect(r.$("toast").textContent).toBe("Saved quote #7 with its new ends. Posted later.");
  expect(r.$("quotebar").style.display).toBe("none");
  expect(r.dom.window.location.hash).toBe("#rd-quote-7");
});

it("keeps the ends as they are when they aren't saved, and retries with the same request id until they move", async () => {
  const no = { saved: false, reason: "Not found." };
  const r = await adjusting([no, no, no]);
  await r.open();
  const save = async () => { r.$("qbsave").click(); await r.settle(); };
  r.key("hend", "ArrowRight");
  await save();
  expect(r.$("qbmsg").textContent).toBe("Not found.");
  expect(r.shown()).toEqual(["Trust is a bet,”"]);
  await save();
  r.key("hend", "ArrowRight");
  await save();
  const ids = r.adjusts.map((a) => a.request_id);
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[0]);
});

it("loads a page on either side of a quote at the edge of those shown", async () => {
  const r = await adjusting([], { ...TEXT, start: 2, end: 2, page_count: 9, pages: [TEXT.pages[1]], quotes: [{ ...TEXT.quotes[0], start_page: 2, end_page: 2, start_offset: 0, end_offset: 9 }] });
  await r.open();
  expect(r.urls.at(-1)).toBe("/api/papers/p1/pages?start=1&count=4");
  expect(r.shown()).toEqual(["of others"]);
});

it("loads enough pages for either end of a quote that fills those shown to move past them", async () => {
  const page = (n: number) => ({ page: n, label: null, section: null, text: "word here" });
  const quote = (start_page: number, end_page: number) => [{ ...TEXT.quotes[0], start_page, end_page, start_offset: 0, end_offset: 9 }];
  for (const [first, last, url] of [[3, 6, "start=2&count=6"], [2, 4, "start=1&count=5"]] as const) {
    const pages: ReaderPagesResponse = { ...TEXT, start: first, end: 6, page_count: 9, pages: [3, 4, 5, 6].map(page), quotes: quote(first, last) };
    if (first === 2) Object.assign(pages, { start: 2, pages: [2, 3, 4, 5].map(page), end: 5 });
    const r = await adjusting([], pages);
    r.$("quote-7").click();
    Object.assign(pages, { start: first - 1, end: last + 1, pages: Array.from({ length: last - first + 3 }, (_, i) => page(first - 1 + i)) });
    r.$("qbadjust").click();
    await r.settle();
    expect(r.urls.at(-1)).toBe("/api/papers/p1/pages?" + url);
    r.key("hend", "ArrowRight");
    expect(r.shown()).toHaveLength(last - first + 2);
    r.key("hstart", "ArrowLeft");
    expect(r.shown()).toHaveLength(last - first + 3);
  }
});

it("says nothing changed, not that it saved, when the quote already has the words", async () => {
  const r = await adjusting([{ saved: false, already: true, reason: "This request_id already moved this quote's ends.", quote: { id: 7 } }]);
  await r.open();
  r.key("hend", "ArrowRight");
  r.$("qbsave").click();
  await r.settle();
  expect(r.$("toast").textContent).toBe("Quote #7 already has these words.");
  expect(r.$("quotebar").style.display).toBe("none");
});

it("opens the quote at once for someone who can't save, or where ends can't be moved", async () => {
  for (const options of [{ quoteUrl: "#q-{quote}" }, { ...ADJUST, quoteUrl: "#q-{quote}", whoamiUrl: "/api/papers/p1/pages-whoami" }]) {
    const r = await mount([], TEXT, options);
    r.$("quote-7").click();
    expect(r.dom.window.location.hash).toBe("#q-7");
  }
});
