import { resolveUuid } from "./data.js";
import type { Corpus } from "./tools.js";

/**
 * What holdings-mcp's checks have waiting for corpus-mcp, each tied to a book here where it names one, with
 * what to do about it on that book's admin page. Read from holdings-mcp's worklist (GET
 * /api/worklist?owner=corpus-mcp), or, where that isn't served yet, from its checks' examples that are
 * corpus-mcp's and waiting (GET /api/checks, at most 10 per check).
 */

export interface WaitingItem {
  check: string;
  /** The check's name for a person, when holdings gives one. */
  label: string | null;
  severity: string;
  ref: string;
  detail: string;
  /** What to do, for this check, on the book's page (or holdings' own fix text when the check is new here). */
  action: string;
  first_seen: string | null;
  book: { id: string; title: string } | null;
  /** The Zotero item the item is about, when it names one. */
  zotero_key: string | null;
}

export interface Waiting {
  items: WaitingItem[];
  /** "worklist" or "checks": which holdings-mcp endpoint answered. */
  source?: "worklist" | "checks";
  /** Why holdings-mcp couldn't be read; the items are then empty. */
  error?: string;
}

interface RawItem {
  check?: string; name?: string; label?: string; severity?: string; ref?: string; detail?: string; fix?: string; first_seen?: string;
  owner?: string; waiting?: boolean; target?: { service?: string; id?: string };
}

const TIMEOUT_MS = 5000;
const CACHE_MS = 60_000;
let cache: { url: string; at: number; result: Waiting } | null = null;

/** Clears the cached answer (tests). */
export function forgetWaiting(): void { cache = null; }

export async function waitingForCorpus(c: Corpus, holdingsUrl: string, fetchImpl: typeof fetch = fetch): Promise<Waiting> {
  if (cache && cache.url === holdingsUrl && Date.now() - cache.at < CACHE_MS) return cache.result;
  let result: Waiting;
  try {
    const { raw, source } = await readHoldings(holdingsUrl, fetchImpl);
    result = { items: raw.map((r) => toItem(c, r)), source };
  } catch (error) {
    result = { items: [], error: `holdings-mcp couldn't be read (${(error as Error).message}).` };
  }
  cache = { url: holdingsUrl, at: Date.now(), result };
  return result;
}

async function getJson(url: string, fetchImpl: typeof fetch): Promise<{ status: number; body: unknown }> {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: "application/json" } });
  if (res.status === 404) return { status: 404, body: null };
  if (!res.ok) throw new Error(`${new URL(url).pathname} answered ${res.status}`);
  return { status: res.status, body: await res.json() };
}

async function readHoldings(base: string, fetchImpl: typeof fetch): Promise<{ raw: RawItem[]; source: "worklist" | "checks" }> {
  const worklist = await getJson(`${base}/api/worklist?owner=corpus-mcp`, fetchImpl);
  const items = (worklist.body as { items?: unknown } | null)?.items;
  if (worklist.status !== 404 && Array.isArray(items)) return { raw: items as RawItem[], source: "worklist" };
  const checks = await getJson(`${base}/api/checks`, fetchImpl);
  const list = (checks.body as { checks?: { name: string; fix?: string; examples?: RawItem[] }[] } | null)?.checks;
  if (!Array.isArray(list)) throw new Error("/api/checks gave no checks");
  return {
    raw: list.flatMap((check) => (check.examples ?? [])
      .filter((e) => e.owner === "corpus-mcp" && e.waiting)
      .map((e) => ({ ...e, check: check.name, fix: e.fix ?? check.fix }))),
    source: "checks",
  };
}

const UUID = /calibre:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const ZOTERO_KEY = /zotero:(?:users|groups)\/\d+\/([A-Z0-9]{8})\b|\b(?:users|groups)\/\d+\/([A-Z0-9]{8})\b/;

function toItem(c: Corpus, r: RawItem): WaitingItem {
  const check = r.check ?? r.name ?? "";
  const ref = r.ref ?? "", detail = r.detail ?? "";
  const zm = ZOTERO_KEY.exec(detail) ?? ZOTERO_KEY.exec(ref);
  const zotero_key = zm ? zm[1] ?? zm[2] : null;
  return {
    check, label: r.label ?? null, severity: r.severity ?? "", ref, detail, first_seen: r.first_seen ?? null, zotero_key,
    book: bookFor(c, r), action: actionFor(check, zotero_key, r.fix),
  };
}

/** The book an item is about: its target when holdings names one here, else the Calibre UUID in its ref or detail. */
function bookFor(c: Corpus, r: RawItem): { id: string; title: string } | null {
  const byId = (id: string) => c.db.prepare("SELECT id, title FROM books WHERE id = ?").get(id) as { id: string; title: string } | undefined;
  if (r.target?.id && (!r.target.service || r.target.service === "corpus-mcp")) {
    const book = byId(r.target.id);
    if (book) return book;
  }
  const uuid = UUID.exec(r.ref ?? "")?.[1] ?? UUID.exec(r.detail ?? "")?.[1];
  if (!uuid) return null;
  const live = resolveUuid(c.data, uuid.toLowerCase());
  return (c.db.prepare("SELECT id, title FROM books WHERE uuid = ? ORDER BY id LIMIT 1").get(live) as { id: string; title: string } | undefined) ?? null;
}

function actionFor(check: string, key: string | null, fix: string | undefined): string {
  const item = key ? `Zotero ${key}` : "the Zotero item";
  switch (check) {
    case "filed-but-unmatched":
      return `Confirm ${item} under Citekey › Zotero, or pin its citekey in Citekey.`;
    case "likely-missed-matches":
      return `If it's this edition, confirm ${item} under Citekey › Zotero or pin its citekey; if it's another edition, dismiss it on holdings' worklist.`;
    case "one-work-per-exact-key":
      return `The book and ${item} share this citekey: if they're the same work, match them (confirm or pin under Citekey); if not, change one of the citekeys.`;
    default:
      return fix ? `Fix: ${fix}.` : "See holdings' worklist.";
  }
}
