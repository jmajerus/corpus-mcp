import { createHash } from "node:crypto";
import fs from "node:fs";
import Database from "better-sqlite3";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Config } from "../src/config.js";
import { openDataStore } from "../src/data.js";
import { openDatabase } from "../src/db.js";
import { scanLibraries } from "../src/indexer.js";
import {
  assertIntakeRoot,
  clearStaging,
  intakeTags,
  listIntake,
  markIntakeApplied,
  scanIntake,
  skipIntakeFiles,
  returnIntakeStaging,
  skipIntakeStaging,
  unskipIntakeFiles,
  stageIntakeBatch,
} from "../src/intake.js";
import { JobRunner, type JobCommands } from "../src/jobs.js";
import { serveHttp } from "../src/server.js";
import { stopPdfWorkers, usePdfWorkers } from "../src/pdf-runner.js";
import { clearStagedUploads, listStagedUploads, removeStagedUpload, stageUpload, stageUploadAsync, uploadDir } from "../src/upload.js";
import { INTAKE_HTML } from "../src/web/intake.js";
import { Vocabulary } from "../src/vocabulary.js";
import { makeEpub, makeLibrary, makePdf, tempDir } from "./fixtures.js";

let root: string, books: string, intake: string, outside: string, config: Config, c: any;
const indexedPdf = makePdf({ pages: [["A synthetic book already in the library", "Copyright 2021 by Ada Lovelace"]] });

function snapshot(dir: string): Map<string, { size: number; mtimeMs: number; sha256: string }> {
  const out = new Map<string, { size: number; mtimeMs: number; sha256: string }>();
  const walk = (current: string) => {
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        out.set(full, { size: st.size, mtimeMs: st.mtimeMs, sha256: "symlink" });
        continue;
      }
      if (st.isDirectory()) { walk(full); continue; }
      out.set(full, { size: st.size, mtimeMs: st.mtimeMs, sha256: createHash("sha256").update(fs.readFileSync(full)).digest("hex") });
    }
  };
  walk(dir);
  return out;
}

