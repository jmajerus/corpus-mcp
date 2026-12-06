import { FAVICON_LINK } from "../web/favicon.js";
import { CSS } from "../web/layout.js";
import type { PublicStore } from "./store.js";
import { pathSegment } from "../urls.js";

/**
 * A path on a linked site itself: "/works/7", never "//host/…" or a URL. No backslash or control
 * character either: the URL parser drops tabs and newlines, so "/\t/host" would resolve as "//host".
 * Checked when the key list is fetched, and again where a link is drawn, for snapshots made before.
 */
export const sitePath = (p: unknown): p is string =>
  typeof p === "string" && p.startsWith("/") && !/[\\\u0000-\u001f\u007f]/.test(p) &&
  new URL(p, "https://site.invalid/").origin === "https://site.invalid";

/**
 * The public site: the library's catalogue, read from the public snapshot (src/public/snapshot.ts) and
 * nothing else, so it can show only what was published. Pages are rendered on the server, the same way on
 * the LAN and in a Worker; `site.json` and the key list let another public site link to these pages.
 *
 *   /                      the front page: counts, search, shelves, top-level subjects, other sites
 *   /books[?q=&sort=]      books by author, title, date added, or year, or matching a search over titles, authors, and subjects
 *   /books/<id>            one book's catalogue entry, with its cover and links to it on other sites
 *   /covers/<id>.jpg       a book's cover thumbnail (CORPUS_PUBLIC_COVERS), served from R2 by the Worker
 *                          and from the thumbnail cache on the LAN, not by renderPublic
 *   /subjects[/<tag>]      the subject tree, and the books under a subject
 *   /shelves[/<id>]        Calibre-Web's public shelves
 *   /site.json             this site, for other sites (version 1)
 *   /api/public/citekeys   each book's citekeys and Zotero item keys, to the path of its page
 */

export interface PublicResponse { status: number; type: string; body: string; etag?: string }

interface Book {
  id: string; title: string; authors: string; year: number | null; publisher: string | null; language: string | null; isbn: string | null;
  format: string | null; citekeys: string; zotero_keys: string; added: string | null;
  /** The cover thumbnail's stamp (src/public/covers.ts); null without one, or in a replica from before covers. */
  cover?: string | null;
}
interface Subject { tag: string; name: string; label: string; parent: string | null; books: number }
interface Shelf { id: number; name: string; books: number }
interface Site { url: string; name: string; kind: string }

const PAGE = 50;

const SITE_CSS = `
.intro { max-width: 46rem; }
form.search { display: flex; gap: 8px; margin: 14px 0; max-width: 40rem; }
form.search input { flex: 1; }
.books { list-style: none; padding: 0; margin: 0; }
.books li { padding: 6px 0; border-bottom: 1px solid var(--grid); }
.books .by { color: var(--muted); font-size: 0.9rem; }
.tree, .tree ul { list-style: none; margin: 0; padding-left: 0; }
.tree ul { padding-left: 18px; }
.tree li { padding: 2px 0; }
.count { color: var(--muted); font-size: 0.85rem; font-variant-numeric: tabular-nums; }
dl.entry { display: grid; grid-template-columns: max-content 1fr; gap: 6px 16px; margin: 16px 0; }
dl.entry dt { color: var(--muted); }
dl.entry dd { margin: 0; overflow-wrap: anywhere; }
.book-entry { display: flex; flex-wrap: wrap; gap: 0 24px; align-items: flex-start; }
.book-entry .cover { flex: none; width: 120px; height: auto; margin-top: 16px; border: 1px solid var(--border); border-radius: 3px; }
.book-entry dl.entry { flex: 1 1 18rem; }
.pager { display: flex; gap: 12px; margin: 14px 0; }
.sorts { display: flex; flex-wrap: wrap; gap: 4px 12px; margin: 0 0 10px; color: var(--muted); font-size: 0.9rem; }
.sorts a[aria-current] { color: var(--text); font-weight: 600; text-decoration: none; }
.preview-banner { background: var(--warn-bg); color: var(--text); border-bottom: 1px solid var(--border); padding: 8px 16px; text-align: center; font-size: 0.9rem; }
`;

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const num = (n: number) => n.toLocaleString("en");
const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
/**
 * A path segment, encoded but for colons and @, which a path allows as they are: /books/main:186 rather
 * than /books/main%3A186. Either form finds the page, since the path is decoded before it's looked up.
 */
const segment = pathSegment;
const bookHref = (id: string) => `/books/${segment(id)}`;
const subjectHref = (tag: string) => `/subjects/${segment(tag)}`;

