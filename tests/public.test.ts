import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { privateAddress } from "../src/access.js";
import type { Config } from "../src/config.js";
import { openDataStore } from "../src/data.js";
import { openDatabase } from "../src/db.js";
import { scanLibraries } from "../src/indexer.js";
import * as mupdf from "mupdf";
import { COVER_WIDTH, coverFile, coversDir } from "../src/public/covers.js";
import { coverStore, d1Http } from "../src/public/d1-http.js";
import { openReplicaState, pending, tick } from "../src/public/drain.js";
import { replicaScript, snapshotRows } from "../src/public/replica.js";
import { SNAPSHOT_SCHEMA, buildSnapshot, fetchSites, type LinkedSite, publishSnapshot, type SnapshotOptions } from "../src/public/snapshot.js";
import { renderPublic, sitePath } from "../src/public/site.js";
import { sqliteStore } from "../src/public/store.js";
import { serveHttp } from "../src/server.js";
import type { Corpus } from "../src/tools.js";
import { Vocabulary } from "../src/vocabulary.js";
import { FAVICON_BASE64 } from "../src/web/favicon.js";
import { type D1Database } from "../worker/d1.js";
import { handle } from "../worker/index.js";
import { type CoverBucket, type ProxyEnv, handleProxy } from "../worker/proxy.js";
import { makeLibrary, makePdf, tempDir } from "./fixtures.js";

let root: string;
let config: Config;
let c: Corpus;
const vocabularyPath = path.join(import.meta.dirname, "vocabulary.json");

const quotesSite: LinkedSite = {
  url: "https://quotes.example.org", name: "Quotes", kind: "quotes", fetched_at: "2026-10-28T00:00:00Z",
  keys: { citekeys: { author2001networks: "/works/7" }, zotero_keys: { "users/1/ITEM2": "/works/9" } },
};

/** A 600×900 JPEG, as Calibre's cover.jpg. */
function coverJpeg(): Buffer {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 600, 900], false);
  pixmap.clear(180);
  return Buffer.from(pixmap.asJPEG(90));
}

const folderOf = (id: string) => path.join(root, c.db.prepare("SELECT folder FROM books WHERE id = ?").pluck().get(id) as string);

/** The settings publishSnapshot reads, with covers on, writing the snapshot to `file`. */
const coverConfig = (file: string): Config =>
  ({ ...config, public: { level: "catalogue", file, title: "Test Library", url: "", links: [], intervalMinutes: 10, covers: true } });

/** Each book's cover stamp in the snapshot at `file`. */
function stampsIn(file: string): Map<string, string> {
  const snap = new Database(file, { readonly: true });
  try {
    return new Map((snap.prepare("SELECT id, cover FROM books WHERE cover IS NOT NULL").all() as { id: string; cover: string }[]).map((b) => [b.id, b.cover]));
  } finally {
    snap.close();
  }
}

const options = (sites: LinkedSite[] = []): SnapshotOptions =>
  ({ title: "Test Library", url: "https://library.example.org", excludeTags: ["private"], zoteroLibrary: "users/1", sites });

beforeAll(() => {
  root = tempDir();
  makeLibrary(root, "main", [
    { id: 1, title: "Networks", authors: ["Ann Author"], pubdate: "2001-01-01", added: "2026-11-01 10:00:00+00:00", tags: ["social-sciences.sociology.social-change"],
      files: { pdf: makePdf({ pages: [["Weak ties carry novel information"]] }) } },
    { id: 2, title: "Crowds", authors: ["Bob Writer"], pubdate: "1999-01-01", added: "2026-11-10 09:00:00.123456", tags: ["social-sciences.psychology", "not-a-term"],
      files: { pdf: makePdf({ pages: [["Crowds and their moods"]] }) } },
    { id: 3, title: "Diary", authors: ["Cy Self"], tags: ["private"], files: { pdf: makePdf({ pages: [["Not for anyone"]] }) } },
  ]);
  config = {
    booksRoot: root, libraries: ["main"], excludeTags: ["private"], dbPath: path.join(root, "corpus.db"),
    dataDbPath: path.join(root, "data.db"), backupDir: path.join(root, "backups"),
    shelvesFile: path.join(root, "shelves.json"), shelvesLibrary: "main", host: "127.0.0.1", port: 0,
    citekeyPreset: "author-year-word", vocabularyPath,
  };
  fs.writeFileSync(config.shelvesFile, JSON.stringify({
    exported_at: "2026-10-25T00:00:00Z",
    shelves: [{ id: 4, name: "Favourites", books: [{ book_id: 2, order: 0 }, { book_id: 1, order: 1 }, { book_id: 3, order: 2 }] }],
  }));
  const db = openDatabase(config.dbPath);
  scanLibraries(config, db);
  const data = openDataStore(config.dataDbPath);
  data.prepare("INSERT INTO citekeys (calibre_uuid, citekey, book_id, title, pinned_at) VALUES ('uuid-1', 'author2001networks', 'main:1', 'Networks', '2026-10-28')").run();
  data.prepare("INSERT INTO zotero_items (key, version, item_type, title, calibre_uuid, citekey, synced_at) VALUES ('ITEM2', 1, 'book', 'Crowds', 'uuid-2', 'writer1999crowds', '2026-10-28')").run();
  c = { db, data, booksRoot: root, vocabulary: Vocabulary.load(vocabularyPath) };
});

