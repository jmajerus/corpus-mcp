import Database from "better-sqlite3";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadConfig, type Config } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { openDataStore, queryChanges } from "../src/data.js";
import { latestHealthReport } from "../src/health.js";
import { assertRecordsRemovable, repairPlan, stageHealthFolder } from "../src/health-repair.js";
import { scanLibraries } from "../src/indexer.js";
import { JobRunner } from "../src/jobs.js";
import type { Corpus } from "../src/tools.js";
import { listStagedUploads } from "../src/upload.js";
import { Vocabulary } from "../src/vocabulary.js";
import { makeEpub, makeLibrary, makePdf, tempDir } from "./fixtures.js";

// Library health repairs: the plan worked out from the latest report (src/health-repair.ts), the job that previews
// and applies it, and tools/calibre-health-repair.py, which checks each repair again on the Calibre-Web host.

const check = new URL("../tools/calibre-health.py", import.meta.url).pathname;
const repair = new URL("../tools/calibre-health-repair.py", import.meta.url).pathname;
const pdf = makePdf({ pages: [["A synthetic book for the health check"]] });
const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const lostEpub = makeEpub("Lost Book", [{ title: "One", paragraphs: ["A book only this folder has."] }]);
let root: string, lib: string, appDb: string, backups: string, pyRoot: string, c: Corpus, config: Config;

beforeEach(() => {
  root = tempDir();
  makeLibrary(root, "main", [
    { id: 1, title: "Kept", authors: ["Ann Author"], files: { pdf } },
    { id: 2, title: "Broken", authors: ["Ann Author"], files: { pdf } },
  ]);
  lib = path.join(root, "main");
  backups = path.join(root, ".corpus-backups", "main");
  // quote-mcp off: no test may reach the real one on the LAN.
  config = loadConfig({ CORPUS_BOOKS_ROOT: root, CORPUS_LIBRARIES: "main", CORPUS_DB: path.join(root, "corpus.db"), CORPUS_DATA_DB: path.join(root, "data.db"), CORPUS_QUOTE_MCP_URL: "off" });
  c = { db: openDatabase(config.dbPath), data: openDataStore(config.dataDbPath), booksRoot: root,
    vocabulary: new Vocabulary(JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "vocabulary.json"), "utf8"))) };
  scanLibraries(config, c.db);
  // After the index: record 2's folder is gone (an interrupted rename), so the index still pairs it with book 1.
  fs.rmSync(path.join(lib, "Ann Author", "Broken (2)"), { recursive: true });
  fs.mkdirSync(path.join(lib, "Ann Author", "Kept (41)"));
  fs.writeFileSync(path.join(lib, "Ann Author", "Kept (41)", "Kept - Ann Author.pdf"), pdf);
  fs.mkdirSync(path.join(lib, "Unknown", "Lost Book (612)"), { recursive: true });
  fs.writeFileSync(path.join(lib, "Unknown", "Lost Book (612)", "Lost Book.epub"), lostEpub);
  fs.writeFileSync(path.join(lib, "Unknown", "Lost Book (612)", "Lost Book.kfx"), "only on the Calibre-Web host");
  fs.mkdirSync(path.join(lib, "Unknown", "Cover Only (7)"));
  fs.writeFileSync(path.join(lib, "Unknown", "Cover Only (7)", "cover.jpg"), "jpg");
  fs.writeFileSync(path.join(lib, "metadata.db.before-upload-20261115"), "corpus backup");
  fs.mkdirSync(path.join(lib, "metadata.db.before-duplicates-1.files"));
  fs.writeFileSync(path.join(lib, "metadata.db.before-duplicates-1.files", "app.db"), "x");
  appDb = path.join(root, "app.db");
  const app = new Database(appDb);
  app.exec("CREATE TABLE book_shelf_link (id INTEGER PRIMARY KEY, book_id INTEGER, shelf INTEGER); INSERT INTO book_shelf_link (book_id, shelf) VALUES (1, 1);");
  app.close();
  // Calibre's API over the fixture's metadata.db, as much of it as the repair script uses.
  pyRoot = path.join(root, "py");
  for (const d of ["calibre", "calibre/db"]) { fs.mkdirSync(path.join(pyRoot, d), { recursive: true }); fs.writeFileSync(path.join(pyRoot, d, "__init__.py"), ""); }
  fs.writeFileSync(path.join(pyRoot, "calibre/db/legacy.py"), `from contextlib import nullcontext
import pathlib, sqlite3
class LibraryDatabase:
 def __init__(self, library):
  self.db = sqlite3.connect(str(pathlib.Path(library) / 'metadata.db')); self.new_api = self; self.write_lock = nullcontext()
 def close(self): self.db.commit(); self.db.close()
 def has_id(self, i): return self.db.execute('SELECT 1 FROM books WHERE id = ?', (i,)).fetchone() is not None
 def field_for(self, f, i): return self.db.execute(f'SELECT {f} FROM books WHERE id = ?', (i,)).fetchone()[0]
 def remove_books(self, ids, permanent=False): self.db.executemany('DELETE FROM books WHERE id = ?', [(i,) for i in ids])
`);
});

