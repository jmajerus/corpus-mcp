import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type DB, openDatabase } from "../src/db.js";
import { find, suggestions } from "../src/quotes.js";
import type { BookRow, Corpus } from "../src/tools.js";
import { tempDir } from "./fixtures.js";

// Checking a passage of common words held the server for 76 s (2026-12-25): the lookup read every match in the
// library, then kept the one book's.

let root: string, db: DB;
const book = (id: string) => db.prepare("SELECT * FROM books WHERE id = ?").get(id) as BookRow;
const passage = (id: string, page: number, text: string) => {
  db.prepare("INSERT INTO pages (book_id, page_index, text) VALUES (?, ?, ?)").run(id, page, text);
  db.prepare("INSERT INTO passages (book_id, page_index, ord, text) VALUES (?, ?, 0, ?)").run(id, page, text);
};

beforeEach(() => {
  root = tempDir();
  db = openDatabase(path.join(root, "corpus.db"));
  for (let b = 1; b <= 3; b++) {
    db.prepare(`INSERT INTO books (id, library, calibre_id, title, authors, author_sorts, tags, folder, status, indexed_at)
      VALUES (?, 'main', ?, 'Book', '["A"]', '["A"]', '[]', 'f', 'indexed', 'x')`).run(`main:${b}`, b);
  }
  // Book 1's passages stand either side of book 2's; book 3 has none.
  passage("main:1", 0, "Common words about gardens and their keepers.");
  passage("main:2", 0, "Common words about rivers and their bridges.");
  passage("main:1", 5, "Common words about orchards and their owners.");
});

afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

it("finds and suggests passages of the one book, wherever its passages are stored", () => {
  const c = { db } as Corpus;
  const near = (id: string) => suggestions(c, book(id), "Common words about something and their").map((s) => s.page).sort();
  expect(near("main:1")).toEqual([1, 6]);
  expect(near("main:2")).toEqual([1]);
  expect(near("main:3")).toEqual([]);
  expect(find(db, book("main:1"), undefined, "words about orchards and their owners")?.start_page).toBe(5);
  expect(find(db, book("main:1"), undefined, "words about rivers and their bridges")).toBeNull();
  expect(find(db, book("main:3"), undefined, "words about rivers and their bridges")).toBeNull();
});

it("reads only the book's own part of the full-text index", () => {
  const plans: string[] = [];
  const watched = new Proxy(db, {
    get(target, key) {
      if (key !== "prepare") return Reflect.get(target, key);
      return (sql: string) => {
        if (sql.includes("MATCH")) {
          const steps = target.prepare(`EXPLAIN QUERY PLAN ${sql}`).all({ match: "common", book: "main:1" }) as { detail: string }[];
          plans.push(steps.find((s) => s.detail.startsWith("SCAN passages_fts"))!.detail);
        }
        return target.prepare(sql);
      };
    },
  });
  suggestions({ db: watched } as Corpus, book("main:1"), "common words about");
  find(watched, book("main:1"), undefined, "common words about nothing");
  expect(plans).toHaveLength(2);
  // FTS5's plan names the constraints it was given: a match, then a rowid from below and from above.
  for (const plan of plans) expect(plan).toMatch(/M\d+><$/);
});
