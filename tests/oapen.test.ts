import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CsvReader, parseCsv } from "../src/csv.js";
import { buildOapenCatalogue, languageKey, licenseName, oapenBook, oapenRow, oreFiles, resetOapen } from "../src/oapen.js";
import { searchOapen } from "../src/open-books.js";
import { tempDir } from "./fixtures.js";
import { OAPEN_ROWS, type OapenRow, bitstream, oapenCsv } from "./oapen-fixtures.js";

afterEach(() => resetOapen());

describe("CSV read a piece at a time", () => {
  const text = '﻿a,"b, ""c""\nd",\r\ne,"f\r\ng",""""\r\n"Müller",x\rx,"end"';
  it("gives the same rows however the text is cut", () => {
    const whole = parseCsv(text);
    expect(whole).toEqual([["a", 'b, "c"\nd', ""], ["e", "f\r\ng", '"'], ["Müller", "x\rx", "end"]]);
    for (let size = 1; size <= text.length; size++) {
      const reader = new CsvReader(), rows: string[][] = [];
      for (let i = 0; i < text.length; i += size) rows.push(...reader.push(text.slice(i, i + size)));
      rows.push(...reader.end());
      expect(rows, `pieces of ${size}`).toEqual(whole);
    }
  });
});

describe("OAPEN's catalogue", () => {
  const get = (row: OapenRow) => (name: string) => {
    const csv = parseCsv(oapenCsv([row]));
    return csv[1][csv[0].indexOf(name)] ?? "";
  };

  it("reads a book's title and subtitle, editors when it has no author, its languages, licence and subjects", () => {
    expect(oapenRow(get(OAPEN_ROWS[0]))).toMatchObject({
      book: { id: 87674, title: "Spaces: Exploring Spatial Experiences", authors: ["Ian Christie"], year: 2024, languages: ["English"], license: "All rights reserved",
        subjects: ["Digital, video and new media arts"], isbns: ["9789048563265"], url: "https://library.oapen.org/handle/20.500.12657/87674", pdf: null, has_pdf: true,
        publisher: "Amsterdam University Press" },
      languages: "|english|eng|",
    });
    expect(oapenRow(get(OAPEN_ROWS[1]))).toMatchObject({
      book: { authors: ["Anna Kovács", "John Smith"], year: 2023, license: "CC BY-NC-ND 4.0", doi: "10.1234/moral", pdf: OAPEN_ROWS[1]["BITSTREAM Download URL"], has_pdf: true,
        description: "Guilt, shame and dehumanization after war." },
      subjects: "veterans trauma", text: "Guilt, shame and dehumanization after war. Schuld und Scham.",
    });
    // A cover image that isn't a PDF's thumbnail: no PDF, most likely.
    expect(oapenRow(get(OAPEN_ROWS[2]))?.book).toMatchObject({ has_pdf: false, languages: ["German"] });
  });

  it("leaves out chapters, and rows without a handle", () => {
    expect(oapenRow(get(OAPEN_ROWS[3]))).toBeNull();
    expect(oapenRow(name => (name === "dc.type" ? "book" : name === "dc.title" ? "T" : ""))).toBeNull();
  });

  it("names Creative Commons licences", () => {
    expect(licenseName("http://creativecommons.org/licenses/by/4.0/legalcode")).toBe("CC BY 4.0");
    expect(licenseName("https://creativecommons.org/publicdomain/zero/1.0/")).toBe("CC0");
    expect(licenseName("http://press.anu.edu.au/about/conditions-use")).toBe("http://press.anu.edu.au/about/conditions-use");
    expect(licenseName("")).toBeNull();
  });

  it("builds a search index from the download, a piece at a time", async () => {
    const dir = tempDir(), file = path.join(dir, "oapen.db");
    const data = Buffer.from(oapenCsv(OAPEN_ROWS));
    // Pieces of 7 bytes cut "ü" and "ö" in two.
    const body = (async function* () { for (let i = 0; i < data.length; i += 7) yield data.subarray(i, i + 7); })();
    expect(await buildOapenCatalogue(file, body, "2026-12-01T00:00:00Z")).toBe(3);
    const Database = (await import("better-sqlite3")).default;
    const catalogue = { db: new Database(file, { readonly: true }), fetched_at: "2026-12-01T00:00:00Z", books: 3 };
    try {
      expect(oapenBook(catalogue, 41)).toMatchObject({ title: "Entmenschlichung", authors: ["Jörg Müller"] });
      expect(oapenBook(catalogue, 103682)?.title).toBe("Moral Injury in Soldiers");
      const ids = (q: string, language?: string) => searchOapen(catalogue, q, 10, language).map(h => [h.book.id, h.match]);
      const sorted = (hits: (string | number)[][]) => hits.map(([id]) => id as number).sort((a, b) => a - b);
      expect(sorted(ids("dehumanization"))).toEqual([41, 87674, 103682]);
      expect(sorted(ids("dehumanization", "English"))).toEqual([87674, 103682]);
      expect(ids("dehumanization", "de")).toEqual([[41, "all_words"]]);
      expect(ids("moral injury")).toEqual([[103682, "all_words"]]);
      expect(ids("veterans guilt film")).toEqual([[103682, "most_words"]]);
    } finally { catalogue.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("shows a book OAPEN lists many times once, however many copies come first, and keeps titles in other scripts apart", async () => {
    const dir = tempDir(), file = path.join(dir, "oapen.db");
    const copies: OapenRow[] = Array.from({ length: 15 }, (_, i) => ({ handle: 1000 + i, "dc.title": "Dehumanization", "dc.contributor.author": "Roe, Ann", "dc.date.issued": "2020", "dc.language": "English[eng]" }));
    const others: OapenRow[] = [
      { handle: 2001, "dc.title": "War and Memory", "dc.description.abstract": "On dehumanization in war.", "dc.date.issued": "2020", "dc.language": "English[eng]" },
      { handle: 2002, "dc.title": "Borders", "dc.description.abstract": "Dehumanization at the border.", "dc.date.issued": "2021", "dc.language": "English[eng]" },
      // Greek titles, the same year and no author: two books, not one.
      { handle: 3001, "dc.title": "Απανθρωποποίηση", "dc.subject.other": "dehumanization", "dc.date.issued": "2019", "dc.language": "Greek[gre]" },
      { handle: 3002, "dc.title": "Πόλεμος", "dc.subject.other": "dehumanization", "dc.date.issued": "2019", "dc.language": "Greek[gre]" },
    ];
    const one = (text: string) => (async function* () { yield Buffer.from(text); })();
    expect(await buildOapenCatalogue(file, one(oapenCsv([...copies, ...others])))).toBe(19);
    const Database = (await import("better-sqlite3")).default;
    const catalogue = { db: new Database(file, { readonly: true }), fetched_at: "2026-12-01T00:00:00Z", books: 19 };
    try {
      const [first, ...rest] = searchOapen(catalogue, "dehumanization", 3, "English").map(h => h.book.id);
      expect(first).toBeGreaterThanOrEqual(1000);
      expect(first).toBeLessThan(1015);
      expect(rest.sort((a, b) => a - b)).toEqual([2001, 2002]);
      expect(searchOapen(catalogue, "dehumanization", 10, "Greek").map(h => h.book.id).sort((a, b) => a - b)).toEqual([3001, 3002]);
    } finally { catalogue.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("refuses a file that isn't the catalogue", async () => {
    const file = path.join(tempDir(), "oapen.db");
    const one = (text: string) => (async function* () { yield Buffer.from(text); })();
    await expect(buildOapenCatalogue(file, one("<!doctype html><title>Checking your browser</title>"))).rejects.toThrow(/not the CSV expected/);
    await expect(buildOapenCatalogue(file, one(oapenCsv([OAPEN_ROWS[3]])))).rejects.toThrow(/no books/);
  });

  it("knows languages by name and by code", () => {
    expect(["English", " en ", "eng"].map(languageKey)).toEqual(["|english|", "|eng|", "|eng|"]);
    expect(languageKey("deu")).toBe("|ger|");
  });
});

describe("a book's files, from OAI-PMH", () => {
  const record = (links: string) => `<?xml version="1.0"?><OAI-PMH xmlns="http://www.openarchives.org/OAI/2.0/"><GetRecord><record><metadata><atom:entry>
    <atom:link rel="alternate" href="https://library.oapen.org/handle/20.500.12657/87674"/>${links}
    <oreatom:triples><rdf:Description rdf:about="https://library.oapen.org/bitstream/20.500.12657/87674/2/a.pdf.jpg"><dcterms:description>THUMBNAIL</dcterms:description></rdf:Description></oreatom:triples>
    </atom:entry></metadata></record></GetRecord></OAI-PMH>`;
  const aggregates = (href: string, type: string, title = "a.pdf") => `<atom:link rel="http://www.openarchives.org/ore/terms/aggregates" href="${href}" title="${title}" type="${type}" length="3146896"/>`;

  it("lists the files a book's record aggregates, and only on OAPEN's site", () => {
    expect(oreFiles(record(aggregates(bitstream(87674, "a.pdf"), "application/pdf") + aggregates("https://elsewhere.example/a.pdf", "application/pdf"))))
      .toEqual([{ url: bitstream(87674, "a.pdf"), name: "a.pdf", type: "application/pdf", size: 3146896 }]);
    expect(oreFiles(record(""))).toEqual([]);
  });

  it("takes an unknown book as having no files, and other answers as errors", () => {
    expect(oreFiles('<OAI-PMH><error code="idDoesNotExist">No matching identifier</error></OAI-PMH>')).toEqual([]);
    expect(() => oreFiles('<OAI-PMH><error code="badArgument">x</error></OAI-PMH>')).toThrow(/badArgument/);
    expect(() => oreFiles("<html>Making sure you're not a bot!</html>")).toThrow(/OAI-PMH record/);
  });
});