/** A book's cover's name in R2 and in the cache's /covers/ path. */
export const coverKey = (bookId: string) => `${bookId}.jpg`;

/** The book a /covers/<id>.jpg path names, or null for any other path. */
export function coverBook(pathname: string): string | null {
  const m = pathname.match(/^\/covers\/([^/]+)\.jpg$/);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

/** A cover's URL, with its stamp so a new cover is a new URL. */
const coverHref = (id: string, stamp: string) => `/covers/${segment(id)}.jpg?v=${encodeURIComponent(stamp)}`;
const authorsOf = (b: Pick<Book, "authors">) => (JSON.parse(b.authors) as string[]).join(", ");

type Section = "home" | "books" | "subjects" | "shelves";

const PREVIEW_BANNER = '<div class="preview-banner">Preview: the LAN copy of the public catalogue, not yet published. The published site may be a few seconds behind it.</div>';

async function page(store: PublicStore, title: string | null, section: Section, body: string): Promise<string> {
  const site = await siteTitle(store);
  const nav: [Section, string, string][] = [["home", "Home", "/"], ["books", "Books", "/books"], ["subjects", "Subjects", "/subjects"], ["shelves", "Shelves", "/shelves"]];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title ? `${esc(title)} · ` : ""}${esc(site)}</title>${FAVICON_LINK}<style>${CSS}${SITE_CSS}</style></head><body>
<header class="topbar"><div class="topbar-inner"><a class="brand" href="/" style="color:inherit;text-decoration:none">${esc(site)}</a><nav class="nav">
${nav.map(([k, label, href]) => `<a href="${href}"${k === section ? ' aria-current="page"' : ""}>${label}</a>`).join("")}
</nav></div></header>${(store as PublicStore & { preview?: boolean }).preview ? PREVIEW_BANNER : ""}<main>${body}</main></body></html>`;
}

async function meta(store: PublicStore, key: string): Promise<string | null> {
  return (await store.first<{ value: string }>("SELECT value FROM meta WHERE key = ?", key))?.value ?? null;
}

async function siteTitle(store: PublicStore): Promise<string> {
  return (await meta(store, "title")) || "Library";
}

const searchForm = (q = "") => `<form class="search" method="get" action="/books"><input type="search" name="q" value="${esc(q)}" placeholder="Title, author, or subject" aria-label="Search the catalogue"><button>Search</button></form>`;

function bookList(books: Book[]): string {
  if (!books.length) return '<p class="empty">No books.</p>';
  return `<ul class="books">${books.map((b) => `<li><a href="${bookHref(b.id)}">${esc(b.title)}</a>${b.year ? ` <span class="count">(${b.year})</span>` : ""}<div class="by">${esc(authorsOf(b))}</div></li>`).join("")}</ul>`;
}

function pager(path: string, params: URLSearchParams, total: number, offset: number): string {
  if (total <= PAGE) return "";
  const at = (o: number) => {
    const p = new URLSearchParams(params);
    if (o) p.set("offset", String(o));
    else p.delete("offset");
    const qs = p.toString();
    return `${path}${qs ? `?${qs}` : ""}`;
  };
  return `<div class="pager">${offset > 0 ? `<a href="${at(Math.max(offset - PAGE, 0))}">← Previous</a>` : ""}<span class="count">${num(offset + 1)}–${num(Math.min(offset + PAGE, total))} of ${num(total)}</span>${offset + PAGE < total ? `<a href="${at(offset + PAGE)}">Next →</a>` : ""}</div>`;
}

/** Words for FTS5, each quoted so nothing typed is read as syntax, the last one as a prefix. */
function ftsQuery(q: string): string | null {
  const words = q.split(/\s+/).map((w) => w.replace(/"/g, "")).filter(Boolean);
  if (!words.length) return null;
  return words.map((w, i) => `"${w}"${i === words.length - 1 ? "*" : ""}`).join(" ");
}

const offsetOf = (params: URLSearchParams) => Math.max(Number.parseInt(params.get("offset") ?? "0", 10) || 0, 0);

async function home(store: PublicStore): Promise<string> {
  const count = async (t: string) => (await store.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`))!.n;
  const [books, shelves, top, sites] = await Promise.all([
    count("books"),
    store.all<Shelf>("SELECT * FROM shelves WHERE books > 0 ORDER BY name"),
    store.all<Subject>("SELECT * FROM subjects WHERE parent IS NULL ORDER BY name"),
    store.all<Site>("SELECT url, name, kind FROM sites ORDER BY name"),
  ]);
  const title = await siteTitle(store);
  return page(store, null, "home", `<h1>${esc(title)}</h1>
<p class="sub">${plural(books, "book")} in the catalogue. Book text isn't published here, only the catalogue.</p>
${searchForm()}
${shelves.length ? `<h2>Shelves</h2><div class="grid">${shelves.map((s) => `<a class="card" style="text-decoration:none" href="/shelves/${s.id}"><h3>${esc(s.name)}</h3><div>${plural(s.books, "book")}</div></a>`).join("")}</div>` : ""}
${top.length ? `<h2>Subjects</h2><ul class="tree">${top.map((s) => `<li><a href="${subjectHref(s.tag)}">${esc(s.name)}</a> <span class="count">${num(s.books)}</span></li>`).join("")}</ul>` : ""}
${sites.length ? `<h2>Elsewhere</h2><ul class="tree">${sites.map((s) => `<li><a href="${esc(s.url)}/">${esc(s.name)}</a></li>`).join("")}</ul>` : ""}`);
}