afterEach(() => {
  c.db.close(); c.data.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const runCheck = () => {
  const out = spawnSync("python3", ["-I", check, lib, "--app-db", appDb, "--backups", backups], { encoding: "utf8" });
  expect(out.status, out.stderr).toBe(0);
  return out.stdout;
};
/** The backups as the check lists them, for a plan sent straight to the repair script. */
const backupItems = () => JSON.parse(runCheck().split("\n").find(l => l.startsWith("@@health "))!.slice(9)).corpus_backups.items;
const runRepair = (plan: unknown) => spawnSync("python3", ["-B", repair, lib, appDb, "--apply"], {
  input: JSON.stringify(plan), encoding: "utf8", env: { ...process.env, PYTHONPATH: pyRoot, CORPUS_BACKUP_DIR: backups } });
const events = (out: string) => out.split("\n").filter(l => l.startsWith("@@change ")).map(l => JSON.parse(l.slice(9)));
const commands = {
  refresh: async () => { scanLibraries(config, c.db); },
  calibre: async (command: string, stdin: string | undefined, log: (text: string) => void) => {
    const out = command === "health" ? { status: 0, stdout: runCheck(), stderr: "" } : runRepair(JSON.parse(stdin!));
    log(out.stdout + out.stderr);
    if (out.status !== 0) throw new Error(`${command} exited with ${out.status}`);
  },
};
async function finished(r: JobRunner, id: number) {
  for (let i = 0; i < 400 && r.get(id).status === "running"; i++) await new Promise((done) => setTimeout(done, 5));
  return r.get(id);
}
const holding = () => {
  const dir = path.join(root, ".corpus-holding", "main");
  return fs.existsSync(dir) ? fs.readdirSync(dir).flatMap(stamp => fs.readdirSync(path.join(dir, stamp)).flatMap(a => fs.readdirSync(path.join(dir, stamp, a)).map(f => `${a}/${f}`))).sort() : [];
};

it("previews and applies repairs: backups out, folders aside, a broken record removed with its references moved to its copy", async () => {
  c.data.prepare("INSERT INTO citekeys (calibre_uuid, citekey, book_id, title, pinned_at) VALUES ('uuid-2', 'broken2020', 'main:2', 'Broken', 'now')").run();
  let paused: string | undefined;
  const r = new JobRunner(c, config, { ...commands, calibre: async (command, stdin, log) => {
    if (command === "health-repair-apply") paused = c.writesPaused;
    return commands.calibre(command, stdin, log);
  } });
  expect((await finished(r, r.start("health", "apply", {}, "me@example.com"))).status).toBe("succeeded");

  // With no other copy chosen, its pinned citekey blocks the removal.
  expect(repairPlan(c, config, { records: [{ book_id: "main:2" }] }).records[0].blockers).toEqual([expect.stringMatching(/saved references \(citekeys 1\)/)]);
  expect(() => repairPlan(c, config, { folders: ["Ann Author/Kept (1)"] })).toThrow(/did not list the folder/);
  expect(() => repairPlan(c, config, { records: [{ book_id: "main:1" }] })).toThrow(/did not list main:1/);
  expect(() => repairPlan(c, config, { records: [{ book_id: "main:2", keeper: "main:9" }] })).toThrow(/not one of the other copies/);

  const preview = await finished(r, r.start("repair", "preview", { repair: { backups: true,
    folders: ["Ann Author/Kept (41)", "Unknown/Cover Only (7)", "Unknown/Lost Book (612)"], records: [{ book_id: "main:2", keeper: "main:1" }] } }, "me@example.com"));
  expect(preview.status, preview.log).toBe("succeeded");
  expect(preview.items.map(it => it.repair_review?.action)).toEqual(["backups", "folder", "folder", "folder", "record"]);
  expect(preview.items[4].repair_review).toMatchObject({ book_id: "main:2", references: { citekeys: 1 }, keeper: { book_id: "main:1", title: "Kept" }, blockers: [] });
  // Nothing changed yet.
  expect(fs.existsSync(path.join(lib, "Ann Author", "Kept (41)"))).toBe(true);

  const apply = await finished(r, r.start("repair", "apply", { previewOf: preview.id }, "me@example.com"));
  expect(apply.status, apply.log).toBe("succeeded");
  // corpus-mcp took no writes while the host worked: references written then could have been stranded.
  expect(paused).toMatch(/Library health repair is running/);
  expect(c.writesPaused).toBeUndefined();
  expect(apply.items.map(it => Object.keys(it).find(k => /_(moved|removed|skipped)$/.test(k)))).toEqual(["backups_moved", "folder_moved", "folder_moved", "folder_moved", "record_removed"]);
  expect(fs.readdirSync(lib).filter(n => n.startsWith("metadata.db.before-"))).toEqual([]);
  expect(fs.readdirSync(backups)).toEqual(expect.arrayContaining(["metadata.db.before-upload-20261115", "metadata.db.before-duplicates-1.files"]));
  expect(holding()).toEqual(["Ann Author/Kept (41)", "Unknown/Cover Only (7)", "Unknown/Lost Book (612)"]);
  // The Unknown author folder held only those two, so it went too; Ann Author still has book 1.
  expect(fs.existsSync(path.join(lib, "Unknown"))).toBe(false);
  const meta = new Database(path.join(lib, "metadata.db"), { readonly: true });
  expect(meta.prepare("SELECT id FROM books ORDER BY id").pluck().all()).toEqual([1]);
  meta.close();
  // The citekey followed the record to book 1, and its old UUID now leads there.
  expect(c.data.prepare("SELECT calibre_uuid, book_id FROM citekeys WHERE citekey = 'broken2020'").get()).toEqual({ calibre_uuid: "uuid-1", book_id: "main:1" });
  expect(c.data.prepare("SELECT uuid, reason FROM book_aliases WHERE old_uuid = 'uuid-2'").get()).toEqual({ uuid: "uuid-1", reason: "broken_record_removed" });
  // A folder belongs to no book (its id, 41 or 7, may be another book's); the record does.
  const changes = queryChanges(c.data, { job: apply.id }).rows as { kind: string; book_id: string | null; title: string }[];
  expect(changes.map(x => [x.kind, x.book_id]).sort()).toEqual([["backups_moved", null], ["filing_moved", "main:1"], ["folder_moved_aside", null], ["folder_moved_aside", null], ["folder_moved_aside", null], ["record_removed", "main:2"]].sort());
  // The apply checked the library again afterwards: nothing left to repair.
  const after = latestHealthReport(c.data)!;
  expect(after.job_id).toBe(apply.id);
  expect(after.report.counts).toMatchObject({ records_missing: 0, orphans: 0, corpus_backups: 0 });
});

it("checks each repair again on the host and leaves alone what changed since the check", () => {
  fs.writeFileSync(path.join(lib, "Ann Author", "Kept (41)", "notes.pdf"), "a file added since the check");
  const app = new Database(appDb);
  app.prepare("INSERT INTO book_shelf_link (book_id, shelf) VALUES (2, 3)").run();
  app.close();
  const out = runRepair({ library: "main", backups: false,
    folders: [
      { path: "Ann Author/Kept (41)", id: 41, kind: "leftover", files: [{ file: "Kept - Ann Author.pdf", bytes: pdf.length, sha256: digest(pdf) }] },
      // Book 1's own folder: a record points to it.
      { path: "Ann Author/Kept (1)", id: 1, kind: "leftover", files: [{ file: "Kept - Ann Author.pdf", bytes: pdf.length, sha256: digest(pdf) }] },
      // Same name and size as the check saw, other bytes.
      { path: "Unknown/Lost Book (612)", id: 612, kind: "lost", files: [{ file: "Lost Book.epub", bytes: lostEpub.length, sha256: digest("something else") },
        { file: "Lost Book.kfx", bytes: 28, sha256: digest("only on the Calibre-Web host") }] },
      { path: "Unknown/Gone (9)", id: 9, kind: "empty", files: [] },
    ],
    records: [{ calibre_id: 2, uuid: "uuid-2", title: "Broken" }, { calibre_id: 1, uuid: "uuid-1", title: "Kept" }, { calibre_id: 5, uuid: "uuid-5", title: "Never" }] });
  expect(out.status, out.stderr).toBe(0);
  expect(events(out.stdout)).toEqual([
    expect.objectContaining({ calibre_id: 41, folder_skipped: { path: "Ann Author/Kept (41)", reason: expect.stringMatching(/files changed since the check/) } }),
    expect.objectContaining({ calibre_id: 1, folder_skipped: { path: "Ann Author/Kept (1)", reason: "A record points to this folder now." } }),
    expect.objectContaining({ calibre_id: 612, folder_skipped: { path: "Unknown/Lost Book (612)", reason: expect.stringMatching(/files changed since the check/) } }),
    expect.objectContaining({ calibre_id: 9, folder_skipped: { path: "Unknown/Gone (9)", reason: "The folder is no longer there, or is reached through a link." } }),
    expect.objectContaining({ calibre_id: 2, record_skipped: "Calibre-Web still links to it: book_shelf_link (1)." }),
    expect.objectContaining({ calibre_id: 1, record_skipped: "Its folder is back on disk. Check again." }),
    expect.objectContaining({ calibre_id: 5, record_skipped: "The record is no longer in Calibre under this id." }),
  ]);
  expect(fs.existsSync(path.join(lib, "Ann Author", "Kept (41)", "Kept - Ann Author.pdf"))).toBe(true);
  // metadata.db was backed up before any record was considered.
  expect(fs.readdirSync(backups).some(n => n.startsWith("metadata.db.before-repair-"))).toBe(true);
});

it("refuses a plan naming anything but a book folder, before touching anything", () => {
  for (const p of ["../outside (1)", "Ann Author", "Ann Author/Kept (41)/deeper", ".caltrash/Kept (41)", "Ann Author/Kept"]) {
    const out = runRepair({ library: "main", folders: [{ path: p, id: 41, kind: "leftover", files: [] }] });
    expect(out.status, p).toBe(1);
    expect(out.stderr).toMatch(/Not a book folder|not as the check listed it/);
  }
  expect(runRepair({ library: "main" }).stderr).toMatch(/nothing to do/);
  expect(fs.existsSync(path.join(lib, "Ann Author", "Kept (41)"))).toBe(true);
});

it("stages a lost folder's files from corpus-mcp's copy of the library, leaving out what it can't", async () => {
  fs.writeFileSync(path.join(lib, "Unknown", "Lost Book (612)", "copy.pdf"), pdf);
  fs.writeFileSync(path.join(lib, "Unknown", "Lost Book (612)", "notes.md"), "notes");
  const r = new JobRunner(c, config, commands);
  await finished(r, r.start("health", "apply", {}, "me@example.com"));
  // corpus-mcp's copy keeps only PDF, EPUB, MOBI and AZW3 files (here the copy is the library itself).
  fs.rmSync(path.join(lib, "Unknown", "Lost Book (612)", "Lost Book.kfx"));
  const out = stageHealthFolder(c, config, "Unknown/Lost Book (612)", "me@example.com");
  expect(out.staged.map(x => x.file)).toEqual(["Lost Book.epub"]);
  expect(out.skipped).toEqual([
    { file: "Lost Book.kfx", reason: expect.stringMatching(/Not in corpus-mcp's copy/) },
    { file: "copy.pdf", reason: "The library already has this file." },
    { file: "notes.md", reason: "Not an e-book file the Upload page takes." },
  ]);
  expect(listStagedUploads(c, config).items.map(f => f.filename)).toEqual(["Lost Book.epub"]);
  expect(() => stageHealthFolder(c, config, "Ann Author/Kept (41)")).toThrow(/Only a lost folder/);
});

it("moves a backup and its .files folder together, leaving both when either is already in the backup folder", () => {
  fs.mkdirSync(backups, { recursive: true });
  fs.writeFileSync(path.join(lib, "metadata.db.before-duplicates-1"), "db");
  fs.mkdirSync(path.join(backups, "metadata.db.before-duplicates-1.files"));
  const items = backupItems();
  // Made after the check, so not in the preview: it stays.
  fs.writeFileSync(path.join(lib, "metadata.db.before-upload-20261221"), "newer backup");
  const out = runRepair({ library: "main", backups: true, backup_items: items });
  expect(out.status, out.stderr).toBe(0);
  expect(events(out.stdout)[0].backups_moved).toMatchObject({ count: 1, skipped: 1, changed: 1 });
  expect(fs.readdirSync(lib).filter(n => n.startsWith("metadata.db.before-")).sort()).toEqual(["metadata.db.before-duplicates-1", "metadata.db.before-duplicates-1.files", "metadata.db.before-upload-20261221"]);
  expect(runRepair({ library: "main", backups: true }).stderr).toMatch(/backups need listing/);
  expect(fs.existsSync(path.join(backups, "metadata.db.before-upload-20261115"))).toBe(true);
});

it("blocks removing a record with no other copy unless quote-mcp can say it has no quotes, and checks references again at apply", async () => {
  const r = new JobRunner(c, config, commands);
  await finished(r, r.start("health", "apply", {}, "me@example.com"));
  // This test's config has quote-mcp turned off.
  expect(config.admin?.quoteMcpUrl).toBeUndefined();
  const preview = await finished(r, r.start("repair", "preview", { repair: { records: [{ book_id: "main:2" }] } }, "me@example.com"));
  expect(preview.items[0].repair_review).toMatchObject({ blockers: [expect.stringMatching(/quote-mcp is turned off here/)] });
  expect(() => r.start("repair", "apply", { previewOf: preview.id })).toThrow(/Everything in that preview has blockers/);
  const plan = repairPlan(c, config, { records: [{ book_id: "main:2" }] });
  expect(() => assertRecordsRemovable(c, "main", plan)).not.toThrow();
  c.data.prepare("INSERT INTO citekeys (calibre_uuid, citekey, book_id, title, pinned_at) VALUES ('uuid-2', 'broken2020', 'main:2', 'Broken', 'now')").run();
  expect(() => assertRecordsRemovable(c, "main", plan)).toThrow(/saved references since the preview \(citekeys 1\)/);
});

it("doesn't stage a mirror file whose bytes differ from what the check saw, even at the same size", async () => {
  const r = new JobRunner(c, config, commands);
  await finished(r, r.start("health", "apply", {}, "me@example.com"));
  const file = path.join(lib, "Unknown", "Lost Book (612)", "Lost Book.epub");
  fs.writeFileSync(file, Buffer.alloc(lostEpub.length, 1));
  const out = stageHealthFolder(c, config, "Unknown/Lost Book (612)");
  expect(out.staged.map(x => x.file)).not.toContain("Lost Book.epub");
  expect(out.skipped[0]).toEqual({ file: "Lost Book.epub", reason: expect.stringMatching(/copy differs from the file the check saw/) });
});

it("blocks two records filed differently that would both move to one keeper", async () => {
  const r = new JobRunner(c, config, commands);
  await finished(r, r.start("health", "apply", {}, "me@example.com"));
  // A second broken copy of book 1, in the index only: the conflict check reads the index and data store.
  c.db.exec("CREATE TEMP TABLE b3 AS SELECT * FROM books WHERE id = 'main:2'; UPDATE b3 SET id = 'main:3', uuid = 'uuid-3'; INSERT INTO books SELECT * FROM b3;");
  const plan = repairPlan(c, config, { records: [{ book_id: "main:2", keeper: "main:1" }] });
  plan.records.push({ ...plan.records[0], calibre_id: 3, uuid: "uuid-3", book_id: "main:3" });
  const pin = c.data.prepare("INSERT INTO citekeys (calibre_uuid, citekey, book_id, title, pinned_at) VALUES (?, ?, ?, 'Broken', 'now')");
  pin.run("uuid-2", "broken2020", "main:2");
  // One filed and one not: nothing conflicts.
  expect(() => assertRecordsRemovable(c, "main", plan)).not.toThrow();
  pin.run("uuid-3", "other1999", "main:3");
  expect(() => assertRecordsRemovable(c, "main", plan)).toThrow(/main:2 and main:3 are filed differently .* would both move to main:1/);
});

it("stages the rest of a lost folder when the Upload page refuses one file", async () => {
  fs.writeFileSync(path.join(lib, "Unknown", "Lost Book (612)", "Empty.epub"), "");
  const r = new JobRunner(c, config, commands);
  await finished(r, r.start("health", "apply", {}, "me@example.com"));
  const out = stageHealthFolder(c, config, "Unknown/Lost Book (612)");
  expect(out.skipped).toContainEqual({ file: "Empty.epub", reason: "The uploaded file is empty." });
  expect(out.staged.map(x => x.file)).toContain("Lost Book.epub");
});

it("leaves a folder whose author folder has become a link, even to one inside the library", () => {
  // Book 1's own folder, reached by another path that no record has.
  fs.symlinkSync(path.join(lib, "Ann Author"), path.join(lib, "Linked Author"));
  const out = runRepair({ library: "main", folders: [{ path: "Linked Author/Kept (1)", id: 1, kind: "leftover", files: [{ file: "Kept - Ann Author.pdf", bytes: pdf.length, sha256: digest(pdf) }] }] });
  expect(out.status, out.stderr).toBe(0);
  expect(events(out.stdout)[0].folder_skipped.reason).toMatch(/reached through a link/);
  expect(fs.existsSync(path.join(lib, "Ann Author", "Kept (1)"))).toBe(true);
  expect(holding()).toEqual([]);
});

it("leaves a folder whose files change while the repair waits for Calibre's lock", async () => {
  const file = path.join(lib, "Ann Author", "Kept (41)", "Kept - Ann Author.pdf");
  // The script says when it has checked the files and is about to ask for the lock this test holds.
  const ready = path.join(root, "ready"), wrapper = path.join(root, "waiting.py");
  fs.writeFileSync(wrapper, `import importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location('repair', ${JSON.stringify(repair)}); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
load = m.health_module
def health_module():
 h = load(); size_of = h.size_of
 def told(p):
  pathlib.Path(${JSON.stringify(ready)}).touch(); return size_of(p)
 h.size_of = told; return h
m.health_module = health_module
m.main()
`);
  const lock = new Database(path.join(lib, "metadata.db"));
  try {
    lock.exec("BEGIN IMMEDIATE");
    const child = spawn("python3", ["-B", wrapper, lib, appDb, "--apply"], { env: { ...process.env, PYTHONPATH: pyRoot, CORPUS_BACKUP_DIR: backups } });
    let stdout = "", stderr = "";
    child.stdout.on("data", d => { stdout += d; });
    child.stderr.on("data", d => { stderr += d; });
    const closed = new Promise<number | null>(done => child.on("close", done));
    child.stdin.end(JSON.stringify({ library: "main", folders: [{ path: "Ann Author/Kept (41)", id: 41, kind: "leftover", files: [{ file: "Kept - Ann Author.pdf", bytes: pdf.length, sha256: digest(pdf) }] }] }));
    for (let i = 0; i < 1000 && !fs.existsSync(ready) && child.exitCode === null; i++) await new Promise(done => setTimeout(done, 5));
    expect(fs.existsSync(ready), stderr).toBe(true);
    fs.writeFileSync(file, Buffer.alloc(pdf.length, 1));
    lock.exec("ROLLBACK");
    expect(await closed, stderr).toBe(0);
    expect(events(stdout)[0].folder_skipped.reason).toMatch(/changed while it was being checked/);
  } finally { lock.close(); }
  expect(fs.existsSync(file)).toBe(true);
  expect(holding()).toEqual([]);
});
