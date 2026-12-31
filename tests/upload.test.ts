import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import Database from "better-sqlite3";
import { strToU8, zipSync } from "fflate";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Config } from "../src/config.js";
import { notYetLogged, openDataStore } from "../src/data.js";
import { openDatabase } from "../src/db.js";
import { epubProfile, profilesSettled } from "../src/duplicate-contents.js";
import { identifierKey, unrelatedBooks } from "../src/duplicates.js";
import { scanLibraries } from "../src/indexer.js";
import { type JobCommands, JobRunner } from "../src/jobs.js";
import { usePdfWorkers } from "../src/pdf-runner.js";
import { Vocabulary } from "../src/vocabulary.js";
import {
  clearStagedUploads,
  extractUploadMetadata,
  listStagedUploads,
  removeStagedUpload,
  batchLimitError,
  stageUpload,
  unzipBounded,
  updateStagedUpload,
  uploadBatchPlan,
  uploadDir,
} from "../src/upload.js";
import { UPLOAD_HTML } from "../src/web/upload.js";
import { makeEpub, makeLibrary, makePdf, tempDir } from "./fixtures.js";

let root: string, config: Config, c: any;
const existingPdf = makePdf({ pages: [["A synthetic book for upload duplicate detection", "Copyright 2021 by Ada Lovelace"]] });
const existingEpub = makeEpub("Unique Existing", [{ title: "One", paragraphs: ["A distinct book already in EPUB."] }]);

/** Build a synthetic PalmDOC/MOBI buffer with optional EXTH metadata and encryption flag. */
function makeMobiBuffer(opts: { title?: string; author?: string; isbn?: string; asin?: string; year?: string; encryption?: number } = {}): Buffer {
  const titleBuf = Buffer.from(opts.title ?? "Mobi Book", "utf8");
  const exthRecords: Buffer[] = [];
  const pushExth = (type: number, value: string) => {
    const valBuf = Buffer.from(value, "utf8");
    const rec = Buffer.alloc(8 + valBuf.length);
    rec.writeUInt32BE(type, 0);
    rec.writeUInt32BE(rec.length, 4);
    valBuf.copy(rec, 8);
    exthRecords.push(rec);
  };
  if (opts.author) pushExth(100, opts.author);
  if (opts.isbn) pushExth(104, opts.isbn);
  if (opts.year) pushExth(106, opts.year);
  if (opts.asin) pushExth(113, opts.asin);
  if (opts.title) pushExth(503, opts.title);

  const exthBody = Buffer.concat(exthRecords);
  const exthLen = exthRecords.length ? 12 + exthBody.length : 0;
  const exthHeader = Buffer.alloc(exthLen);
  if (exthLen) {
    exthHeader.write("EXTH", 0, "latin1");
    exthHeader.writeUInt32BE(exthLen, 4);
    exthHeader.writeUInt32BE(exthRecords.length, 8);
    exthBody.copy(exthHeader, 12);
  }

  const mobiHeaderLen = 232;
  const fullNameOffset = 16 + mobiHeaderLen + exthLen;
  const record0 = Buffer.alloc(fullNameOffset + titleBuf.length);
  record0.writeUInt16BE(opts.encryption ?? 0, 12);
  record0.write("MOBI", 16, "latin1");
  record0.writeUInt32BE(mobiHeaderLen, 20);
  record0.writeUInt32BE(65001, 28); // UTF-8
  record0.writeUInt32BE(fullNameOffset, 84);
  record0.writeUInt32BE(titleBuf.length, 88);
  record0.writeUInt32BE(exthLen ? 0x40 : 0, 128);
  if (exthLen) exthHeader.copy(record0, 16 + mobiHeaderLen);
  titleBuf.copy(record0, fullNameOffset);

  const pdbHeader = Buffer.alloc(96);
  pdbHeader.write("BOOKMOBI", 60, "latin1");
  pdbHeader.writeUInt16BE(1, 76);
  pdbHeader.writeUInt32BE(96, 78);
  return Buffer.concat([pdbHeader, record0]);
}

function makeRichEpub(opts: { title: string; author?: string; year?: string; isbn?: string; asin?: string; text?: string }): Buffer {
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:identifier id="id">${opts.isbn ? `urn:isbn:${opts.isbn}` : "test-id"}</dc:identifier>
  ${opts.asin ? `<dc:identifier>urn:asin:${opts.asin}</dc:identifier>` : ""}
  <dc:title>${opts.title}</dc:title>
  ${opts.author ? `<dc:creator>${opts.author}</dc:creator>` : ""}
  ${opts.year ? `<dc:date>${opts.year}-05-01</dc:date>` : ""}
  <dc:language>en</dc:language>
</metadata>
<manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest>
<spine><itemref idref="c1"/></spine>
</package>`;
  return Buffer.from(zipSync({
    "mimetype": strToU8("application/epub+zip"),
    "META-INF/container.xml": strToU8('<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
    "OEBPS/content.opf": strToU8(opf),
    "OEBPS/ch1.xhtml": strToU8(`<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><h1>${opts.title}</h1><p>${opts.text ?? "Chapter paragraph words."}</p></body></html>`),
  }));
}

/** A readable EPUB whose folder entries are deflated and empty, as Calibre and some publishers write them. */
function deflatedDirectoryZip(): Uint8Array {
  const chapter = Buffer.from(`<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>Visible chapter text.</p></body></html>`);
  const container = Buffer.from(`<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
  const opf = Buffer.from(`<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`);
  const entries = [
    { name: "mimetype", method: 0, raw: Buffer.from("application/epub+zip") },
    { name: "META-INF/", method: 8, raw: Buffer.alloc(0) },
    { name: "META-INF/container.xml", method: 0, raw: container },
    { name: "OEBPS/", method: 8, raw: Buffer.alloc(0) },
    { name: "OEBPS/content.opf", method: 0, raw: opf },
    { name: "OEBPS/ch1.xhtml", method: 0, raw: chapter },
  ].map(entry => ({ ...entry, stored: entry.method === 8 ? deflateRawSync(entry.raw) : entry.raw }));
  const le = (n: number, bytes: number) => { const b = Buffer.alloc(bytes); b.writeUIntLE(n, 0, bytes); return b; };
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const crc = crc32(entry.raw);
    const local = Buffer.concat([
      le(0x04034b50, 4), le(20, 2), le(0, 2), le(entry.method, 2), le(0, 2), le(0, 2),
      le(crc, 4), le(entry.stored.length, 4), le(entry.raw.length, 4), le(name.length, 2), le(0, 2),
      name, entry.stored,
    ]);
    locals.push(local);
    centrals.push(Buffer.concat([
      le(0x02014b50, 4), le(20, 2), le(20, 2), le(0, 2), le(entry.method, 2), le(0, 2), le(0, 2),
      le(crc, 4), le(entry.stored.length, 4), le(entry.raw.length, 4), le(name.length, 2), le(0, 2), le(0, 2),
      le(0, 2), le(0, 2), le(0, 4), le(offset, 4), name,
    ]));
    offset += local.length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.concat([
    le(0x06054b50, 4), le(0, 2), le(0, 2), le(entries.length, 2), le(entries.length, 2),
    le(central.length, 4), le(offset, 4), le(0, 2),
  ]);
  return new Uint8Array(Buffer.concat([...locals, central, end]));
}

