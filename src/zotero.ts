import { recordChanges } from "./data.js";
import { isbn13, validIsbn } from "./isbn.js";
import { pinnedByUuid } from "./data.js";
import { timed } from "./stalls.js";
import { type BookRow, type Corpus, type PinArgs, ToolError, effectiveCitekey, getBook, pinCitekey, printedIsbns } from "./tools.js";

/**
 * A read-only view of a Zotero library through the Zotero Web API, or holdings-mcp's copy of it on the LAN
 * (CORPUS_ZOTERO_API), which answers the same requests. It finds which Calibre books are already filed there
 * and pins the citekeys they were given. zotero.org is slow to answer at times, so nothing waits on it: a background sync mirrors the fields matching needs into data.db (only what
 * changed since the last sync, by Zotero's library version), and every page and tool reads the mirror.
 */

export interface ZoteroConfig {
  /** "users/<user id>" or "groups/<group id>". */
  library: string;
  /** Needed for zotero.org; not sent elsewhere (holdings-mcp ignores it). */
  apiKey?: string;
  apiBase: string;
  intervalMinutes: number;
  /** Per request; the API can take tens of seconds. */
  timeoutMs?: number;
}

interface ApiItem {
  key: string;
  version: number;
  data: {
    itemType: string; title?: string; date?: string; ISBN?: string; extra?: string; citationKey?: string; deleted?: number | boolean;
    relations?: Record<string, string | string[]>;
    creators?: { creatorType: string; lastName?: string; firstName?: string; name?: string }[];
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** GETs from the Zotero Web API with a long timeout, retries for network errors and 5xx, and its Backoff and Retry-After headers honoured. */
export class ZoteroClient {
  private notBefore = 0;

  constructor(private readonly config: ZoteroConfig, private readonly log: (text: string) => void = () => {}) {}

  async get(path: string, params: Record<string, string | number> = {}): Promise<{ body: unknown; headers: Headers }> {
    const url = new URL(`${this.config.apiBase.replace(/\/$/, "")}/${this.config.library}/${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    for (let attempt = 1; ; attempt++) {
      const wait = this.notBefore - Date.now();
      if (wait > 0) await sleep(wait);
      let res: Response;
      try {
        res = await fetch(url, {
          headers: { "Zotero-API-Version": "3", ...(this.config.apiKey ? { "Zotero-API-Key": this.config.apiKey } : {}) },
          signal: AbortSignal.timeout(this.config.timeoutMs ?? 90_000),
        });
      } catch (error) {
        if (attempt >= 4) throw new Error(`Zotero did not answer ${url.pathname}: ${(error as Error).message}`);
        this.log(`Zotero did not answer (${(error as Error).message}); retrying.\n`);
        await sleep(2000 * 2 ** attempt);
        continue;
      }
      // Backoff: the server is busy, so pause later requests too. Retry-After: this one must wait.
      const backoff = Number(res.headers.get("backoff"));
      if (backoff > 0) this.notBefore = Date.now() + backoff * 1000;
      if (res.status === 429 || res.status >= 500) {
        await res.body?.cancel();
        if (attempt >= 4) throw new Error(`Zotero answered ${res.status} for ${url.pathname}`);
        const retryAfter = res.headers.has("retry-after") ? Number(res.headers.get("retry-after")) || 0 : 2 * 2 ** attempt;
        this.log(`Zotero answered ${res.status}; retrying in ${retryAfter} s.\n`);
        await sleep(retryAfter * 1000);
        continue;
      }
      if (res.status === 403) throw new Error("Zotero refused the API key (403). Check CORPUS_ZOTERO_API_KEY and its library access.");
      if (!res.ok) throw new Error(`Zotero answered ${res.status} for ${url.pathname}: ${(await res.text()).slice(0, 200)}`);
      return { body: await res.json(), headers: res.headers };
    }
  }
}

/** A title compared loosely: case, accents, punctuation, and a subtitle after ":" ignored. */
export function normalizedTitle(title: string | null | undefined): string {
  return String(title ?? "").split(/[:.?!]\s/)[0].toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ").replace(/^(the|a|an) /, "").trim();
}

function familyName(value: string | null | undefined): string {
  return String(value ?? "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z]/g, "");
}

/** Degrees, licences, and generational suffixes that follow a name ("Maureen Duffy Ph.D.", "Smith, Jr."). */
const CREDENTIAL = /^(?:ph\.?\s?d|m\.?\s?d|psy\.?\s?d|ed\.?\s?d|d\.?\s?phil|d\.?\s?min|j\.?\s?d|ll\.?\s?[bdm]|m\.?\s?b\.?\s?a|m\.?\s?[as]|m\.?\s?sc|b\.?\s?[as]|r\.?\s?n|lcsw|lmft|lpc|cpa|esq|jr|sr|ii|iii|iv)\.?$/i;

/** A name without trailing credentials: "Maureen Duffy, Ph.D." → "Maureen Duffy". */
function withoutCredentials(name: string): string {
  const words = name.replace(/,/g, " ").split(/\s+/).filter(Boolean);
  while (words.length > 1 && CREDENTIAL.test(words.at(-1)!)) words.pop();
  return words.join(" ");
}

/**
 * The first author's family name, as Zotero's first creator is compared: from Calibre's sort form ("Duffy,
 * Maureen"), or, when that is only a credential ("Ph.D., Maureen Duffy") or missing, the last word of the
 * name without its credentials.
 */
function firstFamily(book: Pick<BookRow, "authors" | "author_sorts">): string {
  const sort = ((JSON.parse(book.author_sorts) as string[])[0] ?? "").split(",")[0].trim();
  if (sort && !CREDENTIAL.test(sort)) return familyName(withoutCredentials(sort).split(" ").at(-1));
  const name = (JSON.parse(book.authors) as string[])[0] ?? "";
  return familyName(withoutCredentials(name).split(" ").at(-1));
}

/** The citekey Better BibTeX assigned: Zotero's field, else the "Citation Key:" line it writes to Extra. */
export function assignedCitekey(data: { citationKey?: string; extra?: string }): string | null {
  return (data.citationKey || data.extra?.match(/^Citation Key:\s*(\S+)/im)?.[1] || "").trim() || null;
}

function isbnsOf(field: string | undefined): string[] {
  const out = new Set<string>();
  for (const raw of String(field ?? "").split(/[\s,;]+/)) {
    const valid = validIsbn(raw);
    if (valid) out.add(isbn13(valid));
  }
  return [...out];
}

function meta(c: Corpus, key: string): string | null {
  return (c.data.prepare("SELECT value FROM meta WHERE key = ?").pluck().get(key) as string | undefined) ?? null;
}

function setMeta(c: Corpus, key: string, value: string | null): void {
  if (value === null) c.data.prepare("DELETE FROM meta WHERE key = ?").run(key);
  else c.data.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
}

function storeItems(c: Corpus, items: ApiItem[]): void {
  const now = new Date().toISOString();
  const upsert = c.data.prepare(`
    INSERT OR REPLACE INTO zotero_items (key, version, item_type, title, title_norm, first_creator, year, citekey, calibre_uuid, trashed, replaces, synced_at)
    VALUES (@key, @version, @item_type, @title, @title_norm, @first_creator, @year, @citekey, @calibre_uuid, @trashed, @replaces, @synced_at)`);
  const clearIsbns = c.data.prepare("DELETE FROM zotero_isbns WHERE key = ?");
  const addIsbn = c.data.prepare("INSERT OR IGNORE INTO zotero_isbns (isbn, key) VALUES (?, ?)");
  c.data.transaction(() => {
    for (const item of items) {
      const d = item.data;
      // Notes and attachments are never books.
      if (d.itemType === "note" || d.itemType === "attachment" || d.itemType === "annotation") continue;
      const creators = (d.creators ?? []).filter((x) => x.creatorType === "author" || x.creatorType === "editor");
      const first = creators.find((x) => x.creatorType === "author") ?? creators[0] ?? d.creators?.[0];
      upsert.run({
        key: item.key, version: item.version, item_type: d.itemType, title: d.title ?? null, title_norm: normalizedTitle(d.title),
        first_creator: familyName(first?.lastName ?? first?.name) || null,
        year: Number(String(d.date ?? "").match(/\b(\d{4})\b/)?.[1]) || null,
        citekey: assignedCitekey(d), calibre_uuid: d.extra?.match(/^Calibre UUID:\s*(\S+)/im)?.[1] ?? null,
        trashed: d.deleted ? 1 : 0, synced_at: now,
        // Merging duplicates in Zotero keeps one item and records the others it replaces.
        replaces: JSON.stringify([d.relations?.["dc:replaces"] ?? []].flat().map((uri) => String(uri).split("/").pop()!).filter(Boolean)),
      });
      clearIsbns.run(item.key);
      for (const isbn of isbnsOf(d.ISBN)) addIsbn.run(isbn, item.key);
    }
  })();
}

export interface SyncResult { full: boolean; fetched: number; removed: number; version: number; pinned: string[] }

/**
 * Brings the mirror up to date: top-level items changed since the last library version (all of them the
 * first time), then the keys deleted since. Pages are stored as they arrive and the version is saved
 * last, so an interrupted sync repeats its work next time rather than skipping any.
 */
export async function syncZotero(c: Corpus, config: ZoteroConfig, log: (text: string) => void = () => {}): Promise<SyncResult> {
  const client = new ZoteroClient(config, log);
  const since = Number(meta(c, "zotero_version") ?? 0);
  const full = since === 0;
  setMeta(c, "zotero_sync_started_at", new Date().toISOString());
  try {
    let fetched = 0;
    let version = since;
    // Zotero may return fewer than asked for, so the next page starts after what actually came back.
    for (let start = 0; ; ) {
      const { body, headers } = await client.get("items/top", { format: "json", includeTrashed: 1, since, limit: 100, start });
      const items = body as ApiItem[];
      if (start === 0) version = Number(headers.get("last-modified-version")) || version;
      storeItems(c, items);
      fetched += items.length;
      start += items.length;
      const total = Number(headers.get("total-results") ?? start);
      if (full && items.length) log(`${Math.min(start, total)} of ${total} items\n`);
      if (!items.length || start >= total) break;
    }
    let removed = 0;
    if (!full) {
      const { body } = await client.get("deleted", { since });
      const keys = (body as { items?: string[] }).items ?? [];
      const drop = c.data.prepare("DELETE FROM zotero_items WHERE key = ?");
      const dropIsbns = c.data.prepare("DELETE FROM zotero_isbns WHERE key = ?");
      c.data.transaction(() => {
        for (const key of keys) {
          dropIsbns.run(key);
          removed += drop.run(key).changes;
        }
      })();
    }
    setMeta(c, "zotero_version", String(version));
    setMeta(c, "zotero_synced_at", new Date().toISOString());
    setMeta(c, "zotero_error", null);
    const pinned = pinFromZotero(c);
    log(`${full ? "Full" : "Incremental"} sync: ${fetched} item(s) fetched, ${removed} removed, library version ${version}.${pinned.length ? ` Pinned ${pinned.join(", ")}.` : ""}\n`);
    return { full, fetched, removed, version, pinned };
  } catch (error) {
    setMeta(c, "zotero_error", `${new Date().toISOString()} ${(error as Error).message}`);
    throw error;
  }
}

interface MirrorItem {
  key: string; version: number; item_type: string; title: string | null; first_creator: string | null; year: number | null;
  citekey: string | null; calibre_uuid: string | null; trashed: number;
}

export type MatchKind = "calibre_uuid" | "isbn" | "confirmed";

/** The live item an item was merged into, following merges of merges; the item itself when it was not merged. */
function survivor(c: Corpus, key: string): MirrorItem | undefined {
  // Not the item itself: one merged more than once can list its own key among those it replaced.
  const byReplaced = c.data.prepare("SELECT i.* FROM zotero_items i, json_each(i.replaces) r WHERE r.value = ? AND i.key <> r.value AND i.trashed = 0");
  const byKey = c.data.prepare("SELECT * FROM zotero_items WHERE key = ?");
  const live = (k: string) => { const item = byKey.get(k) as MirrorItem | undefined; return item && !item.trashed ? item : undefined; };
  const seen = new Set<string>();
  for (let k = key; ; ) {
    // Live items that each list another as merged into them (A replaces B, B replaces A): none of them
    // replaced the rest, so the one asked for stands if it's live, else the one where the loop closed.
    if (seen.has(k)) return live(key) ?? live(k);
    seen.add(k);
    const merged = byReplaced.get(k) as MirrorItem | undefined;
    if (!merged) return live(k);
    k = merged.key;
  }
}

export interface ZoteroCandidate {
  key: string; citekey: string | null; title: string | null; year: number | null;
  /**
   * Why it may be this book: "title" (title, first author, and year agree) or "printed_isbn" (the only item
   * with an ISBN printed in the book's text, which may be another edition's).
   */
  reason: "title" | "printed_isbn";
  /** With reason "printed_isbn": the ISBN-13 the book prints. */
  printed_isbn?: string;
}

export interface ZoteroMatch {
  match: { key: string; citekey: string | null; matched_by: MatchKind; title: string | null } | null;
  /**
   * Items that may be this book though nothing ties them together: title, first author, and year agree, or
   * it is the only item with an ISBN the book prints. A person confirms or rejects; never a match on its own.
   */
  candidates: ZoteroCandidate[];
  /** With a match: other items with the same title and first author, perhaps a second copy in Zotero. */
  duplicates: { key: string; citekey: string | null; title: string | null; year: number | null }[];
}

/**
 * The live Zotero item a record is tied to by something stored here, as zoteroMatch reads it: a confirmed
 * link, else an item whose Extra names its Calibre UUID, each followed to its merged survivor and never one
 * rejected for this record. An ISBN match is not stored, so it is not counted. Works for a record already
 * trashed in Calibre, which zoteroMatch needs a book row for. `stranded` is a stored, unrejected filing with
 * no live item (in Zotero's trash, not merged): nothing to move it to.
 */
export function filedZotero(c: Corpus, uuid: string): { key: string | null; stranded: string | null } {
  const rejected = new Set(c.data.prepare("SELECT zotero_key FROM zotero_links WHERE calibre_uuid = ? AND status = 'rejected'").pluck().all(uuid) as string[]);
  const confirmed = c.data.prepare("SELECT zotero_key FROM zotero_links WHERE calibre_uuid = ? AND status = 'confirmed'").pluck().get(uuid) as string | undefined;
  const stored = [...(confirmed ? [confirmed] : []),
    ...(c.data.prepare("SELECT key FROM zotero_items WHERE calibre_uuid = ? ORDER BY trashed, key").pluck().all(uuid) as string[])]
    .filter((key) => !rejected.has(key));
  for (const key of stored) {
    const i = survivor(c, key);
    if (i && !rejected.has(i.key)) return { key: i.key, stranded: null };
  }
  return { key: null, stranded: stored[0] ?? null };
}

/** Where a Calibre book is in the Zotero mirror: by the Calibre UUID filing wrote to Extra, its ISBN, or a confirmed link. */
export function zoteroMatch(c: Corpus, book: BookRow): ZoteroMatch {
  const live = "trashed = 0";
  const links = c.data.prepare("SELECT zotero_key, status FROM zotero_links WHERE calibre_uuid = ?").all(book.uuid ?? "") as { zotero_key: string; status: string }[];
  const rejected = new Set(links.filter((l) => l.status === "rejected").map((l) => l.zotero_key));
  // An item filed for another Calibre book (its Extra names that book's UUID) is never this one.
  const item = (sql: string, ...args: unknown[]) =>
    (c.data.prepare(`SELECT * FROM zotero_items WHERE ${live} AND ${sql}`).all(...args) as MirrorItem[])
      .filter((i) => !rejected.has(i.key) && (!i.calibre_uuid || i.calibre_uuid === book.uuid));
  const family = firstFamily(book);
  // Same title (without a subtitle), first author, and year within one: a candidate, or beside a match, a duplicate.
  const lookalikes = (except?: string) => item("title_norm = ?", normalizedTitle(book.title))
    .filter((i) => i.key !== except && (!family || i.first_creator === family) && (!book.year || !i.year || Math.abs(i.year - book.year) <= 1))
    .map((i) => ({ key: i.key, citekey: i.citekey, title: i.title, year: i.year }));
  const found = (i: MirrorItem, matched_by: MatchKind): ZoteroMatch =>
    ({ match: { key: i.key, citekey: i.citekey, matched_by, title: i.title }, candidates: [], duplicates: lookalikes(i.key) });

  // A confirmed or UUID match survives a merge in Zotero: it moves to the item the duplicate was merged into.
  const confirmed = links.find((l) => l.status === "confirmed");
  if (confirmed) {
    const i = survivor(c, confirmed.zotero_key);
    if (i && !rejected.has(i.key)) return found(i, "confirmed");
  }
  if (book.uuid) {
    const filed = c.data.prepare("SELECT key FROM zotero_items WHERE calibre_uuid = ? ORDER BY trashed, key").pluck().all(book.uuid) as string[];
    for (const key of filed) {
      const i = survivor(c, key);
      // Filing wrote the book's UUID to the item's Extra, so a rejection (a verdict on a lookalike, perhaps
      // given before the line was added) doesn't hide the item that names it. One the book's UUID item was
      // merged into still can be rejected.
      if (i && (i.calibre_uuid === book.uuid || !rejected.has(i.key))) return found(i, "calibre_uuid");
    }
  }
  const isbn = book.isbn ? validIsbn(book.isbn) : null;
  if (isbn) {
    const byIsbn = item("key IN (SELECT key FROM zotero_isbns WHERE isbn = ?)", isbn13(isbn));
    // Only an ISBN that names one item; two copies of the same book are for a person to sort out.
    if (byIsbn.length === 1) return found(byIsbn[0], "isbn");
  }
  const candidates: ZoteroCandidate[] = lookalikes().map((x) => ({ ...x, reason: "title" as const }));
  // ISBNs printed in the text, other than Calibre's: a candidate only when one live item that could be this
  // book has the ISBN (not one rejected for it, nor one filed for another book), since copyright pages print
  // other editions' ISBNs and the last pages advertise other books.
  const own = isbn ? isbn13(isbn) : null;
  for (const printed of new Set(printedIsbns(book).map((p) => p.isbn13).filter((i) => i !== own))) {
    const holders = item("key IN (SELECT key FROM zotero_isbns WHERE isbn = ?)", printed);
    if (holders.length !== 1 || candidates.some((x) => x.key === holders[0].key)) continue;
    const [i] = holders;
    candidates.push({ key: i.key, citekey: i.citekey, title: i.title, year: i.year, reason: "printed_isbn", printed_isbn: printed });
  }
  return { match: null, candidates, duplicates: [] };
}

/**
 * Pins the citekey a matched Zotero item carries, for books that have neither a pin nor a citekey in
 * Calibre. A key already pinned to another book is left for a person (see zoteroReport).
 */
export function pinFromZotero(c: Corpus): string[] {
  const pinned: string[] = [];
  const books = c.db.prepare("SELECT * FROM books WHERE uuid IS NOT NULL AND calibre_citekey IS NULL ORDER BY id").all() as BookRow[];
  const hasPin = c.data.prepare("SELECT 1 FROM citekeys WHERE calibre_uuid = ?").pluck();
  const keyTaken = c.data.prepare("SELECT 1 FROM citekeys WHERE citekey = ? COLLATE NOCASE").pluck();
  for (const book of books) {
    if (hasPin.get(book.uuid)) continue;
    const { match } = zoteroMatch(c, book);
    if (!match?.citekey || keyTaken.get(match.citekey)) continue;
    pinCitekey(c, { book_id: book.id, citekey: match.citekey }, `zotero:${match.key}`, "zotero");
    pinned.push(match.citekey);
  }
  return pinned;
}

/** A person confirms that a candidate Zotero item is this book (and its citekey is pinned), or rejects it. */
export function linkZotero(c: Corpus, args: { book_id: string; key: string; action: "confirm" | "reject" | "clear" }, by: string) {
  const book = getBook(c, args.book_id);
  if (!book.uuid) throw new ToolError(`${book.id} has no Calibre UUID.`);
  const item = c.data.prepare("SELECT * FROM zotero_items WHERE key = ?").get(args.key) as MirrorItem | undefined;
  if (!item) throw new ToolError(`No Zotero item ${args.key} in the mirror.`);
  if (args.action === "reject" && item.calibre_uuid === book.uuid) {
    throw new ToolError(`Zotero item ${args.key} names this book in its Extra ("Calibre UUID: ${book.uuid}"), so it is this book. If it isn't, remove that line in Zotero.`);
  }
  if (args.action === "clear") {
    c.data.prepare("DELETE FROM zotero_links WHERE calibre_uuid = ? AND zotero_key = ?").run(book.uuid, args.key);
  } else {
    if (args.action === "confirm") c.data.prepare("DELETE FROM zotero_links WHERE calibre_uuid = ? AND status = 'confirmed'").run(book.uuid);
    c.data.prepare(`INSERT OR REPLACE INTO zotero_links (calibre_uuid, zotero_key, status, linked_by, linked_at) VALUES (?, ?, ?, ?, ?)`)
      .run(book.uuid, args.key, args.action === "confirm" ? "confirmed" : "rejected", by, new Date().toISOString());
  }
  recordChanges(c.data, [{
    kind: "zotero_linked", source: "admin", book_id: book.id, calibre_uuid: book.uuid, title: book.title,
    detail: `${args.action} ${args.key}${item.citekey ? ` (${item.citekey})` : ""}`, actor: by,
  }]);
  const pinned = args.action === "confirm" ? pinFromZotero(c) : [];
  return { book_id: book.id, key: args.key, action: args.action, pinned, ...zoteroMatch(c, book) };
}

/** The sync's state and how Calibre's books stand against the mirror. Everything here reads data.db only. */
export function zoteroReport(c: Corpus, config: ZoteroConfig | undefined) {
  const books = c.db.prepare("SELECT * FROM books WHERE status != 'no_file' ORDER BY title").all() as BookRow[];
  const pins = new Map((c.data.prepare("SELECT calibre_uuid, citekey FROM citekeys").all() as { calibre_uuid: string; citekey: string }[]).map((p) => [p.calibre_uuid, p.citekey]));
  const counts = { calibre_uuid: 0, isbn: 0, confirmed: 0, candidates: 0, not_found: 0 };
  const candidates = [];
  const mismatches = [];
  const noCitekey = [];
  const duplicates = [];
  for (const book of books) {
    const m = zoteroMatch(c, book);
    if (m.match) {
      counts[m.match.matched_by]++;
      const pinned = book.uuid ? pins.get(book.uuid) : undefined;
      const ref = { book_id: book.id, title: book.title, zotero_key: m.match.key, matched_by: m.match.matched_by };
      if (m.duplicates.length) duplicates.push({ ...ref, citekey: m.match.citekey, duplicates: m.duplicates });
      if (!m.match.citekey) noCitekey.push(ref);
      else if (pinned && pinned.toLowerCase() !== m.match.citekey.toLowerCase()) mismatches.push({ ...ref, pinned, zotero_citekey: m.match.citekey });
      else if (book.calibre_citekey && book.calibre_citekey !== m.match.citekey.toLowerCase()) mismatches.push({ ...ref, calibre: book.calibre_citekey, zotero_citekey: m.match.citekey });
    } else if (m.candidates.length) {
      counts.candidates++;
      candidates.push({ book_id: book.id, title: book.title, year: book.year, candidates: m.candidates });
    } else counts.not_found++;
  }
  const items = c.data.prepare("SELECT COUNT(*) AS items, SUM(trashed) AS trashed FROM zotero_items").get() as { items: number; trashed: number | null };
  return {
    configured: Boolean(config),
    library: config?.library ?? null,
    sync: {
      version: Number(meta(c, "zotero_version") ?? 0) || null, synced_at: meta(c, "zotero_synced_at"), started_at: meta(c, "zotero_sync_started_at"),
      error: meta(c, "zotero_error"), every_minutes: config?.intervalMinutes ?? null, items: items.items, trashed: items.trashed ?? 0,
    },
    books: { total: books.length, ...counts },
    candidates, mismatches, duplicates, no_citekey: noCitekey,
  };
}

/** True when the API is holdings-mcp's copy of Zotero on the LAN rather than zotero.org. */
export function viaHoldings(config: ZoteroConfig): boolean {
  return !/^https?:\/\/api\.zotero\.org(?:\/|$)/i.test(config.apiBase);
}

export interface ZoteroSyncOptions {
  /** How long pin_citekey waits for the refresh before answering without it (default 45 s). */
  filingDeadlineMs?: number;
  /** Per request to holdings-mcp's /api/refresh (default 30 s). */
  refreshTimeoutMs?: number;
  /** quote-mcp, told after a pin's matching so quotes from the book move to its Zotero item now; without it, nothing is. */
  quoteMcpUrl?: string;
  fetchImpl?: typeof fetch;
}

/** One sync at a time, shared by the timer and the dashboard's job; a request during a sync joins it. */
export class ZoteroSync {
  private current: Promise<SyncResult> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private filing: Promise<string[]> | null = null;
  private nextFiling: Promise<string[]> | null = null;

  constructor(private readonly c: Corpus, readonly config: ZoteroConfig, private readonly options: ZoteroSyncOptions = {}) {}

  /**
   * After a pin: asks holdings-mcp to pull from zotero.org (when the API is holdings-mcp), syncs the mirror
   * from it, which runs the matching, tells quote-mcp, then asks holdings-mcp again so it reads the updated books feed.
   * Resolves to notes on what failed, never rejects. Calls during a run share the next one, since the
   * running one may have asked holdings-mcp before their item reached Zotero.
   */
  refreshForFiling(): Promise<string[]> {
    if (!this.filing) {
      this.filing = this.filingRun().finally(() => { this.filing = null; });
      return this.filing;
    }
    return this.nextFiling ??= this.filing.then(() => {
      this.nextFiling = null;
      return this.refreshForFiling();
    });
  }

  /** refreshForFiling, waiting at most the filing deadline; null when the run is still going (it carries on). */
  async refreshForFilingWithin(): Promise<string[] | null> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), this.options.filingDeadlineMs ?? 45_000); });
    try {
      return await Promise.race([this.refreshForFiling(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async askHoldings(notes: string[]): Promise<void> {
    if (!viaHoldings(this.config)) return;
    const url = new URL("/api/refresh", this.config.apiBase);
    try {
      const res = await (this.options.fetchImpl ?? fetch)(url, { method: "POST", signal: AbortSignal.timeout(this.options.refreshTimeoutMs ?? 30_000) });
      await res.body?.cancel();
      if (!res.ok) notes.push(`holdings-mcp answered ${res.status} to the refresh`);
    } catch (error) {
      notes.push(`holdings-mcp didn't answer the refresh (${(error as Error).message})`);
    }
  }

  /**
   * Asks quote-mcp to read the books feed now, rather than at its next import. The pin doesn't wait for it, and a
   * failure is only logged: it says nothing about the book's match, and quote-mcp's import picks the book up later.
   */
  private async tellQuotes(): Promise<void> {
    if (!this.options.quoteMcpUrl) return;
    try {
      const res = await (this.options.fetchImpl ?? fetch)(new URL("/api/refresh", this.options.quoteMcpUrl), { method: "POST", signal: AbortSignal.timeout(90_000) });
      if (!res.ok) {
        await res.body?.cancel();
        console.error(`quote-mcp answered ${res.status} to the refresh after a pin; its next import picks the book up.`);
        return;
      }
      // It answers 200 with what it couldn't refresh in errors.
      const { errors } = (await res.json()) as { errors?: string[] };
      if (errors?.length) console.error(`quote-mcp couldn't refresh everything after a pin (${errors.join("; ")}); its next import tries again.`);
    } catch (error) {
      console.error(`quote-mcp didn't answer the refresh after a pin (${(error as Error).message}); its next import picks the book up.`);
    }
  }

  /**
   * A sync that starts after now: a sync already under way may have read holdings-mcp's copy before the
   * refresh just asked for, so it is waited out first. Another that starts meanwhile started after now too.
   */
  async runAfterNow(): Promise<SyncResult> {
    if (this.current) await this.current.catch(() => undefined);
    return this.run();
  }

  private async filingRun(): Promise<string[]> {
    const notes: string[] = [];
    await this.askHoldings(notes);
    try {
      await this.runAfterNow();
      void this.tellQuotes();
    } catch (error) {
      notes.push(`the Zotero mirror didn't sync (${(error as Error).message})`);
    }
    await this.askHoldings(notes);
    return notes;
  }

  run(log: (text: string) => void = () => {}): Promise<SyncResult> {
    if (!this.current) {
      this.current = timed("background task", "Zotero mirror sync", () => syncZotero(this.c, this.config, log)).finally(() => {
        this.current = null;
      });
    } else log("A sync is already running; waiting for it.\n");
    return this.current;
  }

  /** Syncs now and every intervalMinutes; failures are kept in the report, not thrown. */
  start(): void {
    const tick = () => this.run().catch((error) => console.error(`zotero sync: ${(error as Error).message}`));
    void tick();
    this.timer = setInterval(tick, this.config.intervalMinutes * 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}

/**
 * What cite_passage and cite_quote add about Zotero, from the mirror: the matching item, or candidates to
 * confirm. Undefined until a first sync, so an unconfigured server says nothing.
 */
export function zoteroCiteInfo(c: Corpus, book: BookRow) {
  if (!meta(c, "zotero_synced_at")) return undefined;
  const { match, candidates } = zoteroMatch(c, book);
  return {
    zotero: match ? { key: match.key, citekey: match.citekey, matched_by: match.matched_by } : null,
    note: match
      ? `Already in Zotero as item ${match.key}${match.citekey ? ` (${match.citekey})` : ""}; don't file it again.`
      : candidates.length
        ? `Zotero has ${candidates.length} item(s) that may be this book (${candidates.map((x) => x.reason === "printed_isbn" ? `${x.key}, by an ISBN printed in it` : x.key).join("; ")}); check before filing.`
        : null,
    synced_at: meta(c, "zotero_synced_at"),
  };
}

/** True once the mirror has synced at least once. */
export function zoteroSynced(c: Corpus): boolean {
  return Boolean(meta(c, "zotero_synced_at"));
}

/** A link that opens the item in the Zotero desktop app. */
export function zoteroItemLink(library: string | undefined, key: string): string {
  const group = library?.match(/^groups\/(\d+)$/)?.[1];
  return group ? `zotero://select/groups/${group}/items/${key}` : `zotero://select/library/items/${key}`;
}

export type FilingState = "matched" | "citekey_differs" | "not_matched" | "not_checked";

/**
 * Where a just-pinned book stands in Zotero, from the mirror: the item it matches, or why there is none.
 * `notes` are what failed in the refresh; `pending` means the refresh outran its deadline.
 */
export function filingState(c: Corpus, book: BookRow, library: string | undefined, refresh: { notes: string[]; pending: boolean } | null) {
  const later = "The pin is saved; the match may still be on its way: cite_passage shows it once the mirror has it.";
  if (!refresh && !zoteroSynced(c)) {
    return { zotero: null, zotero_state: "not_checked" as FilingState, zotero_note: "This server doesn't mirror Zotero, so the match wasn't checked." };
  }
  const { match, candidates } = zoteroMatch(c, book);
  const { citekey } = effectiveCitekey(book, pinnedByUuid(c.data, book.uuid));
  const trouble = refresh?.pending
    ? "The refresh from Zotero is taking longer than expected and carries on in the background."
    : refresh?.notes.length ? `${refresh.notes.join("; ")}.` : "";
  if (match) {
    const zotero = { library: library ?? null, key: match.key, citekey: match.citekey, matched_by: match.matched_by };
    if (match.citekey && citekey && match.citekey.toLowerCase() !== citekey.toLowerCase()) {
      return {
        zotero, zotero_state: "citekey_differs" as FilingState,
        zotero_note: `Zotero item ${match.key} is this book, but its citekey is "${match.citekey}", not "${citekey}". Pin "${match.citekey}" with replace: true, or change the key in Zotero.`,
      };
    }
    return { zotero, zotero_state: "matched" as FilingState, zotero_note: null };
  }
  const reasons: string[] = [];
  if (trouble) reasons.push(trouble);
  const byKey = citekey
    ? c.data.prepare("SELECT key FROM zotero_items WHERE citekey = ? COLLATE NOCASE AND trashed = 0 ORDER BY key").pluck().all(citekey) as string[]
    : [];
  if (byKey.length) {
    reasons.push(`Zotero item ${byKey.join(", ")} has the citekey "${citekey}" but no "Calibre UUID: ${book.uuid}" line in Extra, so nothing ties it to this book. Add the line, or confirm the item on the admin Zotero page.`);
  } else {
    reasons.push(`No Zotero item carries this book's Calibre UUID (${book.uuid}) in Extra${citekey ? ` or the citekey "${citekey}"` : ""}.`);
  }
  const byTitle = candidates.filter((x) => x.reason === "title");
  const byPrinted = candidates.filter((x) => x.reason === "printed_isbn");
  if (byTitle.length) reasons.push(`${byTitle.length} item(s) share its title and author (${byTitle.map((x) => x.key).join(", ")}).`);
  if (byPrinted.length) {
    reasons.push(`${byPrinted.map((x) => `Item ${x.key} has the ISBN ${x.printed_isbn} printed in the book`).join("; ")}; it may be another edition.`);
  }
  if (candidates.length) reasons.push("Confirm or reject on the admin Zotero page.");
  if (trouble) reasons.push(later);
  return { zotero: null, zotero_state: "not_matched" as FilingState, zotero_note: reasons.join(" ") };
}

/**
 * pin_citekey as the commit point of filing a book: records the key, then (with a sync) refreshes the
 * mirror through holdings-mcp and answers with the book's match. The pin stands whatever the refresh does.
 */
export async function commitPin(c: Corpus, args: PinArgs, sync: ZoteroSync | null | undefined, by?: string) {
  const pinned = pinCitekey(c, args, by);
  const book = getBook(c, pinned.book_id);
  const notes = sync ? await sync.refreshForFilingWithin() : undefined;
  const refresh = sync ? { notes: notes ?? [], pending: notes === null } : null;
  return { ...pinned, ...filingState(c, book, sync?.config.library, refresh) };
}
