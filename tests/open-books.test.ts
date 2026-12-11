import { createHash } from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { openDataStore } from "../src/data.js";
import { openDatabase } from "../src/db.js";
import { scanLibraries } from "../src/indexer.js";
import { OpenBooks, pagePdfs, pdfNotes, searchCatalogue, searchWords } from "../src/open-books.js";
import { type OtlCatalogue, otlCatalogue, otlNet, parseCsv, parseOtlCsv } from "../src/otl.js";
import { fetchPublic, isPublicAddress, publicLookup, publicNet, publicUrl } from "../src/public-fetch.js";
import { createServer, serveHttp } from "../src/server.js";
import { listStagedUploads, removeStagedUpload, uploadBatchPlan } from "../src/upload.js";
import { Vocabulary } from "../src/vocabulary.js";
import { OPEN_BOOKS_HTML } from "../src/web/open-books.js";
import { UPLOAD_HTML } from "../src/web/upload.js";
import { makeLibrary, makePdf, tempDir } from "./fixtures.js";

const HEADER = "Otl id,Title,Copyright year,Contributors,Publisher,Description,License,ISBN10,ISBN13,Library URL,Subject 1,Subject 2,Type 1,URL 1,Price 1,Type 2,URL 2,Price 2";
const page = (slug: string) => `https://open.umn.edu/opentextbooks/textbooks/${slug}`;
/** A catalogue row: [id, title, contributors, description, subject, PDF link]. */
type Row = [number, string, string, string, string, string?];
const csv = (rows: Row[]) => [HEADER, ...rows.map(([id, title, who, text, subject, pdf]) => [id, title, 2020, who, "Some Press", text, "Attribution", "", "", page(`b${id}`), subject, "",
  "Online", `https://press.example.org/b${id}`, "$0.00", pdf ? "PDF" : "", pdf ?? "", ""].map(v => `"${String(v).replaceAll('"', '""')}"`).join(","))].join("\r\n");

const ROWS: Row[] = [
  [1, "Foundations of Epidemiology - 2nd Edition", "Marit Bovbjerg - Author", "How to read an epidemiologic study.", "Medicine", "https://press.example.org/epi.pdf"],
  [2, "Statistics for Everyone", "Ann Author - Author / Ed Itor - Editor / Pic Ture - Illustrator", "Covers probability, and a \"chapter\" on\nepidemiology.", "Mathematics", "https://refuses.example.com/stats"],
  [3, "Networks", "Ann Author - Author", "Weak ties.", "Computer Science", "https://press.example.org/networks.pdf"],
  [4, "Social Psychology", "Sam Sosh - Author", "Groups and minds.", "Psychology"],
  [5, "Cognitive Psychology", "Cog Nito - Author", "Memory.", "Psychology", "https://press.example.org/cognitive"],
];

const longPdf = (title: string) => makePdf({ pages: Array.from({ length: 45 }, (_, i) => [i ? `Page ${i + 1}` : title]) });
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

const realFetch = otlNet.fetch, realOpen = publicNet.open;
/** What each address answers: a body, or [status, headers, body]. */
let sites: Record<string, Buffer | string | [number, Record<string, string>, (Buffer | string)?]>;
let asked: string[];

beforeEach(() => {
  sites = {}; asked = [];
  otlNet.fetch = (async () => new Response(csv(ROWS))) as typeof fetch;
  publicNet.open = async (url) => {
    asked.push(url.href);
    const answer = sites[url.href];
    if (answer === undefined) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    const [status, headers, body] = Array.isArray(answer) ? answer : [200, {}, answer];
    const data = Buffer.from(body ?? "");
    return {
      status, headers: { ...(typeof body === "string" ? { "content-type": "text/html" } : {}), ...headers }, close: () => {},
      body: (async function* () { for (let i = 0; i < data.length; i += 4000) yield data.subarray(i, i + 4000); })(),
    };
  };
});
afterEach(() => { otlNet.fetch = realFetch; publicNet.open = realOpen; });