beforeEach(() => {
  root = tempDir();
  makeLibrary(root, "main", [
    { id: 1, title: "The Same Book", authors: ["Ada Lovelace"], pubdate: "2021-01-01", isbn: "9780306406157", files: { pdf: existingPdf } },
    { id: 2, title: "Unique Existing", authors: ["Grace Hopper"], pubdate: "2019-01-01", files: { epub: existingEpub } },
  ]);
  config = {
    booksRoot: root,
    libraries: ["main"],
    excludeTags: [],
    dbPath: path.join(root, "corpus.db"),
    dataDbPath: path.join(root, "data.db"),
    backupDir: path.join(root, "backups"),
    shelvesFile: path.join(root, "shelves.json"),
    shelvesLibrary: "main",
    host: "127.0.0.1",
    port: 0,
    citekeyPreset: "author-year-word",
    vocabularyPath: path.resolve("tests/vocabulary.json"),
  };
  const db = openDatabase(config.dbPath);
  scanLibraries(config, db);
  db.close();
  c = {
    db: openDatabase(config.dbPath, { readonly: true }),
    data: openDataStore(config.dataDbPath),
    booksRoot: root,
    citekeyPreset: "author-year-word",
    vocabulary: Vocabulary.load(config.vocabularyPath),
  };
});

