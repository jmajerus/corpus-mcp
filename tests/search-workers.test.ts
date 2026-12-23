import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openDataStore } from "../src/data.js";
import { type DB, openDatabase } from "../src/db.js";
import { SearchTimeout, SearchWorkers } from "../src/search-runner.js";
import { type Corpus, ToolError, searchWithShares, searchWithSharesAsync } from "../src/tools.js";
import { Vocabulary } from "../src/vocabulary.js";
import { tempDir } from "./fixtures.js";

// A search for a very common word held the server for 80 s (2026-12-23), /health included.

let root: string, db: DB, c: Corpus, workers: SearchWorkers;

beforeEach(() => {
  root = tempDir();
  db = openDatabase(path.join(root, "corpus.db"));
  const page = db.prepare("INSERT INTO pages (book_id, page_index, text) VALUES (?, 0, 'x')");
  const passage = db.prepare("INSERT INTO passages (book_id, page_index, ord, text) VALUES (?, 0, ?, ?)");
  db.transaction(() => {
    for (let b = 1; b <= 3; b++) {
      db.prepare(`INSERT INTO books (id, library, calibre_id, title, authors, author_sorts, tags, folder, status, indexed_at)
        VALUES (?, 'main', ?, ?, '["A"]', '["A"]', '["History"]', 'f', 'indexed', 'x')`).run(`main:${b}`, b, `Book ${b}`);
      page.run(`main:${b}`);
      for (let i = 0; i < 40; i++) passage.run(`main:${b}`, i, `common ${"word ".repeat(b * 3 + i)}`);
    }
  })();
  c = {
    db, data: openDataStore(path.join(root, "data.db")), booksRoot: root,
    vocabulary: new Vocabulary(JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "vocabulary.json"), "utf8"))),
  };
  workers = new SearchWorkers(path.join(root, "corpus.db"));
});

afterEach(() => {
  workers.close();
  c.data.close();
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

it("answers from a worker exactly as on the caller's thread, several at once", async () => {
  const searches = [{ query: "common" }, { query: "common", per_book: 0, limit: 5, offset: 5 }, { query: "common", book_id: "main:2" },
    { query: "common", tag: "History", author: "A", library: "main" }, { query: "absent" }];
  const answers = await Promise.all(searches.map((s) => searchWithSharesAsync({ ...c, searchWorkers: workers }, s)));
  expect(answers).toEqual(searches.map((s) => searchWithShares(c, s)));
  expect(answers[0].result.count).toBe(10);
});

it("reports a bad query and a search past its time limit as tool errors, and goes on working", async () => {
  const on = { ...c, searchWorkers: workers };
  const bad = searchWithSharesAsync(on, { query: "NEAR(", advanced: true });
  await expect(bad).rejects.toBeInstanceOf(ToolError);
  await expect(bad).rejects.toThrow(/^Search failed: .*FTS5 syntax/);
  expect((await searchWithSharesAsync(on, { query: "common" })).result.count).toBe(10);

  const strict = new SearchWorkers(path.join(root, "corpus.db"), { timeoutMs: 1 });
  try {
    await expect(strict.rank({ where: ["passages_fts MATCH @match"], params: { match: "common" }, offset: 0, limit: 1, perBook: 0 })).rejects.toBeInstanceOf(SearchTimeout);
    await expect(searchWithSharesAsync({ ...c, searchWorkers: strict }, { query: "common" })).rejects.toThrow(/Search failed: it took longer than/);
  } finally {
    strict.close();
  }
});

it("ranks without the place index, for an index not refreshed since it was added", () => {
  const before = searchWithShares(c, { query: "common" });
  db.exec("DROP INDEX passages_place");
  expect(searchWithShares(c, { query: "common" })).toEqual(before);
});

it("reads one state of the index, though a refresh commits between ranking and snippets", () => {
  const before = searchWithShares(c, { query: "common", per_book: 0 });
  const reader = openDatabase(path.join(root, "corpus.db"), { readonly: true });
  const prepare = reader.prepare.bind(reader);
  let refreshed = false;
  reader.prepare = ((sql: string) => {
    if (sql.includes("snippet(") && !refreshed) {
      refreshed = true;
      db.exec("DELETE FROM passages");
    }
    return prepare(sql);
  }) as typeof reader.prepare;
  try {
    expect(searchWithShares({ ...c, db: reader }, { query: "common", per_book: 0 })).toEqual(before);
    expect(refreshed).toBe(true);
    // The next search sees the refresh.
    expect(searchWithShares({ ...c, db: reader }, { query: "common" }).result.count).toBe(0);
  } finally {
    reader.close();
  }
});