afterAll(() => {
  c.db.close();
  c.data.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the snapshot", () => {
  it("holds the catalogue and nothing else", () => {
    const file = path.join(root, "public.db");
    const s = buildSnapshot(c, options(), file);
    expect(s).toMatchObject({ changed: true, books: 2, shelves: 1 });
    const snap = new Database(file, { readonly: true });
    const tables = snap.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'books_fts_%'").pluck().all();
    expect(tables.sort()).toEqual(["book_shelves", "book_subjects", "books", "books_fts", "links", "meta", "shelves", "sites", "subjects"]);
    const dump = JSON.stringify(snap.prepare("SELECT * FROM books").all());
    expect(dump).not.toContain("Weak ties");
    expect(dump).not.toContain("Diary");
    // The private book is left off its shelf too.
    expect(snap.prepare("SELECT books FROM shelves WHERE id = 4").pluck().get()).toBe(2);
    // A subject's count includes books under narrower subjects; tags outside the vocabulary aren't subjects.
    expect(snap.prepare("SELECT tag, books FROM subjects ORDER BY tag").all()).toEqual([
      { tag: "social-sciences", books: 2 }, { tag: "social-sciences.psychology", books: 1 },
      { tag: "social-sciences.sociology", books: 1 }, { tag: "social-sciences.sociology.social-change", books: 1 },
    ]);
    // Real keys only: the pin, and the Zotero item the mirror matched with its citekey.
    expect(snap.prepare("SELECT id, citekeys, zotero_keys FROM books ORDER BY id").all()).toEqual([
      { id: "main:1", citekeys: '["author2001networks"]', zotero_keys: "[]" },
      { id: "main:2", citekeys: '["writer1999crowds"]', zotero_keys: '["users/1/ITEM2"]' },
    ]);
    snap.close();
  });

  it("leaves an unchanged snapshot alone", () => {
    const file = path.join(root, "same.db");
    buildSnapshot(c, options(), file);
    const before = fs.statSync(file).mtimeMs;
    expect(buildSnapshot(c, options(), file).changed).toBe(false);
    expect(fs.statSync(file).mtimeMs).toBe(before);
  });
});

