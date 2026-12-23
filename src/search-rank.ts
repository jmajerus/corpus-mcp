import type { DB } from "./db.js";
import type { BookRow, PageRow } from "./tools.js";

/** One book on a page of results: passages shown, those it would have had with no cap, and all it has that match. */
export interface BookShare { book_id: string; title: string; shown: number; uncapped: number; matches: number }

/** What ranking a search needs, as plain data: it may run in a worker thread (src/search-worker.ts). */
export interface RankTask {
  /** Conditions on the books b and passages_fts, ANDed, with their values in params. */
  where: string[];
  params: Record<string, string | undefined> & { match: string };
  offset: number; limit: number;
  /** Passages of one book ranked before its others follow every other book's; 0 for no cap. */
  perBook: number;
}

export type RankedRow = PageRow & BookRow & { passage_id: number; ord: number; snippet: string; book_matches: number };
export interface RankedPage { rows: RankedRow[]; hasMore: boolean; books: BookShare[] }

/**
 * Ranks every match and returns one page of them. The slow part of a search: a common word can match a
 * large part of the library, and SQLite can't be interrupted while it sorts. One transaction covers all
 * its reads: a refresh replaces a book's passages, and can commit between ranking and reading the page.
 */
export function rankPage(db: DB, task: RankTask): RankedPage {
  return db.transaction(() => readPage(db, task))();
}

function readPage(db: DB, { where, params, offset, limit, perBook }: RankTask): RankedPage {
  // passages_place has a passage's place without its text, so ranking doesn't read the matches' text from
  // disk. SQLite prefers the table unless told; an index not refreshed since it was added doesn't have it.
  const place = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'passages_place'").get() ? "INDEXED BY passages_place" : "";
  // The same file can sit in more than one library; keep its best-ranked hit only. Collapsing the
  // copies in SQL keeps offset exact. A book's matches past the cap rank after every other book's, so
  // paging still reaches them all; applying the cap here takes one pass, where SQL would sort three times.
  // The rows are streamed, keeping only those the page can need.
  const ranked = db.prepare(`
    WITH hits AS (
      SELECT x.id AS passage_id, coalesce(b.sha256, b.id) AS file, x.page_index, x.ord,
             bm25(passages_fts) AS rank
      FROM passages_fts
      JOIN passages x ${place} ON x.id = passages_fts.rowid
      JOIN books b ON b.id = x.book_id
      WHERE ${where.join(" AND ")}
    ), firsts AS (
      SELECT passage_id, file, rank,
             row_number() OVER (PARTITION BY file, page_index, ord ORDER BY rank, passage_id) AS copy
      FROM hits
    )
    SELECT passage_id, file FROM firsts WHERE copy = 1 ORDER BY rank, passage_id`).raw().iterate(params) as IterableIterator<[number, string]>;
  const end = offset + limit;
  const matches = new Map<string, number>();
  const fileOf = new Map<number, string>();
  const within: number[] = [], past: number[] = [], uncappedIds: number[] = [];
  let total = 0;
  for (const [id, file] of ranked) {
    const nth = (matches.get(file) ?? 0) + 1;
    matches.set(file, nth);
    const list = perBook && nth > perBook ? past : within;
    const uncapped = total >= offset && total < end;
    if (uncapped) uncappedIds.push(id);
    if (list.length < end) list.push(id);
    if (uncapped || list.at(-1) === id) fileOf.set(id, file);
    total++;
  }
  const ids = [...within, ...past].slice(offset, end);

  // Snippets only for the page's passages, not every match.
  const rows = ids.length ? db.prepare(`
    SELECT b.*, x.id AS passage_id, x.page_index, x.ord, p.label, p.section_path,
           snippet(passages_fts, 0, '«', '»', '…', 40) AS snippet
    FROM passages_fts
    JOIN passages x ON x.id = passages_fts.rowid
    JOIN books b ON b.id = x.book_id
    JOIN pages p ON p.book_id = x.book_id AND p.page_index = x.page_index
    WHERE passages_fts MATCH @match AND passages_fts.rowid IN (SELECT value FROM json_each(@ids))`)
    .all({ match: params.match, ids: JSON.stringify(ids) }) as RankedRow[] : [];
  const order = new Map(ids.map((id, i) => [id, i]));
  rows.sort((a, b) => order.get(a.passage_id)! - order.get(b.passage_id)!);
  for (const row of rows) row.book_matches = matches.get(fileOf.get(row.passage_id)!)!;

  const shares = new Map<string, BookShare>();
  const bookOf = db.prepare("SELECT b.id AS book_id, b.title FROM passages x JOIN books b ON b.id = x.book_id WHERE x.id = ?");
  const share = (id: number) => {
    const file = fileOf.get(id)!;
    if (!shares.has(file)) shares.set(file, { ...(bookOf.get(id) as { book_id: string; title: string }), shown: 0, uncapped: 0, matches: matches.get(file)! });
    return shares.get(file)!;
  };
  for (const id of ids) share(id).shown++;
  for (const id of uncappedIds) share(id).uncapped++;
  return { rows, hasMore: total > end, books: [...shares.values()] };
}
