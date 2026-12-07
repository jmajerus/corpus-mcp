import path from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { openDataStore } from "../src/data.js";
import { openDatabase } from "../src/db.js";
import { forgetWaiting, waitingForCorpus } from "../src/holdings-worklist.js";
import { scanLibraries } from "../src/indexer.js";
import type { Corpus } from "../src/tools.js";
import { Vocabulary } from "../src/vocabulary.js";
import { makeLibrary, makePdf, tempDir } from "./fixtures.js";

// holdings-mcp's worklist items waiting for corpus-mcp, as the /admin home and a book's page show them.

const UUID = "1cc4f1f2-fbe8-4311-9c6b-c1bc32ef26de";
const HOLDINGS = "http://holdings.test";
let c: Corpus;

beforeAll(() => {
  const root = tempDir();
  makeLibrary(root, "main", [
    { id: 1, title: "Mobbed", authors: ["Ann Author"], files: { pdf: makePdf({ pages: [["Text"]] }) } },
    { id: 2, title: "Quiet", authors: ["Bob Writer"], files: { pdf: makePdf({ pages: [["Text"]] }) } },
  ]);
  const vocabularyPath = path.join(import.meta.dirname, "vocabulary.json");
  const config: Config = {
    booksRoot: root, libraries: ["main"], excludeTags: [], dbPath: path.join(root, "corpus.db"),
    dataDbPath: path.join(root, "data.db"), backupDir: path.join(root, "backups"),
    shelvesFile: path.join(root, "shelves.json"), shelvesLibrary: "main", host: "127.0.0.1", port: 0,
    citekeyPreset: "author-year-word", vocabularyPath,
  };
  const db = openDatabase(config.dbPath);
  scanLibraries(config, db);
  db.prepare("UPDATE books SET uuid = ? WHERE id = 'main:1'").run(UUID);
  c = { db, data: openDataStore(config.dataDbPath), booksRoot: root, vocabulary: Vocabulary.load(vocabularyPath) };
});
afterAll(() => { c.db.close(); c.data.close(); });
beforeEach(() => forgetWaiting());

const answer = (routes: Record<string, unknown>) => (async (url: string | URL) => {
  const body = routes[String(url)];
  return body === undefined ? new Response("no", { status: 404 }) : Response.json(body);
}) as typeof fetch;

it("reads holdings' worklist, tying each item to its book and saying what to do there", async () => {
  const fetchImpl = answer({
    [`${HOLDINGS}/api/worklist?owner=corpus-mcp`]: {
      owner: "corpus-mcp", count: 2, worklist: `${HOLDINGS}/worklist?owner=corpus-mcp`, items: [
        { check: "filed-but-unmatched", label: "Filed but unmatched", severity: "fail", ref: `calibre:${UUID}`,
          detail: "Filed as users/827407/ZPNWMHZQ, whose Extra names this book's Calibre UUID.", fix: "Match it.", first_seen: "2026-11-15T14:35:32Z",
          target: { service: "corpus-mcp", id: "main:1" } },
        { check: "something-new", severity: "drift", ref: "citekey:x", detail: "Something holdings found.", fix: "do the new thing" },
      ],
    },
  });
  const w = await waitingForCorpus(c, HOLDINGS, fetchImpl);
  expect(w.source).toBe("worklist");
  expect(w.items[0]).toMatchObject({ label: "Filed but unmatched", book: { id: "main:1", title: "Mobbed" }, zotero_key: "ZPNWMHZQ" });
  expect(w.items[0].action).toContain("Confirm Zotero ZPNWMHZQ under Citekey › Zotero");
  // A check this page doesn't know: holdings' own fix, and no book when none is named.
  expect(w.items[1]).toMatchObject({ book: null, action: "Fix: do the new thing." });
});

it("falls back to the checks' examples that wait for corpus-mcp, finding the book by the UUID in the detail", async () => {
  const fetchImpl = answer({
    [`${HOLDINGS}/api/checks`]: { checks: [
      { name: "one-work-per-exact-key", fix: "holdings-mcp", examples: [
        { ref: "citekey:harper2013mobbed", detail: `Citekey shared by calibre:${UUID}, zotero:users/827407/ZPNWMHZQ.`, severity: "drift", owner: "corpus-mcp", waiting: true },
        { ref: "citekey:other", detail: "Not ours.", owner: "quote-mcp", waiting: true },
        { ref: "citekey:dismissed", detail: "Dismissed.", owner: "corpus-mcp", waiting: false },
      ] },
    ] },
  });
  const w = await waitingForCorpus(c, HOLDINGS, fetchImpl);
  expect(w.source).toBe("checks");
  expect(w.items).toHaveLength(1);
  expect(w.items[0]).toMatchObject({ check: "one-work-per-exact-key", book: { id: "main:1" }, zotero_key: "ZPNWMHZQ" });
  expect(w.items[0].action).toContain("share this citekey");
});

it("says in one line when holdings-mcp can't be read", async () => {
  const w = await waitingForCorpus(c, HOLDINGS, (async () => { throw new Error("connect ECONNREFUSED"); }) as typeof fetch);
  expect(w.items).toEqual([]);
  expect(w.error).toBe("holdings-mcp couldn't be read (connect ECONNREFUSED).");
});