describe("the pages", () => {
  let store: ReturnType<typeof sqliteStore>;
  beforeAll(() => {
    const file = path.join(root, "linked.db");
    buildSnapshot(c, options([quotesSite]), file);
    store = sqliteStore(new Database(file, { readonly: true }));
  });
  const get = async (p: string, q = "") => (await renderPublic(store, p, new URLSearchParams(q)))!;

  it("serves a front page, books, subjects, and shelves", async () => {
    expect((await get("/")).body).toContain("Test Library");
    expect((await get("/books")).body).toMatch(/Networks[\s\S]*Crowds|Crowds[\s\S]*Networks/);
    expect((await get("/books", "q=crow")).body).toContain("Crowds");
    expect((await get("/books", "q=crow")).body).not.toContain(">Networks<");
    expect((await get("/books", 'q=" OR')).status).toBe(200);
    const subject = (await get("/subjects/social-sciences.sociology")).body;
    expect(subject).toContain("Networks");
    expect(subject).not.toContain("Crowds");
    expect((await get("/shelves/4")).body).toMatch(/Crowds[\s\S]*Networks/);
    expect((await get("/books/nope")).status).toBe(404);
    expect(await renderPublic(store, "/admin")).toBeNull();
  });

  it("sorts the book list by author, title, or year, keeping a search", async () => {
    const order = async (q: string) => [...(await get("/books", q)).body.matchAll(/<li><a href="\/books\/[^"]+">([^<]+)</g)].map((m) => m[1]);
    expect(await order("")).toEqual(["Networks", "Crowds"]);
    expect(await order("sort=title")).toEqual(["Crowds", "Networks"]);
    expect(await order("sort=newest")).toEqual(["Networks", "Crowds"]);
    expect(await order("sort=oldest")).toEqual(["Crowds", "Networks"]);
    expect(await order("sort=added")).toEqual(["Crowds", "Networks"]);
    expect((await get("/books", "sort=added")).body).toContain("2 books, most recently added first");
    expect(await order("sort=bogus")).toEqual(["Networks", "Crowds"]);
    expect((await get("/books", "sort=oldest")).body).toContain("2 books, oldest first");
    const browse = (await get("/books")).body;
    expect(browse).not.toContain("Best match");
    expect(browse).toContain('<a href="/books?sort=title">Title</a>');
    expect(browse).toContain('<a href="/books" aria-current="true">Author</a>');
    // A search ranks by match unless asked otherwise, and its sort links keep the search.
    const searched = (await get("/books", "q=social")).body;
    expect(searched).toContain('<a href="/books?q=social&amp;sort=title">Title</a>');
    expect(searched).toContain('aria-current="true">Best match</a>');
  });

  it("shows a book's entry with its links to other sites", async () => {
    const page = (await get(`/books/${encodeURIComponent("main:1")}`)).body;
    expect(page).toContain("author2001networks");
    expect(page).toContain('href="https://quotes.example.org/works/7"');
    expect(page).toContain("Quotes from this book on Quotes");
    // main:2 matches by its Zotero item key.
    expect((await get("/books/main:2")).body).toContain("https://quotes.example.org/works/9");
    // Links keep the colon as it is; the encoded form still finds the page.
    expect((await get("/books")).body).toContain('href="/books/main:1"');
    expect((await get("/books/main%3A1")).status).toBe(200);
  });

  it("marks a preview's pages as not yet published", async () => {
    expect((await renderPublic(store, "/books", new URLSearchParams(), { preview: true }))!.body).toContain("not yet published");
    expect((await get("/books")).body).not.toContain("not yet published");
  });

  it("describes itself for other sites", async () => {
    expect(JSON.parse((await get("/site.json")).body)).toEqual({
      version: 1, name: "Test Library", kind: "library", url: "https://library.example.org", level: "catalogue", citekeys: "/api/public/citekeys",
    });
    expect(JSON.parse((await get("/api/public/citekeys")).body)).toEqual({
      citekeys: { author2001networks: "/books/main:1", writer1999crowds: "/books/main:2" },
      zotero_keys: { "users/1/ITEM2": "/books/main:2" },
    });
  });
});

describe("cover thumbnails", () => {
  beforeAll(() => fs.writeFileSync(path.join(folderOf("main:1"), "cover.jpg"), coverJpeg()));

  it("are made from cover.jpg, or a PDF's first page, for public books only, and kept until their source changes", async () => {
    const file = path.join(root, "covered.db");
    const lines: string[] = [];
    await publishSnapshot(c, coverConfig(file), (l) => lines.push(l));
    const stamps = stampsIn(file);
    // main:1 has a cover.jpg; main:2 is a PDF without one; main:3 is private.
    expect([...stamps.keys()].sort()).toEqual(["main:1", "main:2"]);
    expect(lines).toContain("covers: 2 made");
    for (const stamp of stamps.values()) {
      expect(new mupdf.Image(fs.readFileSync(coverFile(coversDir(file), stamp))).getWidth()).toBe(COVER_WIDTH);
    }

    // Unchanged covers are neither made again nor change the snapshot.
    lines.length = 0;
    expect((await publishSnapshot(c, coverConfig(file), (l) => lines.push(l))).changed).toBe(false);
    expect(lines).toEqual([]);

    // A cover MuPDF can't read gives no cover, and isn't tried again until it changes.
    const bad = path.join(folderOf("main:2"), "cover.jpg");
    fs.writeFileSync(bad, "not a jpeg");
    try {
      await publishSnapshot(c, coverConfig(file), (l) => lines.push(l));
      expect(stampsIn(file).has("main:2")).toBe(false);
      expect(lines).toContain("covers: 0 made, 1 couldn't be read");
      lines.length = 0;
      await publishSnapshot(c, coverConfig(file), (l) => lines.push(l));
      expect(lines).toEqual([]);
    } finally {
      fs.rmSync(bad);
    }
    await publishSnapshot(c, coverConfig(file));
    expect(stampsIn(file)).toEqual(stamps);
    // Thumbnails nothing needs are removed.
    expect(fs.readdirSync(coversDir(file)).sort()).toEqual([...stamps.values()].map((s) => `${s}.jpg`).sort());
  });

  it("are left off without CORPUS_PUBLIC_COVERS", async () => {
    const file = path.join(root, "uncovered.db");
    await publishSnapshot(c, { ...config, public: { ...coverConfig(file).public!, covers: false } });
    expect(stampsIn(file).size).toBe(0);
  });

  it("show on a book's page, with the stamp in the URL", async () => {
    const file = path.join(root, "covered-page.db");
    await publishSnapshot(c, coverConfig(file));
    const stamp = stampsIn(file).get("main:1")!;
    const store = sqliteStore(new Database(file, { readonly: true }));
    expect((await renderPublic(store, "/books/main%3A1"))!.body).toContain(`<img class="cover" src="/covers/main:1.jpg?v=${stamp}"`);
    const plain = sqliteStore(new Database(path.join(root, "uncovered.db"), { readonly: true }));
    expect((await renderPublic(plain, "/books/main%3A1"))!.body).not.toContain('class="cover"');
  });
});

describe("linked sites", () => {
  const fake = (routes: Record<string, unknown>): typeof fetch => (async (url: URL | string) => {
    const body = routes[String(url)];
    return body === undefined ? new Response("no", { status: 404 }) : Response.json(body);
  }) as typeof fetch;

  it("takes only paths on the linked site itself", () => {
    for (const ok of ["/works/7", "/books/main:1?x=1#q", "/a//b"]) expect(sitePath(ok)).toBe(true);
    // A tab or newline is dropped by the URL parser, so each of these resolves to another host.
    for (const bad of ["//evil.example/x", "/\\evil.example", "/\t/evil.example/x", "/\n\\evil.example/x", "https://evil.example/", "works/7", "", 7, null])
      expect(sitePath(bad)).toBe(false);
  });

  it("fetches site.json and the key list, and keeps the last ones when a site is down", async () => {
    const file = path.join(root, "fetched.db");
    const up = fake({
      "https://quotes.example.org/site.json": { version: 1, name: "Quotes", kind: "quotes", citekeys: "/api/public/citekeys" },
      "https://quotes.example.org/api/public/citekeys": { citekeys: { author2001networks: "/works/7", bad: "http://elsewhere", slashes: "//elsewhere/x", tab: "/\t/elsewhere/x", newline: "/\n\\elsewhere/x", back: "/\\elsewhere" }, zotero_keys: {} },
    });
    const first = await fetchSites(["https://quotes.example.org/"], file, up);
    expect(first.errors).toEqual([]);
    expect(first.sites[0].keys).toEqual({ citekeys: { author2001networks: "/works/7" }, zotero_keys: {} });
    buildSnapshot(c, options(first.sites), file);
    const down = await fetchSites(["https://quotes.example.org"], file, fake({}));
    expect(down.errors[0]).toContain("HTTP 404");
    expect(down.sites[0].keys.citekeys).toEqual({ author2001networks: "/works/7" });
  });

  it("stays on the linked site's origin", async () => {
    const file = path.join(root, "nowhere.db");
    const site = (citekeys: string) => ({ "https://quotes.example.org/site.json": { version: 1, name: "Q", kind: "quotes", citekeys } });
    for (const citekeys of ["http://10.0.0.1/keys", "//10.0.0.1/keys", "api/keys"]) {
      const r = await fetchSites(["https://quotes.example.org"], file, fake(site(citekeys)));
      expect(r.errors[0], citekeys).toContain("isn't version 1");
    }
    const redirect = (to: string): typeof fetch => (async (url: URL | string) => String(url).endsWith("/site.json")
      ? new Response(null, { status: 302, headers: { location: to } })
      : Response.json({ citekeys: {}, zotero_keys: {} })) as typeof fetch;
    expect((await fetchSites(["https://quotes.example.org"], file, redirect("http://10.0.0.1/site.json"))).errors[0]).toContain("leads off the site");
    const same = redirect("/v1/site.json");
    const followed = await fetchSites(["https://quotes.example.org"], file, (async (url: URL | string) => String(url).endsWith("/v1/site.json")
      ? Response.json({ version: 1, name: "Q", kind: "quotes", citekeys: "/api/public/citekeys" })
      : same(url)) as typeof fetch);
    expect(followed.errors).toEqual([]);
  });
});

describe("keys that are also object properties", () => {
  it("lists them and never matches a missing one", async () => {
    c.data.prepare("UPDATE citekeys SET citekey = 'constructor' WHERE calibre_uuid = 'uuid-1'").run();
    try {
      const file = path.join(root, "proto.db");
      buildSnapshot(c, options([quotesSite]), file);
      const store = sqliteStore(new Database(file, { readonly: true }));
      expect((await renderPublic(store, "/books/main:1"))!.body).not.toContain("quotes.example.org");
      expect(JSON.parse((await renderPublic(store, "/api/public/citekeys"))!.body).citekeys.constructor).toBe("/books/main:1");
    } finally {
      c.data.prepare("UPDATE citekeys SET citekey = 'author2001networks' WHERE calibre_uuid = 'uuid-1'").run();
    }
  });
});

describe("the server", () => {
  let server: Awaited<ReturnType<typeof serveHttp>>;
  let base: string;
  let publicBase: string;
  const file = () => path.join(root, "served.db");

  beforeAll(async () => {
    c.db.close();
    c.db = openDatabase(config.dbPath);
    server = await serveHttp({
      ...config, admin: { access: { lanActor: "me@lan", lanHosts: ["corpus.lan"] }, neighbors: [], source: "x", sshKey: "x", refreshUnit: "x", refreshLog: "x", syncStatus: "x" },
      public: { level: "catalogue", file: file(), port: 0, title: "Served", url: "", links: [], intervalMinutes: 10 },
    }, { publishTimer: false, zoteroTimer: false });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    publicBase = `http://127.0.0.1:${(server.publicServer!.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it("says how to build the snapshot, then serves it on its own port", async () => {
    expect((await fetch(`${publicBase}/`)).status).toBe(503);
    buildSnapshot(c, { ...options(), title: "Served" }, file());
    const res = await fetch(`${publicBase}/books/main%3A1`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("public");
    expect(await res.text()).toContain("Networks");
    const again = await fetch(`${publicBase}/books/main%3A1`, { headers: { "if-none-match": res.headers.get("etag")! } });
    expect(again.status).toBe(304);
    // Without D1, the public port is the public site, so it isn't marked as a preview.
    expect(await (await fetch(`${publicBase}/`)).text()).not.toContain("not yet published");
  });

  it("has an About page with what the status bar shows", async () => {
    expect(await (await fetch(`${base}/admin/about`)).text()).toContain("<title>About · Corpus Admin</title>");
    expect(await (await fetch(`${base}/api/about`)).json()).toMatchObject({
      version: expect.any(String), books: expect.any(Number), editing: { lan: true, lan_actor: "me@lan" }, public: { level: "catalogue" },
    });
  });

  it("keeps the main port for working on the corpus", async () => {
    const root = await fetch(`${base}/`, { redirect: "manual" });
    expect([root.status, root.headers.get("location")]).toEqual([302, "/admin"]);
    for (const p of ["/books", "/site.json", "/subjects"]) expect((await fetch(`${base}${p}`)).status, p).toBe(404);
  });

  it("lets edits made directly on the LAN through, and never one through Cloudflare without a token", async () => {
    const whoami = (headers: Record<string, string> = {}) => fetch(`${base}/api/whoami`, { headers }).then((r) => r.json());
    expect(await whoami()).toEqual({ can_write: true, identity: { subject: "lan", email: "me@lan", via: "lan" } });
    expect((await fetch(`${base}/api/whoami`, {headers:{"cf-ray":"8a1b2c3d4e5f-LAX"}})).status).toBe(401);
    expect((await fetch(`${base}/api/whoami`, {headers:{"cf-connecting-ip":"203.0.113.9"}})).status).toBe(401);
    const job = await fetch(`${base}/api/admin/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "backup" }) });
    expect(job.status).toBe(202);
  });

  it("goes by whether a CDN's headers are there at all, and lets only the server's own names through", async () => {
    const port = (server.address() as AddressInfo).port;
    const whoami = (headers: Record<string, string>) => new Promise<{ status:number; can_write?: boolean; reason?: string }>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/api/whoami", headers }, (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk)).on("end", () => resolve({status:res.statusCode!,...JSON.parse(body)}));
      }).on("error", reject);
    });
    expect(await whoami({ "cf-ray": "" })).toMatchObject({ status:401 });
    expect(await whoami({ "cdn-loop": "fastly" })).toMatchObject({ status:401 });
    // DNS rebinding: an attacker's name, re-pointed at the server, is never a LAN name.
    expect(await whoami({ host: `rebind.attacker.example:${port}` })).toMatchObject({ status:401 });
    expect(await whoami({ host: `localhost:${port}` })).toMatchObject({ can_write: true });
    expect(await whoami({ host: `[::1]:${port}` })).toMatchObject({ can_write: true });
    expect(await whoami({ host: `corpus.lan:${port}` })).toMatchObject({ can_write: true });
  });

  it("answers a malformed request target with 400 and keeps running", async () => {
    const raw = (port: number) => new Promise<number>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "//" }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      }).on("error", reject);
    });
    expect(await raw((server.address() as AddressInfo).port)).toBe(400);
    expect(await raw((server.publicServer!.address() as AddressInfo).port)).toBe(400);
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  it("serves the icon on both listeners, and the pages link it", async () => {
    const png = fs.readFileSync(path.join(import.meta.dirname, "..", "assets", "favicon.png"));
    expect(FAVICON_BASE64).toBe(png.toString("base64"));
    for (const at of [base, publicBase]) {
      const res = await fetch(`${at}/favicon.png`);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await res.arrayBuffer()).equals(png)).toBe(true);
    }
    expect(await (await fetch(`${publicBase}/books`)).text()).toContain('rel="icon"');
    expect(await (await fetch(`${base}/admin`)).text()).toContain('rel="icon"');
  });

  it("serves covers from the thumbnail cache on the public port", async () => {
    await publishSnapshot(c, { ...coverConfig(file()), public: { ...coverConfig(file()).public!, title: "Served" } });
    const res = await fetch(`${publicBase}/covers/main%3A1.jpg`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect((await fetch(`${publicBase}/covers/main%3A1.jpg`, { headers: { "if-none-match": res.headers.get("etag")! } })).status).toBe(304);
    expect((await fetch(`${publicBase}/covers/main%3A3.jpg`)).status).toBe(404);
    expect((await fetch(`${base}/covers/main%3A1.jpg`)).status).not.toBe(200);
  });

  it("serves only public paths on the public port", async () => {
    expect((await fetch(`${publicBase}/books`)).status).toBe(200);
    expect((await fetch(`${publicBase}/site.json`)).status).toBe(200);
    for (const p of ["/admin", "/api/books", "/mcp", "/api/books/main%3A1/pages", "/health"]) {
      expect((await fetch(`${publicBase}${p}`)).status, p).toBe(404);
    }
  });
});