/** The orders /books offers: [key, link text, how the subtitle says it, ORDER BY on books b]. "match" is for searches only. */
const BOOK_SORTS: [string, string, string, string][] = [
  ["match", "Best match", "best match first", "f.rank"],
  ["author", "Author", "by author", "b.sort"],
  ["title", "Title", "by title", "b.title COLLATE NOCASE, b.sort"],
  ["added", "Added", "most recently added first", "b.added IS NULL, b.added DESC, b.sort"],
  ["newest", "Newest", "newest first", "b.year IS NULL, b.year DESC, b.sort"],
  ["oldest", "Oldest", "oldest first", "b.year IS NULL, b.year, b.sort"],
];

/** Links to each order, keeping the search; the default order (best match when searching, else author) has no sort parameter. */
function sortLinks(q: string, current: string): string {
  const sorts = BOOK_SORTS.filter(([key]) => q || key !== "match");
  const fallback = sorts[0][0];
  return `<nav class="sorts" aria-label="Sort">Sort: ${sorts.map(([key, label]) => {
    const p = new URLSearchParams();
    if (q) p.set("q", q);
    if (key !== fallback) p.set("sort", key);
    const href = `/books${p.size ? `?${p}` : ""}`;
    return `<a href="${esc(href)}"${key === current ? ' aria-current="true"' : ""}>${label}</a>`;
  }).join("")}</nav>`;
}

async function books(store: PublicStore, params: URLSearchParams): Promise<string> {
  const q = params.get("q")?.trim() ?? "";
  const offset = offsetOf(params);
  const match = ftsQuery(q);
  if (q && !match) return page(store, "Books", "books", `<h1>Books</h1>${searchForm(q)}<p class="empty">No books.</p>`);
  const offered = BOOK_SORTS.filter(([key]) => match || key !== "match");
  const [key, , said, order] = offered.find(([k]) => k === params.get("sort")) ?? offered[0];
  const [total, list] = match
    ? await Promise.all([
      store.first<{ n: number }>("SELECT COUNT(*) AS n FROM books_fts WHERE books_fts MATCH ?", match),
      store.all<Book>(`SELECT b.* FROM books_fts f JOIN books b ON b.id = f.book_id WHERE books_fts MATCH ? ORDER BY ${order} LIMIT ${PAGE} OFFSET ?`, match, offset),
    ])
    : await Promise.all([
      store.first<{ n: number }>("SELECT COUNT(*) AS n FROM books"),
      store.all<Book>(`SELECT b.* FROM books b ORDER BY ${order} LIMIT ${PAGE} OFFSET ?`, offset),
    ]);
  return page(store, q ? `“${q}”` : "Books", "books", `<h1>Books</h1>
<p class="sub">${q ? `${plural(total!.n, "book")} matching “${esc(q)}”, ${said}` : `${plural(total!.n, "book")}, ${said}`}</p>
${searchForm(q)}${total!.n > 1 ? sortLinks(q, key) : ""}${bookList(list)}${pager("/books", params, total!.n, offset)}`);
}

