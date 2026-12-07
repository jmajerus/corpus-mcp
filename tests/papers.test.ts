import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { openDataStore } from "../src/data.js";
import { openDatabase } from "../src/db.js";
import { scanLibraries } from "../src/indexer.js";
import { findPaperIds, paperCandidates } from "../src/papers.js";
import type { Corpus } from "../src/tools.js";
import { Vocabulary } from "../src/vocabulary.js";
import { makeLibrary, makePdf, tempDir } from "./fixtures.js";

// Calibre records that look like scholarly papers, listed for papers-mcp to file in Zotero.

it("finds DOIs and arXiv ids as printed, without the punctuation after them", () => {
  const ids = findPaperIds([
    { page_index: 0, text: "JAMA. 2012;308(24):2594-2604. doi:10.1001/jama.2012.87802. See (https://doi.org/10.1016/S0140-6736(12)61234-5)." },
    { page_index: 1, text: "Also DOI: 10.1001/JAMA.2012.87802, and arXiv:2401.01234v2 [cs.CL]; old style arXiv:hep-th/9901001." },
    { page_index: 9, text: "https://arxiv.org/abs/1706.03762 and 10.1234/xyz;" },
    // Brackets that belong to the DOI stay; one that closes the sentence's goes.
    { page_index: 2, text: "(see 10.1002/(SICI)1097-4571[1999]{x}) and [10.5555/abc]" },
    // A book's own DOI, built from its ISBN.
    { page_index: 2, text: "https://doi.org/10.1007/978-1-4842-4398-5" },
  ]);
  expect(ids.dois).toEqual([
    { doi: "10.1001/jama.2012.87802", page: 1 },
    { doi: "10.1016/S0140-6736(12)61234-5", page: 1 },
    { doi: "10.1234/xyz", page: 10 },
    { doi: "10.1002/(SICI)1097-4571[1999]{x}", page: 3 },
    { doi: "10.5555/abc", page: 3 },
  ]);
  expect(ids.arxiv).toEqual([{ id: "2401.01234", page: 2 }, { id: "hep-th/9901001", page: 2 }, { id: "1706.03762", page: 10 }]);
});

let c: Corpus;
beforeAll(() => {
  const root = tempDir();
  const long = (first: string[]) => makePdf({ pages: [first, ...Array.from({ length: 79 }, (_, i) => [`Chapter text ${i}`])] });
  makeLibrary(root, "main", [
    // A paper: its DOI on the first page, though it runs past 60 pages.
    { id: 1, title: "Reporting of Trials", authors: ["Ann Author"], files: { pdf: long(["JAMA. 2012. doi:10.1001/jama.2012.87802"]) } },
    // A book: long, with an ISBN, and a DOI of its own or a chapter's on the copyright page.
    { id: 2, title: "A Book", authors: ["Bob Writer"], isbn: "978-0-306-40615-7", files: { pdf: long(["ISBN 978-0-306-40615-7 https://doi.org/10.21061/abook"]) } },
    // Short, no ISBN, with DOIs only in the references on its last page.
    { id: 6, title: "Handout", authors: ["Fay"], files: { pdf: makePdf({ pages: [["Handout"], ["Body"], ["Body"], ["References: doi:10.1038/nrn3916"]] }) } },
    // Short with no ISBN anywhere: may be a paper.
    { id: 3, title: "Working Paper", authors: ["Cy Self"], files: { pdf: makePdf({ pages: [["A working paper"], ["Results"]] }) } },
    // Short, but the copyright page prints an ISBN: a booklet, not listed.
    { id: 4, title: "Booklet", authors: ["Dee Maker"], files: { pdf: makePdf({ pages: [["ISBN 978-0-306-40615-7"]] }) } },
    // A paper in a private shelf: never listed.
    { id: 5, title: "Private Paper", authors: ["Eve"], tags: ["private"], files: { pdf: makePdf({ pages: [["doi:10.5555/private"]] }) } },
  ]);
  const vocabularyPath = path.join(import.meta.dirname, "vocabulary.json");
  const config: Config = {
    booksRoot: root, libraries: ["main"], excludeTags: ["private"], dbPath: path.join(root, "corpus.db"),
    dataDbPath: path.join(root, "data.db"), backupDir: path.join(root, "backups"),
    shelvesFile: path.join(root, "shelves.json"), shelvesLibrary: "main", host: "127.0.0.1", port: 0,
    citekeyPreset: "author-year-word", vocabularyPath,
  };
  const db = openDatabase(config.dbPath);
  scanLibraries(config, db);
  c = { db, data: openDataStore(config.dataDbPath), booksRoot: root, vocabulary: Vocabulary.load(vocabularyPath) };
});
afterAll(() => { c.db.close(); c.data.close(); });

it("lists PDFs with a DOI or arXiv id, and short ones with no ISBN, saying why", () => {
  const { version, candidates } = paperCandidates(c, { excludeTags: ["private"] });
  expect(version).toBe(1);
  expect(candidates.map((p) => [p.book_id, p.signals])).toEqual([
    ["main:1", ["doi-in-text", "no-isbn"]],
    ["main:3", ["no-isbn", "pages<=60"]],
    ["main:6", ["doi-on-last-page", "no-isbn", "pages<=60"]],
  ]);
  expect(candidates[0]).toMatchObject({ calibre_uuid: "uuid-1", page_count: 80, dois: [{ doi: "10.1001/jama.2012.87802", page: 1 }], arxiv: [], isbns: [], zotero: null, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
});

it("doesn't count an ISBN in Calibre whose check digit fails", () => {
  c.db.prepare("UPDATE books SET isbn = '0-306-40615-3' WHERE id = 'main:3'").run();
  expect(paperCandidates(c, { excludeTags: ["private"] }).candidates.find((p) => p.book_id === "main:3")).toMatchObject({ isbns: [], signals: ["no-isbn", "pages<=60"] });
  c.db.prepare("UPDATE books SET isbn = NULL WHERE id = 'main:3'").run();
});

it("takes a Calibre DOI identifier as the record's own, ahead of the text's", () => {
  c.db.prepare("UPDATE books SET calibre_doi = '10.1001/JAMA.2012.87802' WHERE id = 'main:1'").run();
  const [paper] = paperCandidates(c, { excludeTags: ["private"] }).candidates;
  expect(paper.dois).toEqual([{ doi: "10.1001/JAMA.2012.87802", page: null }]);
  expect(paper.signals).toEqual(["calibre-identifier-doi", "doi-in-text", "no-isbn"]);
});