describe("the LAN", () => {
  it("is private, loopback, or link-local addresses", () => {
    for (const a of ["192.168.1.20", "10.0.0.5", "172.16.0.1", "172.31.255.1", "127.0.0.1", "::1", "::ffff:192.168.1.20", "fd12:3456::1", "fe80::1", "169.254.1.1"]) {
      expect(privateAddress(a), a).toBe(true);
    }
    for (const a of ["203.0.113.9", "172.32.0.1", "8.8.8.8", "2001:db8::1", "::ffff:8.8.8.8", undefined]) expect(privateAddress(a), String(a)).toBe(false);
  });
});

describe("the replica in D1", () => {
  const MIGRATIONS = path.join(import.meta.dirname, "..", "worker", "migrations");
  /** Every D1 migration in order, as wrangler applies them. */
  const migrate = (db: Database.Database) => {
    for (const f of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) db.exec(fs.readFileSync(path.join(MIGRATIONS, f), "utf8"));
  };
  const TOKEN = "test-token";

  /** better-sqlite3 as the D1 binding the proxy uses, with batch() as one transaction, as D1's is. */
  function proxyBinding(db: Database.Database): ProxyEnv["DB"] {
    const run = (sql: string, params: unknown[]) => {
      const s = db.prepare(sql);
      return { success: true, results: s.reader ? s.all(...params) : (s.run(...params), []) };
    };
    const prepared = (sql: string, params: unknown[] = []) => ({ sql, params, bind: (...v: unknown[]) => prepared(sql, v), all: async () => run(sql, params) });
    return {
      prepare: (sql) => prepared(sql),
      batch: async (statements) => db.transaction(() => statements.map((p) => {
        const { sql, params } = p as unknown as { sql: string; params: unknown[] };
        return run(sql, params);
      }))(),
    };
  }

  /** better-sqlite3 as the D1 binding the public Worker reads. */
  function workerBinding(db: Database.Database): D1Database {
    const prepared = (sql: string, params: unknown[] = []): ReturnType<D1Database["prepare"]> => ({
      bind: (...v: unknown[]) => prepared(sql, v),
      all: async <T>() => ({ results: db.prepare(sql).all(...params) as T[] }),
      first: async <T>() => (db.prepare(sql).get(...params) as T | undefined) ?? null,
    });
    return { prepare: (sql) => prepared(sql) };
  }

  /** An R2 bucket in memory, logging what's done to it. */
  function memoryBucket(log: string[] = []) {
    const objects = new Map<string, Uint8Array>();
    const bucket: CoverBucket & { get(key: string): Promise<{ body: ReadableStream; httpEtag: string } | null> } = {
      put: async (key, value) => { log.push(`put ${key}`); objects.set(key, new Uint8Array(value)); },
      delete: async (key) => { log.push(`delete ${key}`); objects.delete(key); },
      get: async (key) => {
        const bytes = objects.get(key);
        return bytes ? { body: new Response(bytes).body!, httpEtag: `"${bytes.length}"` } : null;
      },
    };
    return { objects, bucket };
  }

  function setup(name: string, covers?: Map<string, string>) {
    const file = path.join(root, `${name}.db`);
    buildSnapshot(c, { ...options([quotesSite]), covers }, file);
    const replica = new Database(":memory:");
    migrate(replica);
    const log: string[] = [];
    const { objects, bucket } = memoryBucket(log);
    const env: ProxyEnv = { DB: proxyBinding(replica), COVERS: bucket, D1_PROXY_TOKEN: TOKEN };
    let fail = false;
    let lose = false;
    const calls: { sql: string; params?: unknown[] }[][] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      if (fail) {
        fail = false;
        throw new Error("connection reset");
      }
      if (String(url).endsWith("/query")) {
        const body = JSON.parse(String(init.body));
        calls.push(body.batch ?? [body]);
        log.push("d1");
      }
      const response = await handleProxy(new Request(url, init), env);
      if (lose) {
        // D1 committed the batch, but its response never arrived.
        lose = false;
        throw new Error("response lost");
      }
      return response;
    }) as typeof fetch;
    const d1 = d1Http({ endpoint: "https://proxy.example/query", token: TOKEN }, fetchImpl);
    const r2 = coverStore({ endpoint: "https://proxy.example/query", token: TOKEN }, fetchImpl);
    const state = openReplicaState(path.join(root, `${name}-replica.db`));
    const same = () => {
      const rows = (db: Database.Database) => [...snapshotRows(db)].map((r) => JSON.stringify(r));
      const snap = new Database(file, { readonly: true });
      try {
        return JSON.stringify(rows(replica)) === JSON.stringify(rows(snap));
      } finally {
        snap.close();
      }
    };
    return { file, replica, state, calls, same, log, objects, bucket, failNext: () => (fail = true), loseNext: () => (lose = true), run: () => tick(file, state, d1, r2) };
  }

  it("is created with the snapshot's schema", () => {
    // Tables with their columns in order (type, NOT NULL, default, key), and indexes with their table, uniqueness, and
    // columns in order with direction, as the migrations leave them and as the snapshot creates them.
    const shape = (db: Database.Database) => (db.prepare("SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'books_fts_%' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { type: string; name: string; tbl_name: string }[])
      .map(({ type, name, tbl_name }) => {
        if (type === "table") {
          const columns = db.prepare(`PRAGMA table_info(${name})`).all() as { name: string; type: string; notnull: number; dflt_value: unknown; pk: number }[];
          return [type, name, columns.map((c) => [c.name, c.type, c.notnull, c.dflt_value, c.pk])];
        }
        const unique = (db.prepare(`PRAGMA index_list(${tbl_name})`).all() as { name: string; unique: number }[]).find((i) => i.name === name)?.unique;
        const columns = (db.prepare(`PRAGMA index_xinfo(${name})`).all() as { name: string | null; desc: number; coll: string; key: number }[])
          .filter((c) => c.key).map((c) => [c.name, c.desc, c.coll]);
        return [type, name, tbl_name, unique, columns];
      });
    const migrated = new Database(":memory:");
    migrate(migrated);
    const fresh = new Database(":memory:");
    fresh.exec(SNAPSHOT_SCHEMA);
    expect(shape(migrated)).toEqual(shape(fresh));
  });

  it("ships the snapshot, then only what changed, and keeps a failed batch queued", async () => {
    const r = setup("drain");
    const first = await r.run();
    expect(first.shipped).toBeGreaterThan(10);
    expect(r.same()).toBe(true);
    expect(await r.run()).toEqual({ queued: 0, shipped: 0 });

    // A new pin changes one book's row, the key list behind its link, and meta.
    c.data.prepare("INSERT INTO citekeys (calibre_uuid, citekey, book_id, title, pinned_at) VALUES ('uuid-2', 'writer1999crowds2', 'main:2', 'Crowds', '2026-10-28')").run();
    try {
      buildSnapshot(c, options([quotesSite]), r.file);
      r.failNext();
      await expect(r.run()).rejects.toThrow(/connection reset/);
      expect(pending(r.state).rows).toBeGreaterThan(0);
      const second = await r.run();
      expect(second.shipped).toBeLessThan(first.shipped);
      expect(r.same()).toBe(true);
    } finally {
      c.data.prepare("DELETE FROM citekeys WHERE calibre_uuid = 'uuid-2'").run();
    }

    // A site dropped from the settings is removed from the replica, links and all.
    buildSnapshot(c, options(), r.file);
    await r.run();
    expect(r.same()).toBe(true);
    expect(r.replica.prepare("SELECT COUNT(*) FROM links").pluck().get()).toBe(0);
    expect(pending(r.state)).toMatchObject({ rows: 0, removals: 0 });
  });

  it("writes meta's hash last, so the Worker never serves half a publication", async () => {
    const r = setup("order");
    await r.run();
    const last = r.calls.at(-1)!.at(-1)!;
    expect(last.sql).toMatch(/INTO meta/);
    expect(last.params?.[0]).toBe("hash");
  });

  it("resends what a lost response may have applied", async () => {
    const r = setup("lost");
    await r.run();
    const pin = (key: string | null) => {
      c.data.prepare("DELETE FROM citekeys WHERE calibre_uuid = 'uuid-2'").run();
      if (key) c.data.prepare("INSERT INTO citekeys (calibre_uuid, citekey, book_id, title, pinned_at) VALUES ('uuid-2', ?, 'main:2', 'Crowds', '2026-10-28')").run(key);
    };
    try {
      // A change that reached D1 unacknowledged, then reverted: the reverted value is sent again.
      pin("lostkey2026");
      buildSnapshot(c, options([quotesSite]), r.file);
      r.loseNext();
      await expect(r.run()).rejects.toThrow(/response lost/);
      pin(null);
      buildSnapshot(c, options([quotesSite]), r.file);
      await r.run();
      expect(r.same()).toBe(true);
      // Rows that reached D1 unacknowledged and then left the snapshot are deleted.
      buildSnapshot(c, options(), r.file);
      buildSnapshot(c, options([{ ...quotesSite, url: "https://other.example.org" }]), r.file);
      r.loseNext();
      await expect(r.run()).rejects.toThrow(/response lost/);
      buildSnapshot(c, options(), r.file);
      await r.run();
      expect(r.same()).toBe(true);
    } finally {
      pin(null);
    }
  });

  it("puts covers in R2 before the rows that name them, and removes them after", async () => {
    const coverDb = path.join(root, "covers-source.db");
    await publishSnapshot(c, coverConfig(coverDb));
    const stamps = stampsIn(coverDb);
    const r = setup("covers", stamps);
    await r.run();
    expect([...r.objects.keys()].sort()).toEqual(["main:1.jpg", "main:2.jpg"]);
    expect(r.objects.get("main:1.jpg")).toEqual(new Uint8Array(fs.readFileSync(coverFile(coversDir(r.file), stamps.get("main:1")!))));
    expect(r.log.findLastIndex((l) => l.startsWith("put"))).toBeLessThan(r.log.indexOf("d1"));
    expect(r.same()).toBe(true);
    expect(pending(r.state)).toMatchObject({ rows: 0, removals: 0 });

    // The Worker serves them.
    const env = { DB: workerBinding(r.replica), COVERS: r.bucket };
    const get = (p: string, init?: RequestInit) => handle(new Request(`https://library.example.org${p}`, init), env);
    const res = await get("/covers/main%3A1.jpg");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(r.objects.get("main:1.jpg"));
    expect((await get("/covers/main%3A1.jpg", { headers: { "if-none-match": res.headers.get("etag")! } })).status).toBe(304);
    expect((await get("/covers/main%3A9.jpg")).status).toBe(404);
    expect(await (await get("/books/main%3A1")).text()).toContain(`/covers/main:1.jpg?v=${stamps.get("main:1")}`);

    // Turned off, the rows lose their covers first, then R2 does.
    r.log.length = 0;
    buildSnapshot(c, options([quotesSite]), r.file);
    await r.run();
    expect(r.objects.size).toBe(0);
    expect(r.log.indexOf("d1")).toBeLessThan(r.log.findIndex((l) => l.startsWith("delete")));
    expect(r.same()).toBe(true);
    expect(pending(r.state)).toMatchObject({ rows: 0, removals: 0 });
  });

  it("takes covers through the proxy only with its token, and only as .jpg keys", async () => {
    const { objects, bucket } = memoryBucket();
    const env: ProxyEnv = { DB: proxyBinding(new Database(":memory:")), COVERS: bucket, D1_PROXY_TOKEN: TOKEN };
    const put = (key: string, token = TOKEN) =>
      handleProxy(new Request(`https://proxy.example/covers/${key}`, { method: "PUT", headers: { authorization: `Bearer ${token}` }, body: "jpeg" }), env);
    expect((await put("main%3A1.jpg", "wrong")).status).toBe(401);
    expect((await put("main%3A1.png")).status).toBe(404);
    expect((await put("..%2Fx.jpg")).status).toBe(404);
    expect((await put("main%3A1.jpg")).status).toBe(200);
    expect([...objects.keys()]).toEqual(["main:1.jpg"]);
    // A body without Content-Length is counted as it arrives and refused once past the limit.
    let sent = 0;
    const chunked = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 256 * 1024;
        controller.enqueue(new Uint8Array(256 * 1024));
        if (sent >= 64 * 1024 * 1024) controller.close();
      },
    });
    const big = await handleProxy(new Request("https://proxy.example/covers/big.jpg", {
      method: "PUT", headers: { authorization: `Bearer ${TOKEN}` }, body: chunked, duplex: "half",
    } as RequestInit), env);
    expect(big.status).toBe(413);
    expect(sent).toBeLessThan(4 * 1024 * 1024);
    expect(objects.has("big.jpg")).toBe(false);
    expect((await handleProxy(new Request("https://proxy.example/covers/main%3A1.jpg", { method: "GET", headers: { authorization: `Bearer ${TOKEN}` } }), env)).status).toBe(405);
  });

  it("takes covers to R2's REST API when the drain uses Cloudflare's API, naming the bucket", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push(`${init.method} ${url}`);
      return new Response(init.method === "DELETE" ? "gone" : "{}", { status: init.method === "DELETE" ? 404 : 200 });
    }) as typeof fetch;
    const store = coverStore({ accountId: "acct", databaseId: "db", token: "t", bucket: "corpus-mcp-covers" }, fetchImpl);
    await store.put("main:1.jpg", new Uint8Array([1]));
    // Deleting a cover that's already gone is done.
    await store.delete("main:1.jpg");
    expect(seen).toEqual([
      "PUT https://api.cloudflare.com/client/v4/accounts/acct/r2/buckets/corpus-mcp-covers/objects/main%3A1.jpg",
      "DELETE https://api.cloudflare.com/client/v4/accounts/acct/r2/buckets/corpus-mcp-covers/objects/main%3A1.jpg",
    ]);
    await expect(coverStore({ accountId: "acct", databaseId: "db", token: "t" }, fetchImpl).put("main:1.jpg", new Uint8Array([1]))).rejects.toThrow(/CORPUS_R2_BUCKET/);
  });

  it("lets one tick at a time ship", async () => {
    const r = setup("lease");
    const [a, b] = await Promise.all([r.run(), r.run()]);
    expect([a.busy, b.busy].filter(Boolean)).toHaveLength(1);
    expect(r.same()).toBe(true);
    expect((await r.run()).busy).toBeUndefined();
  });

  it("writes a SQL file that loads the snapshot into an empty replica", () => {
    const file = path.join(root, "script.db");
    buildSnapshot(c, options([quotesSite]), file);
    const snap = new Database(file, { readonly: true });
    const local = new Database(":memory:");
    migrate(local);
    local.exec(replicaScript(snap));
    const rows = (db: Database.Database) => [...snapshotRows(db)].map((x) => JSON.stringify(x));
    expect(rows(local)).toEqual(rows(snap));
    expect(rows(snap).some((x) => x.includes("\\u0000"))).toBe(true);
    snap.close();
  });

  it("is what the Worker serves, and nothing else", async () => {
    const r = setup("worker");
    const env = { DB: workerBinding(r.replica) };
    const get = (p: string, init?: RequestInit) => handle(new Request(`https://library.example.org${p}`, init), env);
    expect((await get("/")).status).toBe(503);
    await r.run();
    const page = await get("/books/main%3A1");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Quotes from this book on Quotes");
    expect((await get("/books/main%3A1", { headers: { "if-none-match": page.headers.get("etag")! } })).status).toBe(304);
    expect(JSON.parse(await (await get("/site.json")).text()).kind).toBe("library");
    expect((await get("/favicon.png")).headers.get("content-type")).toBe("image/png");
    expect((await get("/books", { method: "POST" })).status).toBe(405);
    for (const p of ["/admin", "/mcp", "/api/books", "/query"]) expect((await get(p)).status, p).toBe(404);
  });

  it("answers a conditional request after reading only the snapshot's meta", async () => {
    const r = setup("conditional");
    await r.run();
    const base = workerBinding(r.replica);
    const read: string[] = [];
    const env = { DB: { prepare: (sql: string) => { read.push(sql); return base.prepare(sql); } } as D1Database };
    const get = (init?: RequestInit) => handle(new Request("https://library.example.org/", init), env);
    const hash = r.replica.prepare("SELECT value FROM meta WHERE key = 'hash'").pluck().get() as string;
    expect((await get()).headers.get("etag")).toBe(`W/"${hash.slice(0, 20)}"`);
    read.length = 0;
    expect((await get({ headers: { "if-none-match": `W/"${hash.slice(0, 20)}"` } })).status).toBe(304);
    expect(read).toEqual(["SELECT value FROM meta WHERE key = 'hash'"]);
  });

  it("renders past a stale ETag when a new snapshot is published", async () => {
    const r = setup("stale");
    await r.run();
    const env = { DB: workerBinding(r.replica) };
    const get = (init?: RequestInit) => handle(new Request("https://library.example.org/", init), env);
    const stale = (await get()).headers.get("etag")!;
    c.data.prepare("UPDATE citekeys SET citekey = 'author2001revised' WHERE calibre_uuid = 'uuid-1'").run();
    try {
      buildSnapshot(c, options([quotesSite]), r.file);
      await r.run();
    } finally {
      c.data.prepare("UPDATE citekeys SET citekey = 'author2001networks' WHERE calibre_uuid = 'uuid-1'").run();
    }
    const fresh = await get({ headers: { "if-none-match": stale } });
    expect(fresh.status).toBe(200);
    expect(fresh.headers.get("etag")).not.toBe(stale);
    expect(await fresh.text()).toContain("Test Library");
    expect((await get({ headers: { "if-none-match": fresh.headers.get("etag")! } })).status).toBe(304);
  });
});