async function book(store: PublicStore, id: string): Promise<string | null> {
  const b = await store.first<Book>("SELECT * FROM books WHERE id = ?", id);
  if (!b) return null;
  const [subjects, shelves, links] = await Promise.all([
    store.all<Subject>("SELECT s.* FROM book_subjects bs JOIN subjects s ON s.tag = bs.tag WHERE bs.book_id = ? ORDER BY s.label", id),
    store.all<Shelf>("SELECT s.* FROM book_shelves bs JOIN shelves s ON s.id = bs.shelf_id WHERE bs.book_id = ? ORDER BY s.name", id),
    store.all<Site & { path: string }>("SELECT s.url, s.name, s.kind, l.path FROM links l JOIN sites s ON s.url = l.site_url WHERE l.book_id = ? ORDER BY s.name", id),
  ]);
  const citekeys = JSON.parse(b.citekeys) as string[];
  const rows: [string, string][] = [
    ["Authors", esc(authorsOf(b))],
    ...(b.year ? [["Year", String(b.year)] as [string, string]] : []),
    ...(b.publisher ? [["Publisher", esc(b.publisher)] as [string, string]] : []),
    ...(b.isbn ? [["ISBN", esc(b.isbn)] as [string, string]] : []),
    ...(b.language ? [["Language", esc(b.language)] as [string, string]] : []),
    ...(b.format ? [["Format", esc(b.format.toUpperCase())] as [string, string]] : []),
    ...(subjects.length ? [["Subjects", subjects.map((s) => `<a class="chip" href="${subjectHref(s.tag)}">${esc(s.label)}</a>`).join("")] as [string, string]] : []),
    ...(shelves.length ? [["Shelves", shelves.map((s) => `<a class="chip muted" href="/shelves/${s.id}">${esc(s.name)}</a>`).join("")] as [string, string]] : []),
    ...(citekeys.length ? [["Citekey", citekeys.map((k) => `<code>${esc(k)}</code>`).join(", ")] as [string, string]] : []),
  ];
  const elsewhere = links.filter((l) => sitePath(l.path)).map((l) => `<li><a href="${esc(l.url)}${esc(l.path)}">${l.kind === "quotes" ? "Quotes from this book" : "This book"} on ${esc(l.name)}</a></li>`).join("");
  const cover = b.cover ? `<img class="cover" src="${esc(coverHref(b.id, b.cover))}" alt="" width="120">` : "";
  return page(store, b.title, "books", `<p><a href="/books">← Books</a></p><h1>${esc(b.title)}</h1>
<div class="book-entry">${cover}<dl class="entry">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl></div>
${elsewhere ? `<h2>Elsewhere</h2><ul class="tree">${elsewhere}</ul>` : ""}`);
}

async function subjects(store: PublicStore): Promise<string> {
  const all = await store.all<Subject>("SELECT * FROM subjects ORDER BY name");
  const children = new Map<string | null, Subject[]>();
  for (const s of all) children.set(s.parent, [...(children.get(s.parent) ?? []), s]);
  const tree = (parent: string | null): string => {
    const list = children.get(parent);
    return list ? `<ul${parent === null ? ' class="tree"' : ""}>${list.map((s) => `<li><a href="${subjectHref(s.tag)}">${esc(s.name)}</a> <span class="count">${num(s.books)}</span>${tree(s.tag)}</li>`).join("")}</ul>` : "";
  };
  return page(store, "Subjects", "subjects", `<h1>Subjects</h1><p class="sub">Each count includes the books under narrower subjects.</p>${all.length ? tree(null) : '<p class="empty">No subjects yet.</p>'}`);
}

async function subject(store: PublicStore, tag: string, params: URLSearchParams): Promise<string | null> {
  const s = await store.first<Subject>("SELECT * FROM subjects WHERE tag = ?", tag);
  if (!s) return null;
  const offset = offsetOf(params);
  const under = "SELECT DISTINCT book_id FROM book_subjects WHERE tag = ? OR tag LIKE ? ESCAPE '\\'";
  const prefix = `${tag.replace(/[\\%_]/g, (c) => `\\${c}`)}.%`;
  const [narrower, list, parent] = await Promise.all([
    store.all<Subject>("SELECT * FROM subjects WHERE parent = ? ORDER BY name", tag),
    store.all<Book>(`SELECT * FROM books WHERE id IN (${under}) ORDER BY sort LIMIT ${PAGE} OFFSET ?`, tag, prefix, offset),
    s.parent ? store.first<Subject>("SELECT * FROM subjects WHERE tag = ?", s.parent) : Promise.resolve(null),
  ]);
  return page(store, s.name, "subjects", `<p><a href="${parent ? subjectHref(parent.tag) : "/subjects"}">← ${esc(parent?.name ?? "Subjects")}</a></p>
<h1>${esc(s.name)}</h1><p class="sub">${esc(s.label)} · ${plural(s.books, "book")}</p>
${narrower.length ? `<h2>Narrower subjects</h2><ul class="tree">${narrower.map((n) => `<li><a href="${subjectHref(n.tag)}">${esc(n.name)}</a> <span class="count">${num(n.books)}</span></li>`).join("")}</ul>` : ""}
<h2>Books</h2>${bookList(list)}${pager(subjectHref(tag), params, s.books, offset)}`);
}