beforeEach(() => {
  root = tempDir();
  books = path.join(root, "books");
  intake = path.join(root, "intake");
  outside = path.join(root, "outside");
  fs.mkdirSync(intake, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  makeLibrary(books, "main", [
    { id: 1, title: "The Same Book", authors: ["Ada Lovelace"], pubdate: "2021-01-01", files: { pdf: indexedPdf } },
  ]);
  config = {
    booksRoot: books,
    intakeRoot: intake,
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
    booksRoot: books,
    citekeyPreset: "author-year-word",
    vocabulary: Vocabulary.load(config.vocabularyPath),
  };
});

afterEach(() => {
  c.db.close();
  c.data.close();
  fs.rmSync(root, { recursive: true, force: true });
});

it("suggests folder tags and drops generic directory names", () => {
  expect(intakeTags("ebooks/Vendor/Batch/Notes.epub")).toEqual(["Vendor", "Batch"]);
  expect(intakeTags("2020/Publisher/Book.pdf")).toEqual(["2020", "Publisher"]);
  expect(intakeTags("a/b/c/d/e/f/Book.epub")).toEqual(["a", "b", "c", "d", "e"]);
});

it("refuses an intake root inside or around the book mirror", () => {
  expect(assertIntakeRoot(config)).toBe(fs.realpathSync(intake));
  expect(() => assertIntakeRoot({ ...config, intakeRoot: undefined })).toThrow(/CORPUS_INTAKE_ROOT/);
  expect(() => assertIntakeRoot({ ...config, intakeRoot: books })).toThrow(/book mirror/);
  expect(() => assertIntakeRoot({ ...config, intakeRoot: path.join(books, "main") })).toThrow(/book mirror/);
  expect(() => assertIntakeRoot({ ...config, booksRoot: path.join(intake, "library") })).toThrow(/book mirror/);
});

it("ignores symlinks that leave the mount, skips _ directories, and does not write the tree", async () => {
  const secret = makePdf({ pages: [["This file lives outside the mount"]] });
  fs.writeFileSync(path.join(outside, "secret.pdf"), secret);
  fs.symlinkSync(path.join(outside, "secret.pdf"), path.join(intake, "secret.pdf"));
  fs.symlinkSync(outside, path.join(intake, "escaped"));
  fs.mkdirSync(path.join(intake, "_done"));
  fs.writeFileSync(path.join(intake, "_done", "handled.epub"), makeEpub("Handled", [{ title: "One", paragraphs: ["Already sorted aside."] }]));
  fs.mkdirSync(path.join(intake, "Vendor"));
  fs.writeFileSync(path.join(intake, "Vendor", "New Book.epub"), makeEpub("From the Vendor", [{ title: "One", paragraphs: ["A book the library does not have."] }]));
  const before = snapshot(intake);
  const outsideBefore = snapshot(outside);
  const summary = await scanIntake(c, config, () => {});
  expect(summary.outside).toBeGreaterThanOrEqual(2);
  expect(snapshot(intake)).toEqual(before);
  expect(snapshot(outside)).toEqual(outsideBefore);
  const paths = (c.data.prepare("SELECT path FROM intake_files ORDER BY path").pluck().all() as string[]);
  expect(paths).toEqual(["Vendor/New Book.epub"]);
  expect(paths).not.toContain("secret.pdf");
  expect(paths.join("\n")).not.toContain("_done");
});

it("marks an exact indexed hash present and does not stage it", async () => {
  fs.writeFileSync(path.join(intake, "Already Here.pdf"), indexedPdf);
  fs.writeFileSync(path.join(intake, "Fresh Notes.pdf"), makePdf({ pages: [["A paper that is not in Calibre yet"]] }));
  await scanIntake(c, config, () => {});
  const present = c.data.prepare("SELECT status, book_id, title FROM intake_files WHERE path = ?").get("Already Here.pdf") as { status: string; book_id: string; title: string };
  expect(present.status).toBe("present");
  expect(present.book_id).toBe("main:1");
  expect(present.title).toBe("Already Here");
  const fresh = c.data.prepare("SELECT status FROM intake_files WHERE path = ?").get("Fresh Notes.pdf") as { status: string };
  expect(fresh.status).toBe("candidate");
  const before = snapshot(intake);
  const staged = await stageIntakeBatch(c, config, "me@example.com");
  expect(staged.staged).toBe(1);
  expect(snapshot(intake)).toEqual(before);
  const again = c.data.prepare("SELECT status FROM intake_files WHERE path = ?").get("Already Here.pdf") as { status: string };
  expect(again.status).toBe("present");
  const uploads = listStagedUploads(c, config);
  expect(uploads.items.map(item => item.filename)).toEqual(["Fresh Notes.pdf"]);
});

it("does not rehash a file whose size and mtime are unchanged", async () => {
  const file = path.join(intake, "Stable.pdf");
  const first = makePdf({ pages: [["First bytes of a stable file"]] });
  const second = makePdf({ pages: [["Second bytes, same slot in the ledger"]] });
  expect(first.length).toBeLessThan(second.length);
  fs.writeFileSync(file, first);
  await scanIntake(c, config, () => {});
  const hashed = c.data.prepare("SELECT sha256, size, mtime_ms FROM intake_files WHERE path = ?").get("Stable.pdf") as { sha256: string; size: number; mtime_ms: number };
  const stamp = Math.round(hashed.mtime_ms / 1000) * 1000;
  c.data.prepare("UPDATE intake_files SET mtime_ms = ? WHERE path = ?").run(stamp, "Stable.pdf");
  const padded = Buffer.alloc(hashed.size, 0);
  second.subarray(0, Math.min(second.length, padded.length)).copy(padded);
  if (padded.equals(first)) padded[padded.length - 1] ^= 0xff;
  fs.writeFileSync(file, padded);
  fs.utimesSync(file, stamp / 1000, stamp / 1000);
  await scanIntake(c, config, () => {});
  const held = c.data.prepare("SELECT sha256 FROM intake_files WHERE path = ?").pluck().get("Stable.pdf");
  expect(held).toBe(hashed.sha256);
  const moved = new Date(stamp + 5000);
  fs.utimesSync(file, moved, moved);
  await scanIntake(c, config, () => {});
  const reread = c.data.prepare("SELECT sha256 FROM intake_files WHERE path = ?").pluck().get("Stable.pdf");
  expect(reread).not.toBe(hashed.sha256);
});

it("stages only a quota-sized batch, suggests folder tags, and leaves the NAS path in place", async () => {
  fs.mkdirSync(path.join(intake, "ebooks", "Vendor"), { recursive: true });
  for (const name of ["One.pdf", "Two.pdf", "Three.pdf"]) {
    fs.writeFileSync(path.join(intake, "ebooks", "Vendor", name), makePdf({ pages: [[`Distinct text for ${name}`]] }));
  }
  fs.writeFileSync(path.join(intake, "ebooks", "Vendor", "Guide.epub"), makeEpub("Guide to the Batch", [{ title: "One", paragraphs: ["Embedded title from the vendor folder."] }]));
  const before = snapshot(intake);
  await scanIntake(c, config, () => {});
  const guide = c.data.prepare("SELECT title, status FROM intake_files WHERE path = ?").get("ebooks/Vendor/Guide.epub") as { title: string; status: string };
  expect(guide.status).toBe("candidate");
  expect(guide.title).toBe("Guide to the Batch");
  const first = await stageIntakeBatch(c, config, "me@example.com", { maxFiles: 2, maxBytes: 50 * 1024 * 1024 });
  expect(first.staged).toBe(2);
  expect(first.remaining).toBeGreaterThan(0);
  expect(snapshot(intake)).toEqual(before);
  const staged = listStagedUploads(c, config);
  expect(staged.items).toHaveLength(2);
  expect(staged.items.every(item => item.draft.tags.length === 1 && item.draft.tags[0] === "Vendor")).toBe(true);
  await expect(stageIntakeBatch(c, config, "me@example.com", { maxFiles: 2, maxBytes: 50 * 1024 * 1024 })).rejects.toThrow(/staging room/);
  // Removing one staged file on the Upload page leaves it on the NAS: the next batch does not stage it again.
  const removedId = staged.items[0].id;
  const removedPath = c.data.prepare("SELECT path FROM intake_files WHERE staged_id = ?").pluck().get(removedId) as string;
  expect(skipIntakeStaging(c.data, removedId).skipped).toBe(1);
  expect(c.data.prepare("SELECT status FROM intake_files WHERE path = ?").pluck().get(removedPath)).toBe("skipped");
  expect(skipIntakeStaging(c.data).skipped).toBe(1);
  expect(c.data.prepare("SELECT COUNT(*) FROM intake_files WHERE status = 'skipped'").pluck().get()).toBe(2);
  expect(c.data.prepare("SELECT COUNT(*) FROM intake_files WHERE status = 'candidate'").pluck().get()).toBe(2);
  // A rescan keeps the decision; Offer again brings the file back.
  await scanIntake(c, config, () => {});
  expect(c.data.prepare("SELECT status FROM intake_files WHERE path = ?").pluck().get(removedPath)).toBe("skipped");
  expect(unskipIntakeFiles(c, config, [removedPath]).restored).toBe(1);
  expect(c.data.prepare("SELECT status FROM intake_files WHERE path = ?").pluck().get(removedPath)).toBe("candidate");
  // A skipped file with a recorded problem goes back to the problem list, not the ready list.
  c.data.prepare("UPDATE intake_files SET status = 'skipped', problem = 'DRM-protected.' WHERE path = ?").run(removedPath);
  expect(unskipIntakeFiles(c, config, [removedPath]).restored).toBe(1);
  expect(c.data.prepare("SELECT status FROM intake_files WHERE path = ?").pluck().get(removedPath)).toBe("problem");
  // So does one too large to stage.
  c.data.prepare("UPDATE intake_files SET status = 'skipped', problem = NULL, sha256 = NULL, size = ? WHERE path = ?").run(300 * 1024 * 1024, removedPath);
  expect(unskipIntakeFiles(c, config, [removedPath]).restored).toBe(1);
  expect(c.data.prepare("SELECT status FROM intake_files WHERE path = ?").pluck().get(removedPath)).toBe("too_large");
});

it("records an applied upload and a decision to leave a file on the NAS", async () => {
  fs.writeFileSync(path.join(intake, "Skip Me.pdf"), makePdf({ pages: [["Leave this one"]] }));
  fs.writeFileSync(path.join(intake, "Add Me.pdf"), makePdf({ pages: [["Add this one later"]] }));
  await scanIntake(c, config, () => {});
  expect(skipIntakeFiles(c, config, ["Skip Me.pdf"]).skipped).toBe(1);
  expect(() => skipIntakeFiles(c, config, ["../outside/secret.pdf"])).toThrow(/intake list/);
  expect((c.data.prepare("SELECT status FROM intake_files WHERE path = ?").pluck().get("Skip Me.pdf"))).toBe("skipped");
  await stageIntakeBatch(c, config, "me@example.com", { maxFiles: 1 });
  const stagedId = c.data.prepare("SELECT staged_id FROM intake_files WHERE path = ?").pluck().get("Add Me.pdf") as string;
  markIntakeApplied(c.data, "main", [{ calibre_id: 9, upload_applied: { id: stagedId } }]);
  const applied = c.data.prepare("SELECT status, book_id FROM intake_files WHERE path = ?").get("Add Me.pdf") as { status: string; book_id: string };
  expect(applied).toEqual({ status: "applied", book_id: "main:9" });
  expect(fs.existsSync(path.join(intake, "Add Me.pdf"))).toBe(true);
  const list = listIntake(c, config, { status: "applied" });
  expect(list.items.map(item => item.path)).toEqual(["Add Me.pdf"]);
});

it("runs the scan as an admin job and does not refresh Calibre", async () => {
  fs.writeFileSync(path.join(intake, "Job.pdf"), makePdf({ pages: [["Scanned by the job runner"]] }));
  let refreshed = 0;
  const commands: JobCommands = {
    async refresh() { refreshed++; },
    async calibre() { throw new Error("intake does not call Calibre"); },
  };
  const runner = new JobRunner(c, config, commands);
  const id = runner.start("intake", "apply", {}, "me@example.com");
  let status = "running";
  for (let i = 0; i < 50 && status === "running"; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
    status = c.data.prepare("SELECT status FROM jobs WHERE id = ?").pluck().get(id) as string;
  }
  expect(status).toBe("succeeded");
  expect(refreshed).toBe(0);
  const log = c.data.prepare("SELECT log FROM jobs WHERE id = ?").pluck().get(id) as string;
  expect(log).toContain("to review");
  expect(log).toContain("Nothing was copied");
});

it("gives a running scan's progress with its job, and to anyone asking the server", async () => {
  fs.writeFileSync(path.join(intake, "Broken.epub"), "not a zip");
  const runner = new JobRunner(c, config, { async refresh() {} } as unknown as JobCommands);
  const id = runner.start("intake", "apply");
  const { progress } = runner.get(id) as any;
  expect(progress).toMatchObject({ kind: "scan", done: 0 });
  await expect.poll(() => (runner.get(id) as any).status).toBe("succeeded");
  expect(runner.get(id)).not.toHaveProperty("progress");
  const server = await serveHttp(config, { log: () => {} } as any);
  try {
    const { port } = server.address() as { port: number };
    expect(await (await fetch(`http://127.0.0.1:${port}/api/intake/progress`)).json()).toEqual({ progress: null, check: null });
    const send = async (action: string, body: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/intake/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return [res.status, await res.json()];
    };
    expect(await send("check", {})).toEqual([400, { error: "There are no files ready to check." }]);
    expect(await send("check/stop", {})).toEqual([200, { stopping: false }]);
    expect(await send("rows", { paths: ["Broken.epub"] })).toEqual([200, expect.objectContaining({ items: [expect.objectContaining({ status: "problem", check: null })] })]);
    // Only an object without paths means "the next batch".
    for (const [action, bodies] of [["check", [{ paths: [] }, null]], ["rows", [{}, { paths: [] }]], ["stage", [{ paths: [] }, { paths: [1] }, { paths: "A.pdf" }, [], ["A.pdf"], null, 5]], ["skip", [{}, null, []]], ["unskip", [{}, null, []]]] as const) {
      for (const body of bodies) {
        const res = await fetch(`http://127.0.0.1:${port}/api/intake/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        expect([action, body, res.status, (await res.json()).error]).toEqual([action, body, 400, expect.stringMatching(/^(Choose|Name the) files to /)]);
      }
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    stopPdfWorkers(); // The server starts them for the whole process.
  }
});

it("clears the ledger when the intake directory changes, even if path, size, and mtime match", async () => {
  const file = path.join(intake, "Same.pdf");
  const first = makePdf({ pages: [["Bytes from the first mount"]] });
  fs.writeFileSync(file, first);
  await scanIntake(c, config, () => {});
  c.data.prepare("UPDATE intake_files SET status = 'skipped' WHERE path = ?").run("Same.pdf");
  const before = c.data.prepare("SELECT sha256, size, mtime_ms FROM intake_files WHERE path = ?").get("Same.pdf") as { sha256: string; size: number; mtime_ms: number };
  const other = path.join(root, "other-intake");
  fs.mkdirSync(other);
  const padded = Buffer.alloc(before.size);
  const second = makePdf({ pages: [["Bytes from a different mount"]] });
  second.subarray(0, Math.min(second.length, padded.length)).copy(padded);
  if (padded.equals(first)) padded[padded.length - 1] ^= 0xff;
  fs.writeFileSync(path.join(other, "Same.pdf"), padded);
  fs.utimesSync(path.join(other, "Same.pdf"), before.mtime_ms / 1000, before.mtime_ms / 1000);
  config.intakeRoot = other;
  await scanIntake(c, config, () => {});
  const after = c.data.prepare("SELECT sha256, status FROM intake_files WHERE path = ?").get("Same.pdf") as { sha256: string; status: string };
  expect(after.sha256).not.toBe(before.sha256);
  expect(after.status).toBe("candidate");
  config.intakeRoot = intake;
});

it("drops the staged upload when the NAS file changes, then records the new bytes", async () => {
  const file = path.join(intake, "Swap.pdf");
  fs.writeFileSync(file, makePdf({ pages: [["Original staged bytes"]] }));
  await scanIntake(c, config, () => {});
  await stageIntakeBatch(c, config, "me@example.com");
  const stagedId = c.data.prepare("SELECT staged_id FROM intake_files WHERE path = ?").pluck().get("Swap.pdf") as string;
  expect(fs.existsSync(path.join(uploadDir(config), `${stagedId}.json`))).toBe(true);
  const row = c.data.prepare("SELECT sha256, mtime_ms FROM intake_files WHERE path = ?").get("Swap.pdf") as { sha256: string; mtime_ms: number };
  fs.writeFileSync(file, makePdf({ pages: [["Replacement bytes after staging"]] }));
  fs.utimesSync(file, (row.mtime_ms + 5000) / 1000, (row.mtime_ms + 5000) / 1000);
  await scanIntake(c, config, () => {});
  expect(fs.existsSync(path.join(uploadDir(config), `${stagedId}.json`))).toBe(false);
  const after = c.data.prepare("SELECT status, sha256, staged_id FROM intake_files WHERE path = ?").get("Swap.pdf") as { status: string; sha256: string; staged_id: string | null };
  expect(after.status).toBe("candidate");
  expect(after.sha256).not.toBe(row.sha256);
  expect(after.staged_id).toBeNull();
});

it("says which files are new or changed since the last scan", async () => {
  fs.writeFileSync(path.join(intake, "Copy.pdf"), indexedPdf);
  fs.writeFileSync(path.join(intake, "Partial.pdf"), makePdf({ pages: [["Half written"]] }));
  let out = "";
  let summary = await scanIntake(c, config, text => { out += text; });
  expect(summary.added.candidate).toBe(1);
  expect(summary.added.present).toBe(1);
  expect(out).toContain("New since the last scan: 2 (1 to review, 1 already in the library).");

  out = "";
  summary = await scanIntake(c, config, text => { out += text; });
  expect(Object.values(summary.added).every(n => n === 0)).toBe(true);
  expect(out).toContain("No new or changed files since the last scan.");

  fs.writeFileSync(path.join(intake, "Partial.pdf"), makePdf({ pages: [["Half written", "and now finished"]] }));
  fs.utimesSync(path.join(intake, "Partial.pdf"), new Date(), new Date(Date.now() + 5000));
  fs.writeFileSync(path.join(intake, "Later.pdf"), makePdf({ pages: [["Arrived after the first scan"]] }));
  out = "";
  summary = await scanIntake(c, config, text => { out += text; });
  expect(summary.changed.candidate).toBe(1);
  expect(out).toContain("New since the last scan: 1 (1 to review). Changed since the last scan: 1 (1 to review).");
});

it("counts staged files in the scan summary", async () => {
  fs.writeFileSync(path.join(intake, "Waiting.pdf"), makePdf({ pages: [["Staged before the rescan"]] }));
  await scanIntake(c, config, () => {});
  await stageIntakeBatch(c, config, "me@example.com");
  let out = "";
  await scanIntake(c, config, text => { out += text; });
  expect(out).toContain("1 staged on the Upload page");
  expect(out).toContain("No new or changed files since the last scan.");
});

it("marks a file that disappeared as absent and leaves it out of the ready list", async () => {
  fs.writeFileSync(path.join(intake, "Keep.pdf"), makePdf({ pages: [["Still on the NAS"]] }));
  fs.writeFileSync(path.join(intake, "Gone.pdf"), makePdf({ pages: [["Removed before the next scan"]] }));
  await scanIntake(c, config, () => {});
  fs.rmSync(path.join(intake, "Gone.pdf"));
  await scanIntake(c, config, () => {});
  expect(c.data.prepare("SELECT status FROM intake_files WHERE path = ?").pluck().get("Gone.pdf")).toBe("absent");
  expect(listIntake(c, config, { status: "candidate" }).items.map(item => item.path)).toEqual(["Keep.pdf"]);
});

it("treats an exact copy of a non-indexed format as already in the library", async () => {
  const epub = makeEpub("Side Format", [{ title: "One", paragraphs: ["The EPUB beside the indexed PDF."] }]);
  const folder = path.join(books, "main", "Ada Lovelace", "The Same Book (1)");
  const name = "The Same Book - Ada Lovelace";
  fs.writeFileSync(path.join(folder, `${name}.epub`), epub);
  const catalogue = new Database(path.join(books, "main", "metadata.db"));
  catalogue.prepare("INSERT INTO data (book, format, name) VALUES (1, 'EPUB', ?)").run(name);
  catalogue.close();
  const indexed = c.db.prepare("SELECT sha256 FROM books WHERE id = 'main:1'").pluck().get() as string;
  expect(indexed).not.toBe(createHash("sha256").update(epub).digest("hex"));
  fs.writeFileSync(path.join(intake, "Side Format.epub"), epub);
  await scanIntake(c, config, () => {});
  const row = c.data.prepare("SELECT status, book_id FROM intake_files WHERE path = ?").get("Side Format.epub") as { status: string; book_id: string };
  expect(row).toEqual({ status: "present", book_id: "main:1" });
});

it("treats an exact copy from a Calibre library the index does not contain as already in the library", async () => {
  const hidden = makePdf({ pages: [["A book the index never stored"]] });
  const excluded = makePdf({ pages: [["A configured book excluded by tag"]] });
  makeLibrary(books, "shelf", [
    { id: 1, title: "Off to the Side", authors: ["Grace Hopper"], files: { pdf: hidden } },
  ]);
  makeLibrary(books, "quiet", [
    { id: 1, title: "Left Out", authors: ["Grace Hopper"], tags: ["private"], files: { pdf: excluded } },
  ]);
  config.libraries = ["main", "quiet"];
  config.excludeTags = ["private"];
  const db = openDatabase(config.dbPath);
  scanLibraries(config, db);
  db.close();
  c.db.close();
  c.db = openDatabase(config.dbPath, { readonly: true });
  expect(c.db.prepare("SELECT id FROM books WHERE library IN ('shelf', 'quiet')").all()).toEqual([]);
  fs.writeFileSync(path.join(intake, "Off to the Side.pdf"), hidden);
  fs.writeFileSync(path.join(intake, "Left Out.pdf"), excluded);
  await scanIntake(c, config, () => {});
  const rows = c.data.prepare("SELECT path, status, book_id FROM intake_files WHERE path IN ('Off to the Side.pdf', 'Left Out.pdf') ORDER BY path").all();
  expect(rows).toEqual([
    { path: "Left Out.pdf", status: "present", book_id: "quiet:1" },
    { path: "Off to the Side.pdf", status: "present", book_id: "shelf:1" },
  ]);
});

it("hashes a file again when it returns after being marked absent", async () => {
  const file = path.join(intake, "Returns.pdf");
  const first = makePdf({ pages: [["Bytes before the file disappeared"]] });
  fs.writeFileSync(file, first);
  await scanIntake(c, config, () => {});
  const before = c.data.prepare("SELECT sha256, size, mtime_ms FROM intake_files WHERE path = ?").get("Returns.pdf") as { sha256: string; size: number; mtime_ms: number };
  fs.rmSync(file);
  await scanIntake(c, config, () => {});
  expect(c.data.prepare("SELECT status FROM intake_files WHERE path = ?").pluck().get("Returns.pdf")).toBe("absent");
  const padded = Buffer.alloc(before.size);
  const second = makePdf({ pages: [["Different bytes in the same length"]] });
  second.subarray(0, Math.min(second.length, padded.length)).copy(padded);
  if (padded.equals(first)) padded[padded.length - 1] ^= 0xff;
  fs.writeFileSync(file, padded);
  fs.utimesSync(file, before.mtime_ms / 1000, before.mtime_ms / 1000);
  await scanIntake(c, config, () => {});
  const after = c.data.prepare("SELECT status, sha256 FROM intake_files WHERE path = ?").get("Returns.pdf") as { status: string; sha256: string };
  expect(after.status).toBe("candidate");
  expect(after.sha256).not.toBe(before.sha256);
  expect(after.sha256).toBe(createHash("sha256").update(padded).digest("hex"));
});

it("offers a file again after its Calibre copy is removed, and leaves an applied row alone", async () => {
  fs.writeFileSync(path.join(intake, "Already.pdf"), indexedPdf);
  fs.writeFileSync(path.join(intake, "Added.pdf"), indexedPdf);
  await scanIntake(c, config, () => {});
  c.data.prepare("UPDATE intake_files SET status = 'applied' WHERE path = ?").run("Added.pdf");
  const folder = path.join(books, "main", "Ada Lovelace", "The Same Book (1)");
  fs.rmSync(path.join(folder, "The Same Book - Ada Lovelace.pdf"));
  const catalogue = new Database(path.join(books, "main", "metadata.db"));
  catalogue.prepare("DELETE FROM data WHERE book = 1").run();
  catalogue.close();
  const db = openDatabase(config.dbPath);
  scanLibraries(config, db);
  db.close();
  c.db.close();
  c.db = openDatabase(config.dbPath, { readonly: true });
  await scanIntake(c, config, () => {});
  expect(c.data.prepare("SELECT status, book_id FROM intake_files WHERE path = ?").get("Already.pdf")).toEqual({ status: "candidate", book_id: null });
  expect(c.data.prepare("SELECT status FROM intake_files WHERE path = ?").pluck().get("Added.pdf")).toBe("applied");
});

it("refuses to stage or skip while a scan is running", async () => {
  c.intakePaused = "An intake scan is running. Stage or skip files after it finishes.";
  await expect(stageIntakeBatch(c, config, "me@example.com")).rejects.toThrow(/intake scan is running/);
  expect(() => skipIntakeFiles(c, config, ["Keep.pdf"])).toThrow(/intake scan is running/);
  c.intakePaused = undefined;
});

it("renders the intake page", () => {
  const scripts = [...INTAKE_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
  expect(scripts.length).toBeGreaterThanOrEqual(2);
  expect(() => new Function(scripts.join("\n;\n"))).not.toThrow();
  expect(INTAKE_HTML).toContain("Stage next batch");
  expect(INTAKE_HTML).toContain("/admin/upload");
  expect(INTAKE_HTML).toContain('href="/admin/intake" aria-current="page"');
});

it("sends a file waiting on its applied pair back to review when staging is cleared, and skips the rest", async () => {
  fs.writeFileSync(path.join(intake, "Mystic River.epub"), makeEpub("Mystic River", [{ title: "One", paragraphs: ["The EPUB."] }]));
  fs.writeFileSync(path.join(intake, "Mystic River.pdf"), makePdf({ pages: [["Mystic River, the PDF"]] }));
  fs.writeFileSync(path.join(intake, "Other Book.pdf"), makePdf({ pages: [["Something else entirely"]] }));
  await scanIntake(c, config, () => {});
  await stageIntakeBatch(c, config, "me@example.com");
  const items = listStagedUploads(c, config).items;
  const epub = items.find(i => i.filename === "Mystic River.epub")!;
  const pdf = items.find(i => i.filename === "Mystic River.pdf")!;
  expect(pdf.staged_matches.map(m => m.id)).toEqual([epub.id]);
  expect(pdf.draft.action).toBe("skip");
  expect(pdf.returns_to_intake).toBe(false);

  // The EPUB is applied: it leaves staging, and the PDF now goes back to intake if staging is cleared.
  removeStagedUpload(config, epub.id, { applied: true });
  c.data.prepare("UPDATE intake_files SET status = 'applied', staged_id = NULL WHERE staged_id = ?").run(epub.id);
  expect(listStagedUploads(c, config).items.find(i => i.id === pdf.id)!.returns_to_intake).toBe(true);
  const cleared = clearStagedUploads(config);
  expect(cleared.returned).toEqual([pdf.id]);
  expect(returnIntakeStaging(c.data, cleared.returned).returned).toBe(1);
  expect(skipIntakeStaging(c.data).skipped).toBe(1);
  const status = (p: string) => c.data.prepare("SELECT status FROM intake_files WHERE path = ?").pluck().get(p);
  expect([status("Mystic River.epub"), status("Mystic River.pdf"), status("Other Book.pdf")]).toEqual(["applied", "candidate", "skipped"]);

  // The next batch stages it again.
  expect((await stageIntakeBatch(c, config, "me@example.com")).staged).toBe(1);
  expect(listStagedUploads(c, config).items.map(i => i.filename)).toEqual(["Mystic River.pdf"]);
});

const incoming = () => path.join(root, "uploads-incoming");
const statusOf = (name: string) => c.data.prepare("SELECT status FROM intake_files WHERE path = ?").pluck().get(name);

it("stages in a worker thread, refusing a scan, a skip and a second batch meanwhile", async () => {
  for (const name of ["A.pdf", "B.pdf"]) fs.writeFileSync(path.join(intake, name), makePdf({ pages: [[`Distinct text for ${name}`]] }));
  await scanIntake(c, config, () => {});
  usePdfWorkers();
  try {
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 1);
    const batch = stageIntakeBatch(c, config, "me@example.com");
    await expect(stageIntakeBatch(c, config, "me@example.com")).rejects.toThrow(/being staged/);
    expect(() => skipIntakeFiles(c, config, ["A.pdf"])).toThrow(/being staged/);
    expect(() => new JobRunner(c, config, {} as JobCommands).start("intake", "apply")).toThrow(/being staged/);
    expect(() => clearStaging(c, config)).toThrow(/being staged/);
    // The Upload page can list what is staged so far without disturbing the copy under way.
    listStagedUploads(c, config);
    expect(await batch).toMatchObject({ staged: 2, remaining: 0 });
    clearInterval(timer);
    // The worker takes far longer than this to start, and the server's thread went on running.
    expect(ticks).toBeGreaterThan(5);
  } finally { stopPdfWorkers(); }
  expect(c.intakeStaging).toBeUndefined();
  expect(fs.readdirSync(incoming())).toEqual([]);
  const { items } = listStagedUploads(c, config);
  expect(items.map(i => i.filename)).toEqual(["A.pdf", "B.pdf"]);
  for (const item of items) {
    const bytes = fs.readFileSync(path.join(uploadDir(config), `${item.id}.pdf`));
    expect(bytes.equals(fs.readFileSync(path.join(intake, item.filename)))).toBe(true);
  }
});

it("reads a browser upload in the worker just as it does in place", async () => {
  const pdf = makePdf({ pages: [["A Formal Title"], ["Copyright 2020 by Kelly Oliver"]] });
  const { id: a, staged_at: _a, ...here } = stageUpload(c, config, "A Formal Title.pdf", pdf, "me@example.com");
  removeStagedUpload(config, a);
  usePdfWorkers();
  try {
    const { id: b, staged_at: _b, ...there } = await stageUploadAsync(c, config, "A Formal Title.pdf", pdf, "me@example.com");
    expect(there).toEqual(here);
    expect(fs.readFileSync(path.join(uploadDir(config), `${b}.pdf`)).equals(pdf)).toBe(true);
    // The same bytes again keep the one staged file.
    expect((await stageUploadAsync(c, config, "Again.pdf", pdf)).id).toBe(b);
  } finally { stopPdfWorkers(); }
  expect(fs.readdirSync(incoming())).toEqual([]);
  await expect(stageUploadAsync(c, config, "Empty.pdf", Buffer.alloc(0))).rejects.toThrow(/empty/);
});

it("stops at a file that can't be read and keeps it ready, but notes one that changed or went", async () => {
  for (const name of ["A.pdf", "B.pdf", "C.pdf", "D.pdf", "E.pdf"]) fs.writeFileSync(path.join(intake, name), makePdf({ pages: [[`Distinct text for ${name}`]] }));
  await scanIntake(c, config, () => {});
  fs.rmSync(path.join(intake, "A.pdf"));
  // Other bytes under the same size and time: only the hash tells.
  const b = path.join(intake, "B.pdf"), was = fs.statSync(b), bytes = fs.readFileSync(b);
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(b, bytes);
  fs.utimesSync(b, was.atime, was.mtime);
  c.data.prepare("UPDATE intake_files SET mtime_ms = ? WHERE path = 'B.pdf'").run(Math.round(fs.statSync(b).mtimeMs));
  fs.chmodSync(path.join(intake, "D.pdf"), 0o000);
  const out = await stageIntakeBatch(c, config, "me@example.com");
  expect(out).toMatchObject({ staged: 1, remaining: 2 });
  expect(out.stopped).toMatch(/^D\.pdf could not be read/);
  expect(["A.pdf", "B.pdf", "C.pdf", "D.pdf", "E.pdf"].map(statusOf)).toEqual(["problem", "problem", "staged", "candidate", "candidate"]);
  expect(fs.readdirSync(incoming())).toEqual([]);
  // With nothing staged before it, the batch fails with the reason; leaving the file out lets the rest through.
  await expect(stageIntakeBatch(c, config, "me@example.com")).rejects.toThrow(/D\.pdf could not be read/);
  skipIntakeFiles(c, config, ["D.pdf"]);
  expect(await stageIntakeBatch(c, config, "me@example.com")).toMatchObject({ staged: 1, remaining: 0 });
});

it("clears a copy left behind by a server that stopped, not one under way", async () => {
  fs.mkdirSync(incoming());
  for (const name of ["old", "new"]) fs.writeFileSync(path.join(incoming(), name), "partial");
  const hoursAgo = new Date(Date.now() - 2 * 3600_000);
  fs.utimesSync(path.join(incoming(), "old"), hoursAgo, hoursAgo);
  await stageUploadAsync(c, config, "A.pdf", makePdf({ pages: [["Words"]] }));
  expect(fs.readdirSync(incoming())).toEqual(["new"]);
});

/** Runs `then` once the batch has looked up the named intake file, before it reads it. */
function whenReached(name: string, then: () => void) {
  const real = fs.promises.realpath.bind(fs.promises);
  return vi.spyOn(fs.promises, "realpath").mockImplementation((async (file: string) => {
    const found = await real(file);
    if (path.basename(file) === name) then();
    return found;
  }) as typeof fs.promises.realpath);
}

it("never links a file to a staged copy that was removed during the batch", async () => {
  const twice = makePdf({ pages: [["The same bytes under two names"]] });
  fs.writeFileSync(path.join(intake, "A.pdf"), twice);
  fs.writeFileSync(path.join(intake, "B.pdf"), makePdf({ pages: [["Another file between them"]] }));
  fs.writeFileSync(path.join(intake, "C.pdf"), twice);
  await scanIntake(c, config, () => {});
  let removed = "";
  const spy = whenReached("B.pdf", () => {
    removed = c.data.prepare("SELECT staged_id FROM intake_files WHERE path = 'A.pdf'").pluck().get() as string;
    removeStagedUpload(config, removed);
    skipIntakeStaging(c.data, removed);
  });
  try { expect(await stageIntakeBatch(c, config, "me@example.com")).toMatchObject({ staged: 3, linked: 0 }); } finally { spy.mockRestore(); }
  const id = c.data.prepare("SELECT staged_id FROM intake_files WHERE path = 'C.pdf'").pluck().get();
  expect(removed).not.toBe("");
  expect(id).not.toBe(removed);
  expect(listStagedUploads(c, config).items.map(i => i.id)).toContain(id);
  expect(statusOf("A.pdf")).toBe("skipped");
});

it("reports how far a scan has got, and clears it at the end", async () => {
  for (const name of ["A.pdf", "B.pdf"]) fs.writeFileSync(path.join(intake, name), makePdf({ pages: [[`Distinct text for ${name}`]] }));
  const seen: any[] = [];
  fs.mkdirSync(path.join(intake, "Vendor"));
  const listing = whenReached("Vendor", () => { seen.push({ ...c.intakeProgress }); });
  // A damaged file is logged while it is the one being read.
  fs.writeFileSync(path.join(intake, "C.epub"), "not a zip");
  const checking: any[] = [];
  const running = scanIntake(c, config, text => { if (text.startsWith("problem")) checking.push({ ...c.intakeProgress }); });
  expect(c.intakeProgress).toEqual({ kind: "scan", phase: "library", done: 0, total: null });
  try { await running; } finally { listing.mockRestore(); }
  expect(seen[0]).toMatchObject({ kind: "scan", phase: "listing", total: null });
  expect(checking).toEqual([{ kind: "scan", phase: "checking", done: expect.any(Number), total: 3, file: "C.epub" }]);
  expect(c.intakeProgress).toBeUndefined();
  expect(listIntake(c, config, {}).progress).toBeNull();
});

it("reports the files and bytes of a batch, and clears it at the end", async () => {
  const same = makePdf({ pages: [["The same bytes under two names"]] });
  const other = makePdf({ pages: [["Another file, a little longer than that one"]] });
  fs.writeFileSync(path.join(intake, "A.pdf"), same);
  fs.writeFileSync(path.join(intake, "B.pdf"), same);
  fs.writeFileSync(path.join(intake, "C.pdf"), other);
  await scanIntake(c, config, () => {});
  let during: any;
  const spy = whenReached("C.pdf", () => { during = { ...listIntake(c, config, {}).progress }; });
  try { await stageIntakeBatch(c, config, "me@example.com"); } finally { spy.mockRestore(); }
  // B is linked to A's staged copy, so it isn't one of the files to read.
  expect(during).toEqual({ kind: "stage", phase: "staging", done: 1, total: 2, bytes: same.length, total_bytes: same.length + other.length, file: "C.pdf" });
  expect(c.intakeProgress).toBeUndefined();
});

it("clears the progress of a scan or batch that fails", async () => {
  await expect(scanIntake(c, { ...config, intakeRoot: undefined }, () => {})).rejects.toThrow(/CORPUS_INTAKE_ROOT/);
  await expect(stageIntakeBatch(c, { ...config, intakeRoot: undefined }, "me@example.com")).rejects.toThrow(/CORPUS_INTAKE_ROOT/);
  expect([c.intakeProgress, c.intakeStaging, c.intakePaused]).toEqual([undefined, undefined, undefined]);
});

it("stages only the chosen files, and says what became of each", async () => {
  const pdf = (name: string) => makePdf({ pages: [[`Distinct text for ${name}`]] });
  for (const name of ["A.pdf", "B.pdf", "C.pdf", "D.pdf"]) fs.writeFileSync(path.join(intake, name), pdf(name));
  await scanIntake(c, config, () => {});
  fs.rmSync(path.join(intake, "C.pdf"));
  expect(await stageIntakeBatch(c, config, "me@example.com", { paths: ["D.pdf", "B.pdf", "C.pdf", "Gone.pdf", "B.pdf"], maxFiles: 1 }))
    .toEqual({ staged: 1, linked: 0, remaining: 3, problems: 0, chosen: { waiting: 2, not_ready: 1 } });
  expect(["A.pdf", "B.pdf", "C.pdf", "D.pdf"].map(statusOf)).toEqual(["candidate", "staged", "candidate", "candidate"]);
  // The only file chosen is gone: a problem, not a lack of room.
  expect(await stageIntakeBatch(c, config, "me@example.com", { paths: ["C.pdf"] })).toMatchObject({ staged: 0, problems: 1, chosen: { waiting: 0 } });
  await expect(stageIntakeBatch(c, config, "me@example.com", { paths: ["B.pdf"] })).rejects.toThrow(/None of the chosen files are ready/);
  await expect(stageIntakeBatch(c, config, "me@example.com", { paths: ["D.pdf"], maxFiles: 1 })).rejects.toThrow(/None of the chosen files fit/);
  await expect(stageIntakeBatch(c, config, "me@example.com", { paths: ["../secret.pdf"] })).rejects.toThrow(/intake list/);
  expect(statusOf("A.pdf")).toBe("candidate");
});

it("notes a file that goes just before it is read, and stages the rest", async () => {
  for (const name of ["A.pdf", "B.pdf"]) fs.writeFileSync(path.join(intake, name), makePdf({ pages: [[`Distinct text for ${name}`]] }));
  await scanIntake(c, config, () => {});
  const spy = whenReached("A.pdf", () => fs.rmSync(path.join(intake, "A.pdf")));
  let out: Awaited<ReturnType<typeof stageIntakeBatch>>;
  try { out = await stageIntakeBatch(c, config, "me@example.com"); } finally { spy.mockRestore(); }
  expect(out).toEqual({ staged: 1, linked: 0, remaining: 0, problems: 1 });
  expect([statusOf("A.pdf"), statusOf("B.pdf")]).toEqual(["problem", "staged"]);
});

it("scans without holding the server's thread, and finds the same as in place", async () => {
  fs.mkdirSync(path.join(intake, "Vendor"));
  fs.writeFileSync(path.join(intake, "Vendor", "Guide.epub"), makeEpub("Guide to the Batch", [{ title: "One", paragraphs: ["Embedded title."] }]));
  fs.writeFileSync(path.join(intake, "Vendor", "Broken.epub"), "not a zip");
  fs.writeFileSync(path.join(intake, "Already.pdf"), indexedPdf);
  fs.writeFileSync(path.join(intake, "New.pdf"), makePdf({ pages: [["New words"]] }));
  fs.writeFileSync(path.join(intake, "Fake.pdf"), "plain text");
  fs.writeFileSync(path.join(intake, "Empty.epub"), "");
  const rows = () => c.data.prepare("SELECT path, size, sha256, status, title, authors, problem, book_id FROM intake_files ORDER BY path").all();
  const sync = (["statSync", "realpathSync", "readdirSync", "openSync", "readFileSync"] as const).map(name => vi.spyOn(fs, name));
  await scanIntake(c, config, () => {});
  const inPlace = rows();
  expect(inPlace.map((r: any) => [r.path, r.status, r.title])).toEqual([
    ["Already.pdf", "present", "Already"], ["Empty.epub", "problem", "Empty"], ["Fake.pdf", "problem", "Fake"], ["New.pdf", "candidate", "New"],
    ["Vendor/Broken.epub", "problem", "Broken"], ["Vendor/Guide.epub", "candidate", "Guide to the Batch"],
  ]);
  c.data.prepare("DELETE FROM intake_files").run();
  for (const spy of sync) spy.mockClear();
  usePdfWorkers();
  try {
    await scanIntake(c, config, () => {});
    // On this thread, only the check of the directory itself touches it synchronously.
    const touched = sync.flatMap(spy => spy.mock.calls.map(call => String(call[0]))).filter(file => file.startsWith(fs.realpathSync(intake) + path.sep));
    expect(touched).toEqual([]);
  } finally { stopPdfWorkers(); for (const spy of sync) spy.mockRestore(); }
  expect(rows()).toEqual(inPlace);
});