afterEach(() => {
  c.db.close();
  c.data.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const wait = async (r: JobRunner, id: number) => {
  for (let i = 0; i < 60; i++) {
    const j = r.get(id);
    if (j.status !== "running") return j;
    await new Promise(ok => setTimeout(ok, 10));
  }
  throw new Error("Timed out");
};

it("blocks exact file duplicates and offers add_format when a matched book lacks the uploaded format", () => {
  // 1. Exact duplicate of main:1's PDF
  const exact = stageUpload(c, config, "Same Copy.pdf", existingPdf, "me@example.com");
  expect(exact.exact_matches).toEqual([expect.objectContaining({ id: "main:1", matched_format: "PDF" })]);
  expect(exact.blockers[0]).toContain("Identical file is already in Calibre: main:1");
  expect(exact.suggested_action).toBe("skip");
  expect(exact.allowed_actions).toEqual(["skip"]);
  expect(() => uploadBatchPlan(c, config, [{ id: exact.id, sha256: exact.sha256, action: "add_book" }])).toThrow(/Identical file/);

  // 2. An EPUB of the same book (matching by ISBN-10 and title/author, even with "Lovelace, Ada" author order): main:1 only has PDF, so add_format is suggested!
  const epubForMain1 = makeRichEpub({ title: "The Same Book", author: "Lovelace, Ada", year: "2021", isbn: "0-306-40615-2" });
  const addFmt = stageUpload(c, config, "The Same Book.epub", epubForMain1, "me@example.com");
  expect(addFmt.extracted.authors).toEqual(["Ada Lovelace"]);
  expect(addFmt.exact_matches).toEqual([]);
  expect(addFmt.matches).toHaveLength(1);
  expect(addFmt.matches[0]).toMatchObject({
    book: expect.objectContaining({ id: "main:1" }),
    evidence: expect.arrayContaining(["Matching identifier", "Matching title and authors"]),
    missing_formats: ["EPUB"],
    can_add_format: true,
  });
  expect(addFmt.suggested_action).toBe("add_format");
  expect(addFmt.suggested_target).toBe("main:1");
  expect(addFmt.allowed_actions).toEqual(["skip", "add_format", "add_book"]);

  // 3. Another EPUB matching main:2 (which already has EPUB): intercepts as skip, disables add_format, allows add_book override
  const anotherEpubForMain2 = makeRichEpub({ title: "Unique Existing", author: "Grace Hopper", year: "2022", text: "Second edition text." });
  const sameFmt = stageUpload(c, config, "Unique Existing 2nd Ed.epub", anotherEpubForMain2, "me@example.com");
  expect(sameFmt.matches).toHaveLength(1);
  expect(sameFmt.matches[0]).toMatchObject({
    book: expect.objectContaining({ id: "main:2" }),
    can_add_format: false,
    conflicting_formats: ["EPUB"],
    edition_warning: "Publication years differ; these may be different editions.",
  });
  expect(sameFmt.suggested_action).toBe("skip");
  expect(sameFmt.allowed_actions).toEqual(["skip", "add_book"]);
  expect(() => uploadBatchPlan(c, config, [{ id: sameFmt.id, sha256: sameFmt.sha256, action: "add_format", target_book_id: "main:2" }])).toThrow(/already has EPUB/);
});

it("extracts MOBI EXTH metadata, sniffs DRM and print-replica KFX, and validates draft edits", () => {
  const mobi = makeMobiBuffer({ title: "The Same Book", author: "Ada Lovelace", isbn: "9780306406157", asin: "B00TEST123", year: "2021" });
  const stagedMobi = stageUpload(c, config, "book.mobi", mobi);
  expect(stagedMobi.extracted).toMatchObject({
    title: "The Same Book",
    authors: ["Ada Lovelace"],
    year: 2021,
    identifiers: { isbn: "9780306406157", asin: "B00TEST123" },
    metadata_source: "embedded",
  });
  expect(stagedMobi.target_formats).toEqual(["MOBI", "EPUB"]);
  expect(stagedMobi.converts_to).toBe("EPUB");
  // Because main:1 has only PDF, uploading a MOBI (which converts to EPUB) offers add_format to main:1!
  expect(stagedMobi.suggested_action).toBe("add_format");
  expect(stagedMobi.suggested_target).toBe("main:1");

  // Encrypted MOBI and DRMION KFX are blocked immediately
  const lockedMobi = stageUpload(c, config, "locked.azw3", makeMobiBuffer({ title: "Locked", encryption: 2 }));
  expect(lockedMobi.blockers[0]).toMatch(/DRM-encrypted/);
  expect(lockedMobi.allowed_actions).toEqual(["skip"]);

  const drmion = Buffer.concat([Buffer.from([0xea]), Buffer.from("DRMION"), Buffer.from([0xee]), Buffer.alloc(32)]);
  const lockedKfx = stageUpload(c, config, "locked.kfx", drmion);
  expect(lockedKfx.blockers[0]).toMatch(/DRM-encrypted/);

  // Encrypted .kfx-zip containing a DRMION member is also blocked at staging
  const lockedKfxZip = Buffer.from(zipSync({ "book.kfx": new Uint8Array(drmion) }));
  const stagedKfxZip = stageUpload(c, config, "locked.kfx-zip", lockedKfxZip);
  expect(stagedKfxZip.blockers[0]).toMatch(/DRM-encrypted \(KFX DRMION\)/);
  expect(stagedKfxZip.allowed_actions).toEqual(["skip"]);

  // Re-staging identical bytes under a different supported extension moves the payload to the new extension
  const restaged = stageUpload(c, config, "locked-renamed.azw", drmion);
  expect(restaged.id).toBe(lockedKfx.id);
  expect(restaged.ext).toBe("azw");
  expect(fs.existsSync(path.join(uploadDir(config), `${restaged.id}.kfx`))).toBe(false);
  expect(fs.existsSync(path.join(uploadDir(config), `${restaged.id}.azw`))).toBe(true);
  expect(listStagedUploads(c, config).items.some(i => i.id === restaged.id && i.ext === "azw")).toBe(true);

  // Bounded zip decompression rejects zip bombs / excessive uncompressed size or entry counts before expanding
  const bombEntry = new Uint8Array(2 * 1024 * 1024); // 2 MB of zeroes compresses to ~2 KB (>200x ratio)
  const ratioZip = zipSync({ "META-INF/container.xml": bombEntry });
  expect(() => unzipBounded(ratioZip)).toThrow(/compression ratio exceeds safety limit/);
  expect(() => unzipBounded(new Uint8Array(existingEpub), { maxTotalBytes: 10 })).toThrow(/uncompressed size exceeds/);
  expect(() => unzipBounded(new Uint8Array(existingEpub), { maxEntries: 1 })).toThrow(/more than 1 entries/);
  // Publishers and Calibre store META-INF/ and OEBPS/ as deflated empty directories. Those entries are readable.
  const deflatedDir = deflatedDirectoryZip();
  expect(unzipBounded(deflatedDir)["META-INF/"]).toEqual(new Uint8Array());
  expect(epubProfile(deflatedDir).words).toBeGreaterThan(0);
  const bombEpub = stageUpload(c, config, "bomb.epub", Buffer.from(ratioZip));
  expect(bombEpub.blockers[0]).toMatch(/compression ratio exceeds safety limit/);

  // Print-replica KFX targets PDF
  const replicaKfx = Buffer.from("CONT\x02\x00yj_textbook yj_fixed_layout %PDF-1.4", "latin1");
  const stagedReplica = stageUpload(c, config, "New Textbook - Jane Doe (2024).kfx", replicaKfx);
  expect(stagedReplica.target_formats).toEqual(["KFX", "PDF"]);
  expect(stagedReplica.primary_format).toBe("PDF");
  expect(stagedReplica.extracted).toMatchObject({ title: "New Textbook", authors: ["Jane Doe"], year: 2024, metadata_source: "filename" });

  // Draft updates and citekey preview
  const updated = updateStagedUpload(c, config, stagedReplica.id, {
    title: "Advanced Systems",
    authors: ["Jane Doe", "John Smith"],
    year: 2025,
    tags: ["trivia"],
    action: "add_book",
  });
  expect(updated.draft).toMatchObject({
    title: "Advanced Systems",
    authors: ["Jane Doe", "John Smith"],
    year: 2025,
    tags: ["trivia"],
    action: "add_book",
  });
  expect(updated.proposed_citekey).toMatchObject({ key: "doe2025advanced", blockers: [], provisional: true });
  expect(() => updateStagedUpload(c, config, stagedReplica.id, { authors: ["Jane & John"] })).toThrow(/reserved & separator/);
  expect(() => updateStagedUpload(c, config, stagedReplica.id, { year: 999 })).toThrow(/1001 to 9999/);

  // Editing title/authors to match an existing book automatically switches the default action to add_format
  // unless the user explicitly clicked the action radio button.
  const unmatched = stageUpload(c, config, "Misnamed.epub", makeRichEpub({ title: "Temporary Title", author: "Ada Lovelace", year: "2021" }));
  expect(unmatched.draft.action).toBe("add_book");
  const afterTitleEdit = updateStagedUpload(c, config, unmatched.id, { title: "The Same Book" });
  expect(afterTitleEdit.suggested_action).toBe("add_format");
  expect(afterTitleEdit.draft.action).toBe("add_format");
  expect(afterTitleEdit.draft.target_book_id).toBe("main:1");

  removeStagedUpload(config, lockedMobi.id);
  expect(listStagedUploads(c, config).items.some(i => i.id === lockedMobi.id)).toBe(false);
  clearStagedUploads(config);
  expect(listStagedUploads(c, config).items).toEqual([]);
});

it("previews and applies uploads through JobRunner, recording changes, deduplicating refresh logs, and removing applied staged files", async () => {
  const newEpub = makeRichEpub({ title: "Brand New Work", author: "Alan Turing", year: "2023" });
  const formatEpub = makeRichEpub({ title: "The Same Book", author: "Ada Lovelace", year: "2021" });
  const sNew = stageUpload(c, config, "Brand New Work.epub", newEpub, "me@example.com");
  const sFmt = stageUpload(c, config, "The Same Book.epub", formatEpub, "me@example.com");
  await profilesSettled();

  let refreshes = 0;
  const commands: JobCommands = {
    refresh: async () => { refreshes++; },
    calibre: async (command, stdin, log) => {
      const payload = JSON.parse(stdin!);
      expect(payload.items[0].data_base64).toBeTruthy();
      if (command === "upload-preview") {
        for (const it of payload.items) {
          const { data_base64: _d, ...planClean } = it;
          log("@@change " + JSON.stringify({
            calibre_id: it.target?.id ?? 0,
            uuid: it.target?.uuid ?? null,
            title: it.title,
            upload_review: {
              plan: { ...planClean, reviewed: "fp-" + it.id },
              action: it.action,
              filename: it.filename,
              source_format: it.format,
              convert_to: it.converts_to,
              add_formats: it.target_formats,
              target: it.target,
              blockers: [],
            },
          }) + "\n");
        }
      } else {
        expect(c.writesPaused).toContain("Book upload is running");
        log("@@change " + JSON.stringify({
          calibre_id: 3,
          uuid: "uuid-3",
          title: "Brand New Work",
          added: ["trivia"],
          upload_applied: { id: sNew.id, action: "add_book", formats: ["EPUB"], backup: "saved.db" },
        }) + "\n");
        log("@@change " + JSON.stringify({
          calibre_id: 1,
          uuid: "uuid-1",
          title: "The Same Book",
          added_format: "epub",
          source_format: "epub",
          upload_applied: { id: sFmt.id, action: "add_format", formats: ["EPUB"], backup: "saved.db" },
        }) + "\n");
      }
    },
  };
  const r = new JobRunner(c, config, commands);
  const previewId = r.start("upload", "preview", {
    upload: [
      { id: sNew.id, sha256: sNew.sha256, action: "add_book", title: "Brand New Work", authors: ["Alan Turing"], year: 2023, tags: ["trivia"] },
      { id: sFmt.id, sha256: sFmt.sha256, action: "add_format", target_book_id: "main:1" },
    ],
  }, "me@example.com");
  const preview = await wait(r, previewId);
  expect(preview.status).toBe("succeeded");
  // Ensure data.db params do not store the raw base64 file bytes
  expect(JSON.stringify(preview.params)).not.toContain("data_base64");

  const apply = await wait(r, r.start("upload", "apply", { previewOf: preview.id }, "me@example.com"));
  expect(apply.status).toBe("succeeded");
  expect(refreshes).toBe(1);
  // Applied staged files are automatically cleaned up
  expect(listStagedUploads(c, config).items).toEqual([]);

  const changes = c.data.prepare("SELECT kind, book_id, detail FROM changes WHERE job_id = ? ORDER BY id").all(apply.id);
  expect(changes).toEqual([
    { kind: "tag_added", book_id: "main:3", detail: "trivia" },
    { kind: "book_added", book_id: "main:3", detail: "epub" },
    { kind: "format_added", book_id: "main:1", detail: "epub → epub" },
  ]);

  // Follow-up refresh sees main:3 as book_added and main:1 as book_reextracted; notYetLogged deduplicates both!
  const remaining = notYetLogged(c.data, [
    { kind: "book_added", source: "calibre", book_id: "main:3", detail: "epub" },
    { kind: "book_reextracted", source: "calibre", book_id: "main:1", detail: "pdf → epub" },
  ]);
  expect(remaining).toEqual([]);
});

it("executes tools/calibre-upload.py for preview and apply, converting MOBI to EPUB and checking live duplicates", () => {
  // Set up a mock calibre module and conversion binaries to test calibre-upload.py directly.
  const pyRoot = path.join(root, "py");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "ebook-convert"), `#!/bin/sh\ncp "${path.join(root, "seed.epub")}" "$2"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(root, "seed.epub"), existingEpub);

  for (const dir of ["calibre", "calibre/db", "calibre/customize", "calibre/ebooks", "calibre/ebooks/metadata", "calibre/ebooks/metadata/book", "calibre/utils"]) {
    fs.mkdirSync(path.join(pyRoot, dir), { recursive: true });
    fs.writeFileSync(path.join(pyRoot, dir, "__init__.py"), "");
  }
  fs.writeFileSync(path.join(pyRoot, "calibre/utils/date.py"), "UNDEFINED_DATE = None\n");
  fs.writeFileSync(path.join(pyRoot, "calibre/ebooks/metadata/__init__.py"), "def title_sort(t, lang=None): return t\n");
  fs.writeFileSync(path.join(pyRoot, "calibre/ebooks/metadata/book/base.py"), `class Metadata:
 def __init__(self, title, authors):
  self.title = title; self.authors = list(authors); self.tags = []; self.pubdate = None; self.identifiers = {}
 def set_identifiers(self, d): self.identifiers = dict(d)
`);
  fs.writeFileSync(path.join(pyRoot, "calibre/customize/ui.py"), "def run_plugins_on_import(path): return path\n");
  fs.writeFileSync(path.join(pyRoot, "calibre/db/legacy.py"), `from contextlib import nullcontext
from types import SimpleNamespace
import pathlib, shutil

class LibraryDatabase:
 def __init__(self, library):
  self.lib = pathlib.Path(library)
  self.new_api = self
  self.write_lock = nullcontext()
  self.books = {
   1: {'uuid': 'uuid-1', 'title': 'The Same Book', 'authors': ['Ada Lovelace'], 'path': 'Ada Lovelace/The Same Book (1)',
       'formats': {'PDF': 'Ada Lovelace/The Same Book (1)/The Same Book - Ada Lovelace.pdf'}},
  }
  self.next_id = 10
 def close(self): pass
 def all_book_ids(self): return list(self.books.keys())
 def has_id(self, book_id): return book_id in self.books
 def get_metadata(self, book_id):
  b = self.books[book_id]
  return SimpleNamespace(uuid=b['uuid'], title=b['title'], authors=b['authors'], identifiers=b.get('identifiers', {'isbn': '978-0-306-40615-7'}))
 def field_for(self, field, book_id):
  return self.books[book_id]['path'] if field == 'path' else self.books[book_id]['uuid']
 def formats(self, book_id): return list(self.books[book_id]['formats'].keys())
 def format_abspath(self, book_id, fmt): return str(self.lib / self.books[book_id]['formats'][fmt.upper()])
 def author_sort_from_authors(self, authors): return '; '.join(authors)
 def create_book_entry(self, mi):
  bid = self.next_id; self.next_id += 1
  rel = f'New/{mi.title} ({bid})'
  (self.lib / rel).mkdir(parents=True, exist_ok=True)
  self.books[bid] = {'uuid': f'uuid-{bid}', 'title': mi.title, 'authors': mi.authors, 'path': rel, 'formats': {}}
  return bid
 def add_format(self, book_id, fmt, src, replace=False, run_hooks=False):
  if self.books[book_id]['title'] == 'Fail Add Format':
   return False
  if book_id == 1 and fmt.upper() == 'EPUB' and (self.lib / 'fail_second_format').exists():
   return False
  rel = f"{self.books[book_id]['path']}/book.{fmt.lower()}"
  dst = self.lib / rel
  if (self.lib / 'disk_full').exists():
   dst.write_bytes(b'part')
   raise OSError(28, 'No space left on device')
  shutil.copy2(src, dst)
  self.books[book_id]['formats'][fmt.upper()] = rel
  return True
 def remove_formats(self, fmt_map):
  for bid, fmts in fmt_map.items():
   for f in fmts:
    rel = self.books[bid]['formats'].pop(f.upper(), None)
    if rel:
     (self.lib / rel).unlink(missing_ok=True)
   with (self.lib / 'removed_formats.log').open('a') as out:
    out.write(f"{bid}:{','.join(f.upper() for f in fmts)}\\n")
 def remove_books(self, ids, permanent=False):
  for bid in ids:
   b = self.books.pop(bid, None)
   if b:
    shutil.rmtree(self.lib / b['path'], ignore_errors=True)
  with (self.lib / 'removed.log').open('a') as f:
   f.write(','.join(str(i) for i in ids) + f':permanent={permanent}\\n')
 def set_cover(self, data): pass
 def dump_metadata(self, ids): pass
`);

  const script = path.resolve("tools/calibre-upload.py");
  const libDir = path.join(root, "main");
  const runPy = (input: string, apply = false) =>
    spawnSync("python3", ["-B", script, libDir, ...(apply ? ["--apply"] : [])], {
      input,
      encoding: "utf8",
      env: { ...process.env, PYTHONPATH: pyRoot, CALIBRE_BIN: binDir },
    });

  // 1. Invalid JSON / plan fails concisely without traceback, including path traversal ids
  const bad = runPy('{"items":[]}');
  expect(bad.status).toBe(1);
  expect(bad.stderr.trim()).toBe("Select at least one file to upload.");
  expect(bad.stderr).not.toContain("Traceback");

  const traversal = runPy(JSON.stringify({
    library: "main",
    items: [{
      id: "../../outside", filename: "test.epub", ext: "epub", format: "EPUB",
      target_formats: ["EPUB"], primary_format: "EPUB", converts_to: null,
      sha256: "a".repeat(64), size: 10, action: "add_book", target: null,
      title: "Test", authors: ["Author"], year: 2020, tags: [], known_matches: [], data_base64: "dGVzdA==",
    }],
  }));
  expect(traversal.status).toBe(1);
  expect(traversal.stderr.trim()).toBe("Invalid upload file identity.");

  // 2. Preview adding a MOBI as a new book and an EPUB as a format on book 1
  const mobiBytes = makeMobiBuffer({ title: "Fresh Mobi", author: "Donald Knuth", year: "2020" });
  const epubBytes = makeRichEpub({ title: "The Same Book", author: "Ada Lovelace", year: "2021" });
  const plan = {
    library: "main",
    items: [
      {
        id: "u1", filename: "Fresh Mobi.mobi", ext: "mobi", format: "MOBI",
        target_formats: ["MOBI", "EPUB"], primary_format: "EPUB", converts_to: "EPUB",
        sha256: createHash("sha256").update(mobiBytes).digest("hex"), size: mobiBytes.length,
        action: "add_book", target: null, title: "Fresh Mobi", authors: ["Donald Knuth"], year: 2020, tags: ["trivia"],
        known_matches: [], data_base64: mobiBytes.toString("base64"),
      },
      {
        id: "u2", filename: "Same.epub", ext: "epub", format: "EPUB",
        target_formats: ["EPUB"], primary_format: "EPUB", converts_to: null,
        sha256: createHash("sha256").update(epubBytes).digest("hex"), size: epubBytes.length,
        action: "add_format", target: { id: 1, uuid: "uuid-1", title: "The Same Book" },
        title: "The Same Book", authors: ["Ada Lovelace"], year: 2021, tags: [],
        known_matches: [], data_base64: epubBytes.toString("base64"),
      },
    ],
  };

  const prev = runPy(JSON.stringify(plan), false);
  expect(prev.status, prev.stderr).toBe(0);
  const prevItems = prev.stdout.split("\n").filter(l => l.startsWith("@@change ")).map(l => JSON.parse(l.slice(9)));
  expect(prevItems).toHaveLength(2);
  expect(prevItems[0].upload_review).toMatchObject({
    action: "add_book",
    source_format: "MOBI",
    convert_to: "EPUB",
    add_formats: ["MOBI", "EPUB"],
    blockers: [],
  });
  expect(prevItems[1].upload_review).toMatchObject({
    action: "add_format",
    source_format: "EPUB",
    add_formats: ["EPUB"],
    blockers: [],
  });

  // 3. Apply the reviewed plan
  fs.writeFileSync(path.join(libDir, "Ada Lovelace/The Same Book (1)/metadata.opf"), "<package/>");
  const applyPlan = {
    library: "main",
    items: prevItems.map((it, idx) => ({ ...it.upload_review.plan, data_base64: plan.items[idx].data_base64 })),
  };
  const applied = runPy(JSON.stringify(applyPlan), true);
  expect(applied.status, applied.stderr).toBe(0);
  const appliedItems = applied.stdout.split("\n").filter(l => l.startsWith("@@change ")).map(l => JSON.parse(l.slice(9)));
  expect(appliedItems).toHaveLength(2);
  expect(appliedItems[0]).toMatchObject({
    calibre_id: 10,
    title: "Fresh Mobi",
    added: ["trivia"],
    upload_applied: { id: "u1", action: "add_book", formats: ["MOBI", "EPUB"] },
  });
  expect(appliedItems[1]).toMatchObject({
    calibre_id: 1,
    title: "The Same Book",
    added_format: "epub",
    upload_applied: { id: "u2", action: "add_format", formats: ["EPUB"] },
  });
  expect(fs.readdirSync(libDir).some(f => f.startsWith("metadata.db.before-upload-"))).toBe(true);
  // Adding a format saves the book's metadata.opf, never a copy of its book files.
  const uploadFiles = path.join(libDir, fs.readdirSync(libDir).find(f => /^metadata\.db\.before-upload-.*\.files$/.test(f))!);
  expect(fs.readdirSync(path.join(uploadFiles, "1"))).toEqual(["metadata.opf"]);

  // 4. Live identifier match (ISBN-10 matching book 1's ISBN-13 with different title/author) blocks unreviewed add_book, unless in known_matches
  const idMatchPlan = {
    library: "main",
    items: [{
      id: "u3", filename: "Different Title.epub", ext: "epub", format: "EPUB",
      target_formats: ["EPUB"], primary_format: "EPUB", converts_to: null,
      sha256: createHash("sha256").update(epubBytes).digest("hex"), size: epubBytes.length,
      action: "add_book", target: null, title: "Edited Title", authors: ["Edited Author"], year: 2021, tags: [],
      identifiers: { isbn: "0306406152" }, known_matches: [], data_base64: epubBytes.toString("base64"),
    }],
  };
  const idBlocked = JSON.parse(runPy(JSON.stringify(idMatchPlan), false).stdout.trim().slice(9));
  expect(idBlocked.upload_review.blockers).toEqual([
    "Matches Calibre book 1 (The Same Book) in the live library. Refresh Corpus and review the match first.",
  ]);
  const idReviewedPlan = {
    library: "main",
    items: [{ ...idMatchPlan.items[0], known_matches: [{ id: 1, uuid: "uuid-1" }] }],
  };
  const idAllowed = JSON.parse(runPy(JSON.stringify(idReviewedPlan), false).stdout.trim().slice(9));
  expect(idAllowed.upload_review.blockers).toEqual([]);

  // 5. Rollback of create_book_entry when add_format fails during apply
  const failPlan = {
    library: "main",
    items: [{
      id: "u4", filename: "Fail.epub", ext: "epub", format: "EPUB",
      target_formats: ["EPUB"], primary_format: "EPUB", converts_to: null,
      sha256: createHash("sha256").update(epubBytes).digest("hex"), size: epubBytes.length,
      action: "add_book", target: null, title: "Fail Add Format", authors: ["Author"], year: 2021, tags: [],
      known_matches: [], data_base64: epubBytes.toString("base64"),
    }],
  };
  const failPrev = JSON.parse(runPy(JSON.stringify(failPlan), false).stdout.trim().slice(9));
  const failApply = runPy(JSON.stringify({
    library: "main",
    items: [{ ...failPrev.upload_review.plan, data_base64: failPlan.items[0].data_base64 }],
  }), true);
  expect(failApply.status).toBe(1);
  expect(failApply.stderr).toContain("Could not add EPUB to new book 10.");
  expect(fs.readFileSync(path.join(libDir, "removed.log"), "utf8").trim()).toBe("10:permanent=True");
  expect(fs.existsSync(path.join(libDir, "New", "Fail Add Format (10)"))).toBe(false);

  // 6. Rollback of partial add_format when MOBI succeeds on book 1 but converted EPUB fails
  fs.writeFileSync(path.join(libDir, "fail_second_format"), "1");
  const partialFmtPlan = {
    library: "main",
    items: [{
      id: "u5", filename: "Same.mobi", ext: "mobi", format: "MOBI",
      target_formats: ["MOBI", "EPUB"], primary_format: "EPUB", converts_to: "EPUB",
      sha256: createHash("sha256").update(mobiBytes).digest("hex"), size: mobiBytes.length,
      action: "add_format", target: { id: 1, uuid: "uuid-1", title: "The Same Book" },
      title: "The Same Book", authors: ["Ada Lovelace"], year: 2021, tags: [],
      known_matches: [], data_base64: mobiBytes.toString("base64"),
    }],
  };
  const partialPrev = JSON.parse(runPy(JSON.stringify(partialFmtPlan), false).stdout.trim().slice(9));
  const partialApply = runPy(JSON.stringify({
    library: "main",
    items: [{ ...partialPrev.upload_review.plan, data_base64: partialFmtPlan.items[0].data_base64 }],
  }), true);
  expect(partialApply.status).toBe(1);
  expect(partialApply.stderr).toContain("Could not add format EPUB to book 1.");
  expect(fs.readFileSync(path.join(libDir, "removed_formats.log"), "utf8").trim()).toBe("1:MOBI");
  expect(fs.existsSync(path.join(libDir, "Ada Lovelace/The Same Book (1)/book.mobi"))).toBe(false);

  // 7. A disk that fills part-way through a format leaves no part-written file, and the book's own files alone
  const bookDir = path.join(libDir, "Ada Lovelace/The Same Book (1)");
  fs.rmSync(path.join(libDir, "fail_second_format"));
  fs.rmSync(path.join(bookDir, "book.epub"), { force: true });
  fs.writeFileSync(path.join(libDir, "disk_full"), "1");
  const before = fs.readdirSync(bookDir).sort();
  const fullPrev = runPy(JSON.stringify({ library: "main", items: [plan.items[1]] }), false);
  const fullPlan = JSON.parse(fullPrev.stdout.trim().slice(9)).upload_review.plan;
  const full = runPy(JSON.stringify({ library: "main", items: [{ ...fullPlan, data_base64: plan.items[1].data_base64 }] }), true);
  expect(full.status).toBe(1);
  expect(full.stderr).toContain("No space left on device");
  expect(fs.readdirSync(bookDir).sort()).toEqual(before);
});

it("reports how far a preview selection is over the 250 MB limit", () => {
  expect(batchLimitError(260 * 1024 * 1024)).toBe(
    "Selected files are 260.0 MB, 10.0 MB over the 250.0 MB preview limit. Uncheck about 10.0 MB, then preview again.",
  );
});

it("renders the upload page script and keeps unmatched uploads ready immediately even with PDF workers active", async () => {
  const scripts = [...UPLOAD_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  expect(scripts).toHaveLength(2);
  expect(() => new Function(scripts.join("\n;\n"))).not.toThrow();

  usePdfWorkers();
  const unmatchedPdf = makePdf({ pages: [["Completely unrelated brand new upload", "Copyright 2024 by Someone Else"]] });
  const staged = stageUpload(c, config, "Unrelated New Upload.pdf", unmatchedPdf, "me@example.com");
  expect(staged.matches).toEqual([]);
  expect(staged.contents_pending).toEqual([]);
  expect(staged.draft.action).toBe("add_book");
});

it("reads no authors or year from a chapter when an EPUB has no front matter", () => {
  const headings = ["General Chemistry", "Key Points", "Describing Atoms", "Electron Energy Levels", "Potential Energy", "Chemical Bonds", "Covalent Bonds", "Ionic Bonds"];
  const filler = "Atoms bond to one another by sharing or transferring electrons between their outer shells. ".repeat(12);
  const body = headings.map((h, i) => `<h2>${h}</h2><p>${filler}</p>${i === 2 ? "<p>The nuclear model was published in 1911 by Ernest Rutherford.</p><p>Robert Hooke</p>" : ""}`).join("");
  const epub = makeEpub("Human Physiology", [{ title: "General Chemistry", paragraphs: [], body }]);
  const meta = extractUploadMetadata(epub, "epub", "Human Physiology.epub", null);
  expect(meta.title).toBe("Human Physiology");
  expect(meta.authors).toEqual([]);
  expect(meta.year).toBeNull();
});

it("still reads a short title page and copyright page from an EPUB without a creator", () => {
  const epub = makeEpub("A Short Book", [
    { title: "Title Page", paragraphs: [], body: "<h1>A Short Book</h1><p>Ada Lovelace</p>" },
    { title: "Copyright", paragraphs: ["Copyright © 2019 by Ada Lovelace. All rights reserved."] },
    { title: "One", paragraphs: ["Text of the first chapter."] },
  ]);
  const meta = extractUploadMetadata(epub, "epub", "A Short Book.epub", null);
  expect(meta.authors).toEqual(["Ada Lovelace"]);
  expect(meta.year).toBe(2019);
});

/** A publisher's EPUB with its ISBN only in the OPF and a last page advertising other books, as Pragmatic Bookshelf's are. */
function makeAdvertisingEpub(title: string, isbn: string, lastPage: string): Buffer {
  const spine = ["cover", "c1", "c2", "c3", "c4", "c5", "c6", "ads"];
  const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier>urn:isbn:${isbn}</dc:identifier><dc:title>${title}</dc:title><dc:creator>Pat Author</dc:creator><dc:publisher>A Press</dc:publisher></metadata>
<manifest>${spine.map(id => `<item id="${id}" href="${id}.xhtml" media-type="application/xhtml+xml"/>`).join("")}</manifest>
<spine>${spine.map(id => `<itemref idref="${id}"/>`).join("")}</spine></package>`;
  const xhtml = (body: string) => strToU8(`<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body>${body}</body></html>`);
  return Buffer.from(zipSync({
    "mimetype": strToU8("application/epub+zip"),
    "META-INF/container.xml": strToU8('<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
    "OEBPS/content.opf": strToU8(opf),
    ...Object.fromEntries(spine.map(id => [`OEBPS/${id}.xhtml`, xhtml(id === "ads" ? lastPage : `<p>${title}, part ${id}.</p>`)])),
  }));
}

it("doesn't take the ISBNs a publisher's adverts print for the book's own", () => {
  const ads = (isbns: string[]) => isbns.map(i => `<p>Another Book by Someone (234 pages) ISBN: ${i} $45.95</p>`).join("");
  // The upload advertises main:1's ISBN, and main:2's printed ISBNs are adverts naming the upload's.
  const upload = makeAdvertisingEpub("Genetic Things", "9781680506204", ads(["9780306406157", "9781680502725", "9781680502398"]));
  const db = openDatabase(config.dbPath);
  db.prepare("UPDATE books SET printed_isbns = ? WHERE id = 'main:2'").run(JSON.stringify([
    { isbn: "9781680506204", isbn13: "9781680506204", format: null, page: 40, position: "back", page_label: null, context: "(234 pages) ISBN: 9781680506204 $45.95" },
  ]));
  db.close();
  const staged = stageUpload(c, config, "Genetic Things.epub", upload);
  expect(staged.extracted.identifiers).toEqual({ isbn: "9781680506204" });
  expect(staged.extracted.printed_isbns).toEqual([]);
  expect(staged.matches).toEqual([]);

  // A second publisher EPUB advertising the first is not the same book either.
  const second = stageUpload(c, config, "Other Things.epub", makeAdvertisingEpub("Other Things", "9781680502992", ads(["9781680506204"])));
  expect(second.staged_matches).toEqual([]);

  // An ebook that puts its copyright page last still matches by the ISBN printed there.
  const copyrightLast = stageUpload(c, config, "Same Book Again.epub", makeAdvertisingEpub("Same Book Again", "9781402894626", "<p>Copyright 2021. eBook ISBN 978-0-306-40615-7</p>"));
  expect(copyrightLast.extracted.printed_isbns).toEqual(["9780306406157"]);
  expect(copyrightLast.matches.map((m: { book: { id: string } }) => m.book.id)).toEqual(["main:1"]);
});

it("doesn't match a book by a shared ISBN when its title and authors are unrelated", () => {
  // main:1 is "The Same Book" by Ada Lovelace, ISBN 9780306406157.
  const wrong = stageUpload(c, config, "Gardening.epub", makeRichEpub({ title: "Gardening Basics", author: "Bob Grower", isbn: "9780306406157" }));
  expect(wrong.matches).toEqual([]);
  expect(wrong.suggested_action).toBe("add_book");
  expect(wrong.content_notes[0]).toContain("main:1 (The Same Book, Ada Lovelace) has this file's ISBN 9780306406157");
  // A retitled edition keeps its author, and still matches.
  const retitled = stageUpload(c, config, "Retitled.epub", makeRichEpub({ title: "Collected Thoughts", author: "Ada Lovelace", isbn: "9780306406157" }));
  expect(retitled.matches.map((m: { book: { id: string }; evidence: string[] }) => [m.book.id, m.evidence])).toEqual([["main:1", ["Matching identifier"]]]);
  // Two staged files sharing an ISBN under unrelated titles aren't paired either.
  const other = stageUpload(c, config, "Knitting.epub", makeRichEpub({ title: "Knitting Patterns", author: "Cy Knitter", isbn: "9780306406157" }));
  expect(other.staged_matches).toEqual([]);
});

it("passes books it didn't count as matches to the Calibre script as reviewed, so applying isn't blocked", () => {
  const wrong = stageUpload(c, config, "Gardening.epub", makeRichEpub({ title: "Gardening Basics", author: "Bob Grower", isbn: "9780306406157" }));
  expect(wrong.unrelated_matches.map((m: { id: string }) => m.id)).toEqual(["main:1"]);
  const [item] = uploadBatchPlan(c, config, [{ id: wrong.id, sha256: wrong.sha256, action: "add_book" }]).items;
  expect(item.known_matches).toEqual([{ id: 1, uuid: expect.any(String) }]);
});

it("reads a DOI however it's written, and matches a book by it", () => {
  const key = ["identifier", "doi", "10.1000/abc-1"];
  expect(identifierKey("doi", "10.1000/ABC-1")).toEqual(key);
  expect(identifierKey("uri", "https://doi.org/10.1000/abc-1")).toEqual(key);
  expect(identifierKey("", "doi:10.1000/abc-1")).toEqual(key);
  expect(identifierKey("", "urn:doi:10.1000/abc-1")).toEqual(key);
  // A bare 10.… value is a DOI only where the type says so.
  expect(identifierKey("isbn", "10.1000/abc-1")?.[1]).toBe("isbn");
  expect(identifierKey("doi", "not a doi")).toBeNull();

  const db = new Database(path.join(root, "main/metadata.db"));
  db.prepare("INSERT INTO identifiers(book,type,val) VALUES(?,?,?)").run(2, "doi", "10.1000/ABC-1");
  db.close();
  const epub = Buffer.from(zipSync({
    "mimetype": strToU8("application/epub+zip"),
    "META-INF/container.xml": strToU8('<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
    "content.opf": strToU8(`<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier>https://doi.org/10.1000/abc-1</dc:identifier><dc:title>Unique Existing</dc:title><dc:creator>Grace Hopper</dc:creator></metadata>
<manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`),
    "c1.xhtml": strToU8('<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>Text.</p></body></html>'),
  }));
  const staged = stageUpload(c, config, "Unique Existing (DOI).epub", epub);
  expect(staged.extracted.identifiers).toEqual({ doi: "10.1000/abc-1" });
  expect(staged.matches.find((m: { book: { id: string } }) => m.book.id === "main:2")?.evidence).toContain("Matching identifier");

  // The Calibre script, which checks the live library again before adding, reads DOIs the same way.
  const py = spawnSync("python3", ["-I", "-c", `import importlib.util, json, sys
s = importlib.util.spec_from_file_location("cu", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
print(json.dumps([m.identifier_key("doi", "10.1000/ABC-1"), m.identifier_key("uri", "https://doi.org/10.1000/abc-1"), m.identifier_key("isbn", "10.1000/abc-1")]))`,
    path.resolve("tools/calibre-upload.py")], { encoding: "utf8" });
  expect(JSON.parse(py.stdout)).toEqual([key, key, ["identifier", "isbn", "10.1000/abc1"]]);
});

it("reads a PDF's title page past a long series list, and fills in a staged draft's missing authors", () => {
  const series = Array.from({ length: 10 }, (_, i) => [`Another Lecture Number ${i + 1}`, "Pat Writer and Lee Author", "2015"]);
  const pdf = makePdf({ pages: [
    ["Signals Laboratory", "Third Edition"],
    ...series,
    ["Copyright 2020 by Morgan and Claypool", "Signals Laboratory, Third Edition", "Nasser Kehtarnavaz, Fatemeh Saki, and Arian Azarang"],
    ["Signals Laboratory", "Third Edition", "Nasser Kehtarnavaz, Fatemeh Saki, and Arian Azarang", "University of Texas at Dallas"],
    ["Chapter 1"],
  ] });
  const staged = stageUpload(c, config, "Signals Laboratory, Third Edition.pdf", pdf);
  expect(staged.draft.authors).toEqual(["Nasser Kehtarnavaz", "Fatemeh Saki", "Arian Azarang"]);
  expect(staged.draft.year).toBe(2020);

  // As an older release staged it: no authors or year. Reading it again fills them in, but never over a person's edits.
  const file = path.join(uploadDir(config), `${staged.id}.json`);
  const rec = JSON.parse(fs.readFileSync(file, "utf8"));
  Object.assign(rec.extracted, { authors: [], year: null });
  Object.assign(rec.draft, { authors: [], year: 2019 });
  delete rec.extracted.metadata_scan;
  fs.writeFileSync(file, JSON.stringify(rec));
  const [listed] = listStagedUploads(c, config).items;
  expect(listed.draft.authors).toEqual(["Nasser Kehtarnavaz", "Fatemeh Saki", "Arian Azarang"]);
  expect(listed.draft.year).toBe(2019);
  expect(listed.extracted.year).toBe(2020);
});

it("takes a publisher's download name for a guess: no ISBN, no capitals, and the printed title over it", () => {
  const pdf = makePdf({ pages: [["Deployment of Microsoft Azure", "Cloud Solutions"], ["Copyright 2018 Packt Publishing", "Authors: Florian Klaffenbach, Ritesh Modi"]] });
  const staged = stageUpload(c, config, "9781789954050-DEPLOYMENT_OF_MICROSOFT_AZURE_CLOUD_SOLUTIONS.pdf", pdf);
  expect(staged.draft.title).toBe("Deployment of Microsoft Azure Cloud Solutions");
  expect(staged.draft.authors).toEqual(["Florian Klaffenbach", "Ritesh Modi"]);
  // With nothing printed to go by, the name still loses its ISBN and capitals.
  const bare = extractUploadMetadata(makePdf({ pages: [["Chapter 1"]] }), "pdf", "9781789954050-THINKING_IN_CSS.pdf", null);
  // Title case can't know an acronym ("CSS"); the printed title, when there is one, puts it right.
  expect(bare.title).toBe("Thinking in Css");

  // Staged by an older release: the draft that still holds what was read then is read again; an edited one isn't.
  const file = path.join(uploadDir(config), `${staged.id}.json`);
  const rec = JSON.parse(fs.readFileSync(file, "utf8"));
  const old = { title: "9781789954050-DEPLOYMENT OF MICROSOFT AZURE CLOUD SOLUTIONS", authors: ["Florian Klaffenbach", "Apache Spark"] };
  Object.assign(rec.extracted, old, { metadata_scan: 2 });
  Object.assign(rec.draft, old, { authors: ["Florian Klaffenbach"] });
  fs.writeFileSync(file, JSON.stringify(rec));
  const [listed] = listStagedUploads(c, config).items.filter((i: { id: string }) => i.id === staged.id);
  expect(listed.draft.title).toBe("Deployment of Microsoft Azure Cloud Solutions");
  expect(listed.draft.authors).toEqual(["Florian Klaffenbach"]);
  expect(listed.extracted.authors).toEqual(["Florian Klaffenbach", "Ritesh Modi"]);
});

it("reads a staged file's ISBNs again when it was staged with its adverts' ones", () => {
  const upload = makeAdvertisingEpub("Genetic Things", "9781680506204", "<p>(234 pages) ISBN: 9780306406157 $45.95</p>");
  const staged = stageUpload(c, config, "Genetic Things.epub", upload);
  // As an older release recorded it.
  const file = path.join(uploadDir(config), `${staged.id}.json`);
  const rec = JSON.parse(fs.readFileSync(file, "utf8"));
  rec.extracted.printed_isbns = ["9780306406157"];
  delete rec.extracted.metadata_scan;
  fs.writeFileSync(file, JSON.stringify(rec));
  const [listed] = listStagedUploads(c, config).items;
  expect(listed.extracted.printed_isbns).toEqual([]);
  expect(listed.matches).toEqual([]);
});

it("flags two staged files of the same book and refuses to add both as new books", () => {
  const epub = makeRichEpub({ title: "Mystic River", author: "Dennis Lehane", year: "2009", isbn: "9780061238369", text: "The EPUB edition." });
  const other = makeRichEpub({ title: "Mystic River", author: "Dennis Lehane", year: "2006", isbn: "9780061238369", text: "A different copy." });
  const first = stageUpload(c, config, "Mystic River.epub", epub);
  const second = stageUpload(c, config, "Mystic River (copy).epub", other);
  expect(second.staged_matches).toEqual([
    { id: first.id, filename: "Mystic River.epub", format: "EPUB", target_formats: ["EPUB"], primary_format: "EPUB", evidence: ["Matching identifier", "Matching title and authors"], earlier: true },
  ]);
  expect(second.draft.action).toBe("skip");
  expect(second.allowed_actions).toContain("add_book");

  const listed = listStagedUploads(c, config).items;
  expect(listed.find(i => i.id === first.id)!.draft.action).toBe("add_book");
  expect(listed.find(i => i.id === first.id)!.staged_matches.map(m => m.earlier)).toEqual([false]);

  // Choosing both as new books in one preview is refused; one at a time is allowed.
  const both = [first, second].map(s => ({ id: s.id, sha256: s.sha256, action: "add_book" as const }));
  expect(() => uploadBatchPlan(c, config, both)).toThrow(/look like the same book/);
  expect(uploadBatchPlan(c, config, [both[0]]).items).toHaveLength(1);

  // A different book with the same title alone is not a match.
  const unrelated = stageUpload(c, config, "Mystic River Poems.epub", makeRichEpub({ title: "Mystic River", author: "Someone Else", year: "1990" }));
  expect(unrelated.staged_matches).toEqual([]);
  expect(unrelated.draft.action).toBe("add_book");
});

it("orders files staged in the same millisecond by when they were staged, not by their random ids", () => {
  vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
  try {
    const book = (text: string) => makeRichEpub({ title: "Mystic River", author: "Dennis Lehane", isbn: "9780061238369", text });
    const staged = ["one", "two", "three", "four", "five"].map((t) => stageUpload(c, config, `Mystic River ${t}.epub`, book(t)));
    const listed = listStagedUploads(c, config).items;
    expect(listed.map(i => i.id)).toEqual(staged.map(s => s.id));
    expect(listed.map(i => i.draft.action)).toEqual(["add_book", "skip", "skip", "skip", "skip"]);
  } finally {
    vi.useRealTimers();
  }
});

it("offers the waiting file of a pair as a new format once the first is in the library", () => {
  const epub = makeRichEpub({ title: "Mystic River", author: "Dennis Lehane", year: "2009", isbn: "9780061238369" });
  const pdf = makePdf({ pages: [["Mystic River", "Dennis Lehane", "ISBN 978-0-06-123836-9"]] });
  const first = stageUpload(c, config, "Mystic River.epub", epub);
  const second = stageUpload(c, config, "Mystic River.pdf", pdf);
  expect(second.staged_matches.map(m => [m.id, m.earlier])).toEqual([[first.id, true]]);
  expect(second.draft.action).toBe("skip");

  // The apply adds the EPUB as main:3 and removes it from staging; the follow-up refresh indexes it.
  fs.rmSync(path.join(root, "main"), { recursive: true, force: true });
  makeLibrary(root, "main", [
    { id: 1, title: "The Same Book", authors: ["Ada Lovelace"], pubdate: "2021-01-01", isbn: "9780306406157", files: { pdf: existingPdf } },
    { id: 2, title: "Unique Existing", authors: ["Grace Hopper"], pubdate: "2019-01-01", files: { epub: existingEpub } },
    { id: 3, title: "Mystic River", authors: ["Dennis Lehane"], pubdate: "2009-01-01", isbn: "9780061238369", files: { epub } },
  ]);
  removeStagedUpload(config, first.id, { applied: true });
  c.db.close();
  const db = openDatabase(config.dbPath);
  scanLibraries(config, db);
  db.close();
  c.db = openDatabase(config.dbPath, { readonly: true });

  const waiting = listStagedUploads(c, config).items.find(i => i.id === second.id)!;
  expect(waiting.staged_matches).toEqual([]);
  expect(waiting.returns_to_intake).toBe(true);
  expect(waiting.suggested_action).toBe("add_format");
  expect(waiting.draft).toMatchObject({ action: "add_format", target_book_id: "main:3" });
});

it("leaves a waiting file to be skipped when its pair is still staged, or when Skip was chosen for it", () => {
  const book = (text: string) => makeRichEpub({ title: "Mystic River", author: "Dennis Lehane", isbn: "9780061238369", text });
  const first = stageUpload(c, config, "Mystic River.epub", book("one"));
  const second = stageUpload(c, config, "Mystic River 2.epub", book("two"));
  // Clearing while both are staged drops the pair: neither goes back.
  expect(listStagedUploads(c, config).items.find(i => i.id === second.id)!.returns_to_intake).toBe(false);
  removeStagedUpload(config, first.id, { applied: true });
  expect(listStagedUploads(c, config).items[0].returns_to_intake).toBe(true);
  // A Skip chosen on purpose stands.
  updateStagedUpload(c, config, second.id, { action: "skip" });
  expect(clearStagedUploads(config).returned).toEqual([]);
});

it("forgets the pair a file waited on when that file is removed rather than applied", () => {
  const book = (text: string) => makeRichEpub({ title: "Mystic River", author: "Dennis Lehane", text });
  // Removed with its Remove button: the pair never reached the library.
  const first = stageUpload(c, config, "Mystic River.epub", book("one"));
  const second = stageUpload(c, config, "Mystic River 2.epub", book("two"));
  expect(second.draft.action).toBe("skip");
  removeStagedUpload(config, first.id);
  const alone = listStagedUploads(c, config).items.find(i => i.id === second.id)!;
  expect(alone.returns_to_intake).toBe(false);
  expect(alone.draft.action).toBe("add_book");
  expect(clearStagedUploads(config).returned).toEqual([]);
});

it("judges unrelated books by title words and authors, and leaves authorless or mangled records alone", () => {
  const book = (title: string, ...authors: string[]) => ({ titles: [title], authors });
  expect(unrelatedBooks(book("Genetic Algorithms and Machine Learning for Programmers", "Frances Buontempo"), book("A Common-Sense Guide to AI Engineering", "Jay Wengrow"))).toBe(true);
  expect(unrelatedBooks(book("Genetic Algorithms and Machine Learning", "Frances Buontempo"), book("Genetic Algorithm Recipes", "Someone Else"))).toBe(false);
  expect(unrelatedBooks(book("Der Prozess", "Franz Kafka"), book("The Trial", "Kafka, Franz"))).toBe(false);
  expect(unrelatedBooks(book("Cafe Theory", "Ann Author"), book("Other"))).toBe(false);
  expect(unrelatedBooks(book("Cafe Theory", "Ann Author"), book("B0123_ebook.epub", "Bo Writer"))).toBe(false);
});