describe("the Open Textbook Library catalogue", () => {
  it("reads CSV fields that hold commas, quotes and line breaks", () => {
    expect(parseCsv('﻿a,"b, ""c""\nd",\r\ne,f,g\n')).toEqual([["a", 'b, "c"\nd', ""], ["e", "f", "g"]]);
  });

  it("separates editions from titles, keeps volumes, and leaves out illustrators", () => {
    const books = parseOtlCsv(csv([...ROWS, [8, "The Adventure of Physics - Vol. II: Relativity", "", "", ""], [9, "Math in Society - Edition 2.5", "", "", ""],
      [10, "Social Problems - Continuity and Change", "", "", ""], [11, "Off site", "", "", ""]]).replace(page("b11"), "https://elsewhere.example/b11"));
    expect(books.map(b => [b.title, b.edition])).toEqual([
      ["Foundations of Epidemiology", "2nd Edition"], ["Statistics for Everyone", null], ["Networks", null], ["Social Psychology", null], ["Cognitive Psychology", null],
      ["The Adventure of Physics - Vol. II: Relativity", null], ["Math in Society", "Edition 2.5"], ["Social Problems - Continuity and Change", null],
    ]);
    expect(books[1]).toMatchObject({ authors: ["Ann Author", "Ed Itor"], year: 2020, license: "Attribution", links: [{ type: "Online" }, { type: "PDF", url: "https://refuses.example.com/stats" }] });
  });

  it("refuses a file that isn't the catalogue", () => {
    expect(() => parseOtlCsv("<!doctype html><title>Down</title>")).toThrow(/not the CSV expected/);
    expect(() => parseOtlCsv(HEADER)).toThrow(/no books/);
  });

  it("uses an older copy when a download fails, and doesn't try again at once", async () => {
    const dir = tempDir();
    let requests = 0;
    const file = path.join(dir, "otl-catalogue.json");
    fs.writeFileSync(file, JSON.stringify({ format: 2, fetched_at: "2020-01-01T00:00:00Z", books: [{ id: 1, title: "Old", authors: [], isbns: [], year: null, url: page("old") }] }));
    otlNet.fetch = (async () => { requests++; return new Response("down", { status: 503 }); }) as typeof fetch;
    for (let i = 0; i < 2; i++) expect((await otlCatalogue(dir)).books[0].title).toBe("Old");
    expect(requests).toBe(1);
  });

  it("downloads again over a catalogue saved by an earlier version", async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "otl-catalogue.json"), JSON.stringify({ fetched_at: new Date().toISOString(), books: [] }));
    expect((await otlCatalogue(dir)).books).toHaveLength(5);
  });
});

describe("searching it", () => {
  const catalogue: OtlCatalogue = { fetched_at: "2026-01-01T00:00:00Z", books: parseOtlCsv(csv(ROWS)) };
  const search = (q: string, limit = 10) => searchCatalogue(catalogue, q, limit).map(h => [h.book.id, h.match]);

  it("puts titles before descriptions, and books with every word before those with most", () => {
    expect(search("epidemiology")).toEqual([[1, "all_words"], [2, "all_words"]]);
    expect(search("cognitive psychology")).toEqual([[5, "all_words"]]);
    expect(search("social group psychology memory")).toEqual([[4, "most_words"]]);
    expect(search("psychology", 1)).toHaveLength(1);
  });

  it("takes any text as words, not query syntax", () => {
    expect(searchWords('an introduction to "Epidemiology" NEAR(')).toEqual(["epidemiology", "near"]);
    expect(searchWords("introduction")).toEqual(["introduction"]);
    expect(search('epidemiology AND "')).toEqual([[1, "all_words"], [2, "all_words"]]);
    expect(() => search("***")).toThrow(/what subject/);
  });
});