async function shelves(store: PublicStore): Promise<string> {
  const list = await store.all<Shelf>("SELECT * FROM shelves WHERE books > 0 ORDER BY name");
  return page(store, "Shelves", "shelves", `<h1>Shelves</h1>${list.length
    ? `<ul class="tree">${list.map((s) => `<li><a href="/shelves/${s.id}">${esc(s.name)}</a> <span class="count">${num(s.books)}</span></li>`).join("")}</ul>`
    : '<p class="empty">No shelves.</p>'}`);
}

async function shelf(store: PublicStore, id: number, params: URLSearchParams): Promise<string | null> {
  const s = await store.first<Shelf>("SELECT * FROM shelves WHERE id = ?", id);
  if (!s) return null;
  const offset = offsetOf(params);
  const list = await store.all<Book>(`SELECT b.* FROM book_shelves bs JOIN books b ON b.id = bs.book_id WHERE bs.shelf_id = ? ORDER BY bs.ord, b.sort LIMIT ${PAGE} OFFSET ?`, id, offset);
  return page(store, s.name, "shelves", `<p><a href="/shelves">← Shelves</a></p><h1>${esc(s.name)}</h1><p class="sub">${plural(s.books, "book")}</p>${bookList(list)}${pager(`/shelves/${id}`, params, s.books, offset)}`);
}

async function siteJson(store: PublicStore): Promise<unknown> {
  return { version: 1, name: await siteTitle(store), kind: "library", url: (await meta(store, "url")) ?? "", level: "catalogue", citekeys: "/api/public/citekeys" };
}

async function keyList(store: PublicStore): Promise<unknown> {
  // Without a prototype, so a citekey such as "constructor" is an ordinary key.
  const citekeys: Record<string, string> = Object.create(null);
  const zotero: Record<string, string> = Object.create(null);
  for (const b of await store.all<Pick<Book, "id" | "citekeys" | "zotero_keys">>("SELECT id, citekeys, zotero_keys FROM books ORDER BY id")) {
    for (const k of JSON.parse(b.citekeys) as string[]) citekeys[k] ??= bookHref(b.id);
    for (const k of JSON.parse(b.zotero_keys) as string[]) zotero[k] ??= bookHref(b.id);
  }
  return { citekeys, zotero_keys: zotero };
}

/** True for the paths the public site serves, on the LAN server's shared port and on its own. */
export function isPublicPath(pathname: string): boolean {
  return pathname === "/" || pathname === "/site.json" || pathname === "/api/public/citekeys"
    || /^\/(books|subjects|shelves)(\/[^/]+)?$/.test(pathname);
}

/**
 * An ETag from the response itself (FNV-1a, which needs no crypto API in a Worker), so it changes when the
 * pages' markup or styles change, not only when the catalogue does.
 */
function etagOf(body: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < body.length; i++) h = Math.imul(h ^ body.charCodeAt(i), 0x01000193);
  return `"${(h >>> 0).toString(16)}-${body.length.toString(16)}"`;
}

/** A public page or JSON document from the snapshot; null for a path that isn't public. */
export async function renderPublic(store: PublicStore, pathname: string, params = new URLSearchParams(), o: { preview?: boolean } = {}): Promise<PublicResponse | null> {
  if (!isPublicPath(pathname)) return null;
  // A preview's pages say they aren't the published site; the flag travels with the store, per request.
  if (o.preview) store = { ...store, preview: true } as PublicStore;
  const html = (body: string | null): PublicResponse =>
    body === null ? { status: 404, type: "text/html; charset=utf-8", body: "<!doctype html><title>Not found</title><p>Not found.</p>" } : { status: 200, type: "text/html; charset=utf-8", body, etag: etagOf(body) };
  const json = (value: unknown): PublicResponse => {
    const body = JSON.stringify(value);
    return { status: 200, type: "application/json", body, etag: etagOf(body) };
  };
  const segment = pathname.split("/")[2];
  const id = segment === undefined ? undefined : decodeURIComponent(segment);
  if (pathname === "/") return html(await home(store));
  if (pathname === "/site.json") return json(await siteJson(store));
  if (pathname === "/api/public/citekeys") return json(await keyList(store));
  if (pathname.startsWith("/books")) return html(id === undefined ? await books(store, params) : await book(store, id));
  if (pathname.startsWith("/subjects")) return html(id === undefined ? await subjects(store) : await subject(store, id, params));
  if (id === undefined) return html(await shelves(store));
  return html(/^\d+$/.test(id) ? await shelf(store, Number(id), params) : null);
}
