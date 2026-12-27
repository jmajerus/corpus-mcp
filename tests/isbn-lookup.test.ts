import fs from "node:fs";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bookBibtex } from "../src/bibtex.js";
import type { Config } from "../src/config.js";
import { bookEditors, markBookEditors } from "../src/creator-roles.js";
import { openDataStore } from "../src/data.js";
import { openDatabase } from "../src/db.js";
import { scanLibraries } from "../src/indexer.js";
import { HOST_SPACING_MS, isbnNet, lookUpIsbn } from "../src/isbn-lookup.js";
import { type JobCommands, JobRunner } from "../src/jobs.js";
import { citePassage } from "../src/tools.js";
import {
  extractUploadMetadata, listStagedUploads, stageUpload, stagedCoversSettled, stagedLookupsSettled, updateStagedUpload, uploadBatchPlan, uploadDir,
} from "../src/upload.js";
import { Vocabulary } from "../src/vocabulary.js";
import { makeLibrary, makePdf, tempDir } from "./fixtures.js";

let root: string, config: Config, c: any;
const realFetch = isbnNet.fetch;
const realSpacing = { ...HOST_SPACING_MS };

/** An EPUB with the given OPF metadata lines. */
function epub(metadata: string, text = "Chapter words."): Buffer {
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:opf="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">${metadata}<dc:language>en</dc:language></metadata>
<manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest>
<spine><itemref idref="c1"/></spine>
</package>`;
  return Buffer.from(zipSync({
    "mimetype": strToU8("application/epub+zip"),
    "META-INF/container.xml": strToU8('<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
    "OEBPS/content.opf": strToU8(opf),
    "OEBPS/ch1.xhtml": strToU8(`<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>${text}</p></body></html>`),
  }));
}

const EDITED = "9783030528287";
const MONOGRAPH = "9781776438884";

/** Crossref knows the edited volume (with its editors); Open Library knows the monograph. Counts requests. */
function fakeCatalogues(requests: string[] = []) {
  isbnNet.fetch = (async (input: string | URL) => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith("https://api.crossref.org/works")) {
      const items = url.includes(EDITED) ? [{
        type: "edited-book", title: ["Towards Interoperable Research Infrastructures"], publisher: "Springer",
        editor: [{ given: "Zhiming", family: "Zhao" }, { given: "Margareta", family: "Hellström" }], published: { "date-parts": [[2020]] },
      }] : [];
      return Response.json({ status: "ok", message: { items } });
    }
    if (url.startsWith("https://openlibrary.org/api/books")) {
      if (url.includes(MONOGRAPH)) {
        return Response.json({ [`ISBN:${MONOGRAPH}`]: { title: "Linguistics for Legal Interpretation", authors: [{ name: "Terrence R. Carney" }], publish_date: "July 2023", publishers: [{ name: "Wits University Press" }] } });
      }
      if (url.includes(EDITED)) return Response.json({ [`ISBN:${EDITED}`]: { title: "Towards Interoperable…", authors: [{ name: "Zhiming Zhao" }], publish_date: "2020" } });
      return Response.json({});
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return requests;
}

beforeEach(() => {
  for (const host of Object.keys(HOST_SPACING_MS)) HOST_SPACING_MS[host] = 0;
  root = tempDir();
  makeLibrary(root, "main", [
    { id: 1, title: "An Edited Volume", authors: ["Ann Author", "Ed Itor"], pubdate: "2020-01-01", files: { pdf: makePdf({ pages: [["An edited volume page one"]] }) } },
  ]);
  config = {
    booksRoot: root, libraries: ["main"], excludeTags: [], dbPath: path.join(root, "corpus.db"), dataDbPath: path.join(root, "data.db"),
    backupDir: path.join(root, "backups"), shelvesFile: path.join(root, "shelves.json"), shelvesLibrary: "main", host: "127.0.0.1", port: 0,
    citekeyPreset: "author-year-word", vocabularyPath: path.resolve("tests/vocabulary.json"), isbnLookup: true,
  };
  const db = openDatabase(config.dbPath);
  scanLibraries(config, db);
  db.close();
  c = {
    db: openDatabase(config.dbPath, { readonly: true }), data: openDataStore(config.dataDbPath), booksRoot: root,
    citekeyPreset: "author-year-word", vocabulary: Vocabulary.load(config.vocabularyPath),
  };
});

afterEach(async () => {
  await stagedLookupsSettled();
  await stagedCoversSettled();
  isbnNet.fetch = realFetch;
  Object.assign(HOST_SPACING_MS, realSpacing);
  c.db.close();
  c.data.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("looking up an ISBN", () => {
  it("takes Crossref's names and roles, and keeps what it found so it doesn't ask again", async () => {
    const requests = fakeCatalogues();
    const found = await lookUpIsbn(c.data, EDITED);
    expect(found).toMatchObject({ source: "crossref", authors: [], editors: ["Zhiming Zhao", "Margareta Hellström"], year: 2020, publisher: "Springer" });
    const asked = requests.length;
    expect(await lookUpIsbn(c.data, EDITED)).toEqual(found);
    expect(requests.length).toBe(asked);
  });

  it("falls back to Open Library, and remembers an ISBN neither knows", async () => {
    const requests = fakeCatalogues();
    expect(await lookUpIsbn(c.data, MONOGRAPH)).toMatchObject({ source: "openlibrary", authors: ["Terrence R. Carney"], editors: [], year: 2023 });
    expect(await lookUpIsbn(c.data, "9780306406157")).toBeNull();
    const asked = requests.length;
    expect(await lookUpIsbn(c.data, "9780306406157")).toBeNull();
    expect(requests.length).toBe(asked);
  });

  it("keeps one source's answer when the other fails, but only until it asks both again", async () => {
    fakeCatalogues();
    const fake = isbnNet.fetch;
    isbnNet.fetch = (async (input: string | URL) => {
      if (String(input).includes("crossref")) return new Response("slow down", { status: 429 });
      return fake(input);
    }) as typeof fetch;
    const partial = await lookUpIsbn(c.data, EDITED);
    expect(partial).toMatchObject({ source: "openlibrary", authors: ["Zhiming Zhao"], incomplete: expect.stringMatching(/429/) });
    expect(await lookUpIsbn(c.data, EDITED)).toEqual(partial);
    // Ten minutes on, both are asked again.
    c.data.prepare("UPDATE isbn_lookups SET looked_up_at = ?").run(new Date(Date.now() - 11 * 60_000).toISOString());
    isbnNet.fetch = fake;
    expect(await lookUpIsbn(c.data, EDITED)).toMatchObject({ source: "crossref", editors: ["Zhiming Zhao", "Margareta Hellström"] });
  });

  it("reports a failed request and asks again later rather than remembering a miss", async () => {
    isbnNet.fetch = (async () => { throw new Error("offline"); }) as typeof fetch;
    await expect(lookUpIsbn(c.data, EDITED)).rejects.toThrow(/offline/);
    expect(c.data.prepare("SELECT error IS NOT NULL AS failed, result FROM isbn_lookups").get()).toEqual({ failed: 1, result: null });
  });
});

describe("staging a file with an ISBN", () => {
  it("fills an edited volume's empty authors with its editors, marked as editors", async () => {
    fakeCatalogues();
    const file = epub(`<dc:identifier id="id">urn:isbn:${EDITED}</dc:identifier><dc:title>Towards Interoperable Research Infrastructures</dc:title><dc:date>2020</dc:date>`);
    const staged = stageUpload(c, config, "edited.epub", file);
    expect(staged.isbn_lookup.status).toBe("pending");
    expect(() => uploadBatchPlan(c, config, [{ id: staged.id, sha256: staged.sha256, action: "add_book" }])).toThrow(/still being looked up/);
    await stagedLookupsSettled();
    const [item] = listStagedUploads(c, config).items;
    expect(item.draft.authors).toEqual(["Zhiming Zhao", "Margareta Hellström"]);
    expect(item.draft.editors).toEqual(["Zhiming Zhao", "Margareta Hellström"]);
    expect(item.isbn_lookup).toMatchObject({ status: "found", source: "crossref", filled: ["authors", "editors"] });
    expect(item.proposed_citekey.blockers).toEqual([]);
    const plan = uploadBatchPlan(c, config, [{ id: item.id, sha256: item.sha256, action: "add_book" }]);
    expect(plan.items[0]).toMatchObject({ authors: ["Zhiming Zhao", "Margareta Hellström"], editors: ["Zhiming Zhao", "Margareta Hellström"] });
  });

  it("fills a missing year and a title guessed from the file name, and leaves the file's own values alone", async () => {
    fakeCatalogues();
    const own = epub(`<dc:identifier id="id">urn:isbn:${MONOGRAPH}</dc:identifier><dc:title>Legal Linguistics</dc:title><dc:creator>T. R. Carney</dc:creator>`);
    const named = epub(`<dc:identifier id="id">urn:isbn:${MONOGRAPH}</dc:identifier>`, "Different words for a different file.");
    const a = stageUpload(c, config, "own.epub", own);
    const b = stageUpload(c, config, "B0CCRSD833_EBOK_nodrm.epub", named);
    await stagedLookupsSettled();
    const items = listStagedUploads(c, config).items;
    const first = items.find((i: any) => i.id === a.id)!;
    const second = items.find((i: any) => i.id === b.id)!;
    expect(first.draft).toMatchObject({ title: "Legal Linguistics", authors: ["T. R. Carney"], year: 2023, editors: [] });
    expect(first.isbn_lookup.filled).toEqual(["year"]);
    expect(second.draft).toMatchObject({ title: "Linguistics for Legal Interpretation", authors: ["Terrence R. Carney"], year: 2023 });
    expect(second.isbn_lookup.filled).toEqual(["authors", "year", "title"]);
  });

  it("looks a file up again when a person changes the title that picks among its ISBNs, keeping what was filled", async () => {
    const requests = fakeCatalogues();
    const staged = stageUpload(c, config, "B0CCRSD833_EBOK_nodrm.epub", epub(`<dc:identifier id="id">urn:isbn:${MONOGRAPH}</dc:identifier>`));
    await stagedLookupsSettled();
    // The title the lookup filled doesn't send it looking again.
    expect(listStagedUploads(c, config).items[0].isbn_lookup.status).toBe("found");
    const asked = requests.length;
    updateStagedUpload(c, config, staged.id, { title: "Legal Linguistics, Second Thoughts" });
    expect(listStagedUploads(c, config).items[0].isbn_lookup.status).toBe("pending");
    await stagedLookupsSettled();
    const item = listStagedUploads(c, config).items[0];
    expect(item.isbn_lookup).toMatchObject({ status: "found", filled: ["authors", "year", "title"] });
    expect(item.draft.title).toBe("Legal Linguistics, Second Thoughts");
    expect(requests.length).toBe(asked); // answered from the lookup cache
  });

  it("marks the file's own creators as editors when the catalogue says they edited it", async () => {
    fakeCatalogues();
    const file = epub(`<dc:identifier id="id">urn:isbn:${EDITED}</dc:identifier><dc:title>Towards</dc:title><dc:creator>Zhiming Zhao</dc:creator><dc:creator>Margareta Hellstrom</dc:creator><dc:creator>Keith Jeffery</dc:creator><dc:date>2020</dc:date>`);
    stageUpload(c, config, "edited.epub", file);
    await stagedLookupsSettled();
    const [item] = listStagedUploads(c, config).items;
    expect(item.draft.authors).toEqual(["Zhiming Zhao", "Margareta Hellstrom", "Keith Jeffery"]);
    expect(item.draft.editors).toEqual(["Zhiming Zhao", "Margareta Hellstrom"]);
    expect(item.isbn_lookup.filled).toEqual(["editors"]);
  });

  it("keeps the authors named in a rights notice over the catalogue's, and marks those who are its editors", async () => {
    fakeCatalogues();
    const staged = (file: string, people: string) => stageUpload(c, config, file, makePdf({ pages: [["Front matter"], [`ISBN ${EDITED}`, `The right of ${people}`, "to be identified as the authors of this work has been asserted."]] }));
    const a = staged("Towards Interoperable Research Infrastructures.pdf", "Kelly Oliver");
    const b = staged("Towards Interoperable Research Infrastructures 2.pdf", "Zhiming Zhao and Ada Lovelace");
    await stagedLookupsSettled();
    const draft = (id: string) => listStagedUploads(c, config).items.find((i: any) => i.id === id)!.draft;
    expect(draft(a.id).authors).toEqual(["Kelly Oliver"]);
    expect(draft(b.id)).toMatchObject({ authors: ["Zhiming Zhao", "Ada Lovelace"], editors: ["Zhiming Zhao"] });
  });

  it("replaces names guessed from the pages with the catalogue's, but never ones a person typed", async () => {
    fakeCatalogues();
    const guessed = (words: string) => makePdf({ pages: [["Front matter", words], [`ISBN ${EDITED}`, "Copyright 2020 by Kelly Oliver"]] });
    const a = stageUpload(c, config, "Towards Interoperable Research Infrastructures.pdf", guessed("One file."));
    const b = stageUpload(c, config, "Towards Interoperable Research Infrastructures 2.pdf", guessed("Another file."));
    expect(a.draft.authors).toEqual(["Kelly Oliver"]);
    // As the upload page saves a changed tag: with the authors and editors as they were.
    updateStagedUpload(c, config, a.id, { tags: ["Surgery"], authors: ["Kelly Oliver"], editors: [] });
    updateStagedUpload(c, config, b.id, { authors: ["Ada Lovelace"] });
    await stagedLookupsSettled();
    const items = listStagedUploads(c, config).items;
    const first = items.find((i: any) => i.id === a.id)!;
    expect(first.draft).toMatchObject({ authors: ["Zhiming Zhao", "Margareta Hellström"], editors: ["Zhiming Zhao", "Margareta Hellström"] });
    expect(first.isbn_lookup).toMatchObject({ filled: ["authors", "editors"], replaced_authors: ["Kelly Oliver"] });
    expect(items.find((i: any) => i.id === b.id)!.draft.authors).toEqual(["Ada Lovelace"]);
  });

  it("fills from the answer it already has when a newer reading drops a wrong author", async () => {
    const requests = fakeCatalogues();
    const pdf = makePdf({ pages: [["Front matter"], [`ISBN ${EDITED}`]] });
    const staged = stageUpload(c, config, "Towards Interoperable Research Infrastructures.pdf", pdf);
    await stagedLookupsSettled();
    // As the release before staged it: the journal as author, so the lookup filled nothing.
    const file = path.join(uploadDir(config), `${staged.id}.json`);
    const rec = JSON.parse(fs.readFileSync(file, "utf8"));
    Object.assign(rec.extracted, { authors: ["Neurogastroenterol Motil"], metadata_scan: 4 });
    rec.draft.authors = ["Neurogastroenterol Motil"];
    delete rec.draft.editors;
    rec.isbn_lookup.filled = [];
    fs.writeFileSync(file, JSON.stringify(rec));
    const asked = requests.length;
    const [item] = listStagedUploads(c, config).items;
    expect(item.draft).toMatchObject({ authors: ["Zhiming Zhao", "Margareta Hellström"], editors: ["Zhiming Zhao", "Margareta Hellström"] });
    expect(item.isbn_lookup).toMatchObject({ status: "found", filled: expect.arrayContaining(["authors", "editors"]) });
    expect(requests.length).toBe(asked);
  });

  it("asks again about an ISBN neither catalogue knew, once 30 days have passed", async () => {
    const requests = fakeCatalogues();
    const staged = stageUpload(c, config, "unknown.epub", epub(`<dc:identifier id="id">urn:isbn:9780306406157</dc:identifier><dc:title>Unknown</dc:title>`));
    await stagedLookupsSettled();
    expect(listStagedUploads(c, config).items[0].isbn_lookup.status).toBe("not_found");
    const asked = requests.length;
    listStagedUploads(c, config);
    await stagedLookupsSettled();
    expect(requests.length).toBe(asked);
    const old = new Date(Date.now() - 31 * 24 * 3600_000).toISOString();
    const file = path.join(root, "uploads", `${staged.id}.json`);
    const rec = JSON.parse(fs.readFileSync(file, "utf8"));
    rec.isbn_lookup.checked_at = old;
    fs.writeFileSync(file, JSON.stringify(rec));
    c.data.prepare("UPDATE isbn_lookups SET looked_up_at = ?").run(old);
    expect(listStagedUploads(c, config).items[0].isbn_lookup.status).toBe("pending");
    await stagedLookupsSettled();
    expect(requests.length).toBeGreaterThan(asked);
  });

  it("looks nothing up when lookups are off or the file has no ISBN", async () => {
    const requests = fakeCatalogues();
    const staged = stageUpload(c, { ...config, isbnLookup: false }, "edited.epub", epub(`<dc:identifier id="id">urn:isbn:${EDITED}</dc:identifier><dc:title>Towards</dc:title>`));
    expect(staged.isbn_lookup.status).toBe("none");
    expect(stageUpload(c, config, "plain.epub", epub(`<dc:title>No Number</dc:title>`, "Other words.")).isbn_lookup.status).toBe("none");
    await stagedLookupsSettled();
    expect(requests).toEqual([]);
  });

  it("keeps editors among the authors when either is edited", async () => {
    const staged = stageUpload(c, { ...config, isbnLookup: false }, "x.epub", epub(`<dc:title>Edited Things</dc:title><dc:creator>Ann Author</dc:creator>`));
    let item = updateStagedUpload(c, config, staged.id, { authors: ["Ann Author", "Ed Itor"], editors: ["Ed Itor", "Nobody"] });
    expect(item.draft.editors).toEqual(["Ed Itor"]);
    item = updateStagedUpload(c, config, staged.id, { authors: ["Ann Author"] });
    expect(item.draft.editors).toEqual([]);
  });
});

it("reads an EPUB's editors from opf:role and EPUB 3 refines", () => {
  const two = extractUploadMetadata(epub(`<dc:title>Edited</dc:title><dc:creator opf:role="edt">Ed Itor</dc:creator><dc:creator opf:role="aut">Ann Author</dc:creator>`), "epub", "x.epub", null);
  expect(two).toMatchObject({ authors: ["Ed Itor", "Ann Author"], editors: ["Ed Itor"] });
  const three = extractUploadMetadata(epub(`<dc:title>Edited</dc:title><dc:contributor id="e1">Ed Itor</dc:contributor><meta refines="#e1" property="role" scheme="marc:relators">edt</meta>`), "epub", "x.epub", null);
  expect(three).toMatchObject({ authors: ["Ed Itor"], editors: ["Ed Itor"] });
  const both = extractUploadMetadata(epub(`<dc:title>Edited</dc:title><dc:creator>Ann Author</dc:creator><dc:contributor opf:role="edt">Ed Itor</dc:contributor><dc:contributor opf:role="trl">Tra Nslator</dc:contributor>`), "epub", "x.epub", null);
  expect(both).toMatchObject({ authors: ["Ann Author", "Ed Itor"], editors: ["Ed Itor"] });
});

it("records a new book's editors when it is applied, and cites them as editors", async () => {
  const staged = stageUpload(c, { ...config, isbnLookup: false }, "x.epub", epub(`<dc:title>Edited Things</dc:title><dc:creator>Ed Itor</dc:creator><dc:date>2021</dc:date>`));
  updateStagedUpload(c, config, staged.id, { editors: ["Ed Itor"] });
  const commands: JobCommands = {
    refresh: async () => {},
    calibre: async (command, stdin, log) => {
      const payload = JSON.parse(stdin!);
      if (command === "upload-preview") {
        for (const it of payload.items) {
          const { data_base64: _d, ...plan } = it;
          log("@@change " + JSON.stringify({ calibre_id: 0, uuid: null, title: it.title, upload_review: {
            plan: { ...plan, reviewed: "fp" }, action: it.action, filename: it.filename, source_format: it.format, convert_to: null, add_formats: it.target_formats, target: null, blockers: [],
          } }) + "\n");
        }
      } else {
        log("@@change " + JSON.stringify({ calibre_id: 9, uuid: "uuid-9", title: "Edited Things", upload_applied: { id: staged.id, action: "add_book", formats: ["EPUB"], backup: "b.db" } }) + "\n");
      }
    },
  };
  const r = new JobRunner(c, { ...config, isbnLookup: false }, commands);
  const wait = async (id: number) => {
    for (let i = 0; i < 100; i++) { const j = r.get(id); if (j.status !== "running") return j; await new Promise(ok => setTimeout(ok, 10)); }
    throw new Error("Timed out");
  };
  const preview = await wait(r.start("upload", "preview", { upload: [{ id: staged.id, sha256: staged.sha256, action: "add_book" }] }, "me"));
  expect(preview.status).toBe("succeeded");
  expect((await wait(r.start("upload", "apply", { previewOf: preview.id }, "me"))).status).toBe("succeeded");
  expect(bookEditors(c.data, "uuid-9", ["Ed Itor"])).toEqual(["Ed Itor"]);
});

it("cites a book's marked editors as editors, in CSL and BibTeX", () => {
  expect(markBookEditors(c, "main:1", ["Ed Itor"], "me")).toEqual({ book_id: "main:1", editors: ["Ed Itor"] });
  expect(() => markBookEditors(c, "main:1", ["Someone Else"], "me")).toThrow(/Not among/);
  const cited = citePassage(c, { book_id: "main:1" });
  expect(cited.csl.author).toEqual([{ family: "Author", given: "Ann" }]);
  expect(cited.csl.editor).toEqual([{ family: "Itor", given: "Ed" }]);
  expect(cited.citation).toMatchObject({ author: "Ann Author", editor: "Ed Itor" });
  expect(cited.bibtex).toContain("author = {Author, Ann},");
  expect(cited.bibtex).toContain("editor = {Itor, Ed},");
  expect(c.data.prepare("SELECT kind, detail FROM changes").all()).toEqual([{ kind: "editors_set", detail: "Ed Itor" }]);
  expect(bookBibtex({ citekey: "k", title: "T", authors: ["A B"], authorSorts: ["B, A"], editors: ["A B"], publisher: null, year: null, isbn: null, calibreUuid: null }))
    .toBe("@book{k,\n  title = {T},\n  editor = {B, A},\n}");
});