describe("downloading only from public addresses", () => {
  it("takes https web addresses, and no IP addresses, ports or credentials", () => {
    expect(publicUrl("http://press.example.org/a#x")?.href).toBe("https://press.example.org/a");
    for (const bad of ["ftp://press.example.org/a", "file:///etc/passwd", "https://127.0.0.1/a", "https://[::1]/a", "https://2130706433/a", "https://0x7f.1/a", "https://localhost/a",
      "https://press.example.org:8000/a", "http://corpus-mcp.localdomain:8000/admin", "https://me:pw@press.example.org/a", "nonsense"]) expect(publicUrl(bad), bad).toBeNull();
  });

  it("knows LAN and reserved addresses", () => {
    for (const a of ["10.0.0.1", "172.16.5.5", "192.168.1.1", "127.0.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "fd00::1"]) expect(isPublicAddress(a), a).toBe(false);
    for (const a of ["93.184.216.34", "172.32.0.1", "8.8.8.8"]) expect(isPublicAddress(a), a).toBe(true);
  });

  it("won't connect to a name with any LAN address", async () => {
    const look = (addresses: string[]) => new Promise((done) => publicLookup("press.example.org", { all: true }, (error, found) => done(error ? error.message : found),
      ((_: string, __: unknown, cb: (e: null, a: unknown) => void) => cb(null, addresses.map(address => ({ address, family: 4 })))) as never));
    expect(await look(["93.184.216.34"])).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect(await look(["93.184.216.34", "192.168.1.4"])).toMatch(/not a public address/);
    expect(await look([])).toMatch(/not a public address/);
  });

  it("checks every redirect", async () => {
    const opts = { maxBytes: 1e6, signal: AbortSignal.timeout(5000) };
    sites["https://press.example.org/a"] = [302, { location: "http://192.168.1.10/admin" }];
    await expect(fetchPublic("https://press.example.org/a", opts)).rejects.toThrow(/can't be downloaded from/);
    sites["https://press.example.org/loop"] = [302, { location: "/loop" }];
    await expect(fetchPublic("https://press.example.org/loop", opts)).rejects.toThrow(/too many times/);
    sites["https://press.example.org/b"] = [301, { location: "/c" }];
    sites["https://press.example.org/c"] = longPdf("C");
    expect(await fetchPublic("https://press.example.org/b", opts)).toMatchObject({ kind: "pdf", url: new URL("https://press.example.org/c") });
  });

  it("stops at the size limit, and notices a file cut short", async () => {
    const pdf = longPdf("Big");
    sites["https://press.example.org/big"] = pdf;
    sites["https://press.example.org/cut"] = [200, { "content-length": String(pdf.length + 10) }, pdf];
    const signal = AbortSignal.timeout(5000);
    expect((await fetchPublic("https://press.example.org/big", { maxBytes: 2000, signal })).kind).toBe("too_large");
    await expect(fetchPublic("https://press.example.org/cut", { maxBytes: 1e8, signal })).rejects.toThrow(/before the whole file/);
  });
});

describe("finding the PDF on a book's page", () => {
  const at = new URL("https://books.press.example.edu.au/book/1");
  const found = (html: string) => pagePdfs(html, at).map(u => u.href);

  it("prefers the PDF named for citation indexes, then a Pressbooks export, then links on the same site", () => {
    const cited = '<meta content="https://books.press.example.edu.au/get?a=1&amp;b=2" name="citation_pdf_url">', press = '<a href="/book/1/open/download?type=print_pdf">P</a><a class="x" href="/book/1/open/download?type=pdf">D</a>';
    expect(found(cited + press)).toEqual(["https://books.press.example.edu.au/get?a=1&b=2"]);
    expect(found(press + '<a href="/style-guide.pdf">')).toEqual(["https://books.press.example.edu.au/book/1/open/download?type=pdf"]);
    expect(found('<a href="https://files.example.edu.au/one.PDF">a</a><a href="https://files.example.edu.au/one.PDF#p2">b</a><a href="https://elsewhere.edu.au/review-guide.pdf">c</a>')).toEqual(["https://files.example.edu.au/one.PDF"]);
  });

  it("gives every PDF when there are several, and none for a LibreTexts page's own print", () => {
    expect(found('<a href="ch1.pdf">1</a><a href="ch2.pdf">2</a>')).toHaveLength(2);
    expect(found('<a href="/@api/deki/pages/24367/pdf/Title.pdf">')).toEqual([]);
  });

  it("downloads what an Open Monograph Press page shows in its reader", () => {
    expect(found('<a href="/catalog/view/72/173/321">PDF</a><a href="/catalog/download/72/173/321">Download</a>')).toEqual(["https://books.press.example.edu.au/catalog/download/72/173/321"]);
  });

  it("follows a download page that forwards to the file, on the same site", () => {
    expect(found('<META HTTP-EQUIV="REFRESH" CONTENT="9000"><meta http-equiv="refresh" content="3; url=https://books.press.example.edu.au/dl/?x=1&#038;y=2">')).toEqual(["https://books.press.example.edu.au/dl/?x=1&y=2"]);
    expect(found('<meta http-equiv="refresh" content="0; url=https://ads.example.com/">')).toEqual([]);
  });
});

describe("notes on a downloaded PDF", () => {
  it("says when it is short or doesn't print the title", () => {
    expect(pdfNotes(longPdf("Foundations of Epidemiology"), "Foundations of Epidemiology")).toEqual([]);
    expect(pdfNotes(makePdf({ pages: [["Foundations of Epidemiology"]] }), "Foundations of Epidemiology")).toEqual([expect.stringMatching(/only 1 page,/)]);
    const other = makePdf({ pages: Array.from({ length: 45 }, () => ["One two three four five six seven eight nine ten eleven twelve", "Thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty forty"]) });
    expect(pdfNotes(other, "Foundations of Epidemiology")).toEqual([expect.stringMatching(/wrong file/)]);
  });
});

describe("requests", () => {
  let root: string, config: Config, c: any, books: OpenBooks;
  const epi = longPdf("Foundations of Epidemiology");

  beforeEach(() => {
    root = tempDir();
    makeLibrary(root, "main", [{ id: 1, title: "Networks", authors: ["Ann Author"], files: { pdf: makePdf({ pages: [["Weak ties"]] }) } }]);
    config = {
      booksRoot: root, libraries: ["main"], excludeTags: [], dbPath: path.join(root, "corpus.db"), dataDbPath: path.join(root, "data.db"), backupDir: path.join(root, "backups"),
      shelvesFile: path.join(root, "shelves.json"), shelvesLibrary: "main", host: "127.0.0.1", port: 0, citekeyPreset: "author-year-word", vocabularyPath: path.resolve("tests/vocabulary.json"), openBooks: true,
    };
    const db = openDatabase(config.dbPath);
    scanLibraries(config, db);
    db.close();
    c = { db: openDatabase(config.dbPath, { readonly: true }), data: openDataStore(config.dataDbPath), booksRoot: root, citekeyPreset: "author-year-word", vocabulary: Vocabulary.load(config.vocabularyPath) };
    books = new OpenBooks(c, config, { pauseMs: 5 });
    sites["https://press.example.org/epi.pdf"] = epi;
  });
  afterEach(async () => { books.stop(); await books.settled(); c.db.close(); c.data.close(); fs.rmSync(root, { recursive: true, force: true }); });

  it("finds books, saying which the library has", async () => {
    const { results, catalogue } = await books.find({ query: "networks" });
    expect(catalogue.books).toBe(5);
    expect(results).toEqual([expect.objectContaining({ otl_id: 3, title: "Networks", library_book: "main:1", request: null, has_pdf: true })]);
    await expect(books.request({ otl_id: 3 })).rejects.toThrow(/already has this book: main:1/);
    await expect(books.request({ otl_id: 99 })).rejects.toThrow(/No book 99/);
  });

  it("stages a download under the catalogue's title and authors, for a person to add", async () => {
    const asked = await books.request({ otl_id: 1 }, "me@example.com");
    expect(asked).toMatchObject({ state: "staged", title: "Foundations of Epidemiology", requested_by: "me@example.com", library_book: null });
    expect(asked.next).toMatch(/Upload page/);
    const [staged] = listStagedUploads(c, config).items;
    expect(staged).toMatchObject({ filename: "Foundations of Epidemiology - Marit Bovbjerg.pdf", sha256: sha(epi), staged_by: "me@example.com", draft: { title: "Foundations of Epidemiology", authors: ["Marit Bovbjerg"], year: 2020, action: "add_book" },
      source: { kind: "otl", otl_id: 1, license: "Attribution", page_url: page("b1"), notes: [] } });
    expect(uploadBatchPlan(c, config, [{ id: staged.id, sha256: staged.sha256, action: "add_book" }]).items).toHaveLength(1);

    // Asking again only reports on it; once it leaves staging without reaching the library, so does that.
    const before = asked.updated_at;
    expect(await books.request({ otl_id: 1, retry: true })).toMatchObject({ state: "staged", updated_at: before });
    removeStagedUpload(config, staged.id);
    expect(books.list()[0].state).toBe("removed");
  });

  it("says a book is in the library once it has been added", async () => {
    await books.request({ otl_id: 1 });
    removeStagedUpload(config, listStagedUploads(c, config).items[0].id, { applied: true });
    const db = openDatabase(config.dbPath);
    db.prepare("UPDATE books SET sha256 = ? WHERE id = 'main:1'").run(sha(epi));
    db.close();
    expect(books.list()[0]).toMatchObject({ state: "added", library_book: "main:1" });
  });

  it("leaves a book whose publisher refuses to the owner, without asking again unless told to", async () => {
    sites["https://refuses.example.com/stats"] = [403, {}, "no"];
    const refused = await books.request({ otl_id: 2 });
    expect(refused).toMatchObject({ state: "manual", detail: "refuses.example.com refuses automated downloads (HTTP 403).", links: ["https://refuses.example.com/stats"] });
    await books.request({ otl_id: 2 });
    expect(asked).toEqual(["https://refuses.example.com/stats"]);
    await books.request({ otl_id: 2, retry: true });
    expect(asked).toHaveLength(2);

    const mine = longPdf("Statistics for Everyone");
    await expect(books.attach(2, Buffer.from("<html>"), "me@example.com")).rejects.toThrow(/isn't a PDF/);
    expect(await books.attach(2, mine, "me@example.com")).toMatchObject({ state: "staged" });
    expect(listStagedUploads(c, config).items[0]).toMatchObject({ sha256: sha(mine), draft: { title: "Statistics for Everyone", authors: ["Ann Author", "Ed Itor"] } });
  });

  it("follows a book's page to its PDF, but not past several, or a missing one", async () => {
    sites["https://press.example.org/cognitive"] = '<html><a href="/files/cog.pdf">PDF</a></html>';
    sites["https://press.example.org/files/cog.pdf"] = longPdf("Cognitive Psychology");
    expect(await books.request({ otl_id: 5 })).toMatchObject({ state: "staged" });
    removeStagedUpload(config, listStagedUploads(c, config).items[0].id);
    sites["https://press.example.org/cognitive"] = '<html><a href="/files/1.pdf">1</a><a href="/files/2.pdf">2</a></html>';
    expect(await books.request({ otl_id: 5, retry: true })).toMatchObject({ state: "manual", detail: expect.stringMatching(/2 PDFs/) });
    sites["https://press.example.org/cognitive"] = "<html>Read online</html>";
    expect(await books.request({ otl_id: 5, retry: true })).toMatchObject({ state: "manual", detail: expect.stringMatching(/No PDF was found/) });
    expect(await books.request({ otl_id: 4 })).toMatchObject({ state: "manual", detail: expect.stringMatching(/lists no PDF/), links: ["https://press.example.org/b4", page("b4")] });
  });

  it("reports a site that can't be reached as failed, which can be tried again", async () => {
    delete sites["https://press.example.org/epi.pdf"];
    expect(await books.request({ otl_id: 1 })).toMatchObject({ state: "failed", detail: "press.example.org couldn't be reached (ENOTFOUND)." });
    sites["https://press.example.org/epi.pdf"] = epi;
    expect(await books.request({ otl_id: 1, retry: true })).toMatchObject({ state: "staged", detail: null });
  });

  it("keeps a dismissed book dismissed for an agent, and lets a person ask again", async () => {
    sites["https://refuses.example.com/stats"] = [403, {}, "no"];
    await books.request({ otl_id: 2 });
    expect(books.dismiss(2)).toEqual({ dismissed: true });
    expect(await books.request({ otl_id: 2, retry: true })).toMatchObject({ state: "dismissed" });
    expect(await books.request({ otl_id: 2, retry: true }, "me", { person: true })).toMatchObject({ state: "manual" });
  });

  it("answers before a slow download ends, drops one dismissed meanwhile, and waits while an upload is applied", async () => {
    const open = publicNet.open;
    let release = () => {};
    const held = new Promise<void>(done => { release = done; });
    publicNet.open = async (url, signal) => { await held; return open(url, signal); };
    expect(await books.request({ otl_id: 1 }, null, { waitMs: 5 })).toMatchObject({ state: "downloading" });
    expect(await books.request({ otl_id: 5 }, null, { waitMs: 5 })).toMatchObject({ state: "queued" });
    books.dismiss(5);
    c.writesPaused = "Book upload is running.";
    await expect(books.request({ otl_id: 2 })).rejects.toThrow("Book upload is running.");
    release();
    await new Promise(done => setTimeout(done, 50));
    expect(listStagedUploads(c, config).items).toEqual([]);
    c.writesPaused = undefined;
    await books.settled();
    expect(listStagedUploads(c, config).items).toHaveLength(1);
    expect(books.list().map(r => [r.otl_id, r.state]).sort()).toEqual([[1, "staged"], [5, "dismissed"]]);
  });

  it("offers downloads a restart cut short again", () => {
    c.data.prepare("INSERT INTO open_book_requests (otl_id, title, authors, page_url, state, links, requested_at, updated_at) VALUES (1, 'T', '[]', 'u', 'downloading', '[]', 'a', 'a')").run();
    books.recover();
    expect(books.list()[0]).toMatchObject({ state: "failed", detail: "The server restarted during the download." });
  });

  it("serves the tools and the admin page's API, and neither when off", async () => {
    const admin = { access: { lanActor: "LAN", lanHosts: ["127.0.0.1"] }, neighbors: [], source: "x", sshKey: "x", refreshUnit: "x", refreshLog: path.join(root, "r.log"), syncStatus: path.join(root, "s.json") };
    const start = async (on: boolean) => {
      const server = await serveHttp({ ...config, openBooks: on, admin }, { jobCommands: { refresh: async () => {}, calibre: async () => {} }, requestAccess: { teamDomain: undefined } as never });
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const client = new Client({ name: "test", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
      const send = (p: string, body: unknown, type = "application/json") => fetch(base + p, { method: "POST", headers: { "content-type": type }, body: type === "application/json" ? JSON.stringify(body) : new Uint8Array(body as Buffer) });
      return { server, base, client, send };
    };
    const { server, base, client, send } = await start(true);
    try {
      const tools = (await client.listTools()).tools;
      expect(tools.find(t => t.name === "find_open_books")?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: true });
      expect(tools.find(t => t.name === "request_open_book")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
      const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })).content as { text: string }[])[0].text);
      expect((await call("find_open_books", { query: "epidemiology", limit: 1 })).results).toEqual([expect.objectContaining({ otl_id: 1 })]);
      expect(await call("request_open_book", { otl_id: 1 })).toMatchObject({ state: "staged", requested_by: "agent" });

      const listed = await (await fetch(`${base}/api/open-books?q=epidemiology`)).json() as any;
      expect(listed).toMatchObject({ enabled: true, requests: [{ otl_id: 1, state: "staged" }], found: { results: [{ otl_id: 1, request: "staged" }, { otl_id: 2, request: null }] } });
      expect((await send("/api/open-books/request", { otl_id: "1" })).status).toBe(400);
      expect((await send("/api/open-books/2/file", longPdf("Statistics"), "text/plain")).status).toBe(400);
      expect((await send("/api/open-books/2/file", longPdf("Statistics"), "application/octet-stream")).status).toBe(201);
      expect(await (await send("/api/open-books/dismiss", { otl_id: 2 })).json()).toEqual({ dismissed: true });
      expect(await (await fetch(`${base}/admin/open-books`)).text()).toContain("<h1>Open textbooks</h1>");
    } finally { await client.close(); server.close(); }

    const none = await start(false);
    try {
      expect((await none.client.listTools()).tools.map(t => t.name)).not.toContain("find_open_books");
      expect(await (await fetch(`${none.base}/api/open-books`)).json()).toEqual({ enabled: false, requests: [] });
      expect((await none.send("/api/open-books/request", { otl_id: 1 })).status).toBe(400);
    } finally { await none.client.close(); none.server.close(); }
  });

  it("can offer the search alone, as stdio does, whose downloads would end with it", async () => {
    const [near, far] = InMemoryTransport.createLinkedPair();
    const server = createServer(c, { openBooks: books, openBookRequests: false }), client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(far), client.connect(near)]);
    const names = (await client.listTools()).tools.map(t => t.name);
    expect(names).toContain("find_open_books");
    expect(names).not.toContain("request_open_book");
    await client.close();
  });

  it("has pages whose scripts parse", () => {
    for (const html of [OPEN_BOOKS_HTML, UPLOAD_HTML]) for (const [, script] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) expect(() => new Function(script)).not.toThrow();
  });
});
