import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.js";
import { adoptIntakeRoot, assertIntakeIdle, resolveIntakeFile, safeRelative } from "./intake.js";
import { isChecked, knownRead, saveCheck, shareIsbn } from "./intake-findings.js";
import { PdfTimeout } from "./pdf-runner.js";
import { timed } from "./stalls.js";
import { type Corpus, type IntakeCheck, ToolError } from "./tools.js";
import { checkMetadata, parseUploadExtension, readUpload } from "./upload.js";

/**
 * Check files: reads files on the Intake page's ready list and looks up their ISBNs before anything is
 * staged. Optional, and started by a person. It runs beside the numbered jobs, not as one, since those run
 * one at a time and a long check would hold up a refresh or an upload; instead it waits while a scan, a
 * batch or an apply runs. Each file's findings are saved as it goes, so stopping loses nothing.
 */

interface Row { path: string; size: number; mtime_ms: number; sha256: string }

const WAIT_MS = 500;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Starts checking the chosen files, or every ready one not checked yet. Returns how many there are. */
export function startIntakeCheck(c: Corpus, config: Config, paths?: string[]): { files: number } {
  if (c.intakeCheck?.progress) throw new ToolError("Files are already being checked. Stop that first, or wait for it to finish.");
  assertIntakeIdle(c);
  const root = adoptIntakeRoot(c, config).root;
  const chosen = paths && new Set(paths.map(safeRelative));
  const ready = (c.data.prepare("SELECT path, size, mtime_ms, sha256 FROM intake_files WHERE status = 'candidate' AND sha256 IS NOT NULL ORDER BY path").all() as Row[])
    .filter(row => !chosen || chosen.has(row.path));
  if (!ready.length) throw new ToolError(chosen ? "None of the chosen files are ready to check any more. Reload the list and choose again." : "There are no files ready to check.");
  const rows = chosen ? ready : ready.filter(row => !isChecked(c.data, row.sha256, path.posix.basename(row.path)));
  if (!rows.length) throw new ToolError("Every ready file has been checked. Tick files to check them again.");
  const check: IntakeCheck = { progress: { kind: "check", phase: "checking", done: 0, total: rows.length }, stopping: false, summary: null, finished: Promise.resolve() };
  c.intakeCheck = check;
  check.finished = timed("background task", "intake check", () => run(c, config, root, rows, check));
  return { files: rows.length };
}

/** Stops after the file being checked now. */
export function stopIntakeCheck(c: Corpus): { stopping: boolean } {
  if (!c.intakeCheck?.progress) return { stopping: false };
  c.intakeCheck.stopping = true;
  return { stopping: true };
}

async function run(c: Corpus, config: Config, root: string, rows: Row[], check: IntakeCheck): Promise<void> {
  const progress = check.progress!;
  const tally: Tally = { checked: [], attention: new Set(), problems: 0 };
  let ended = "";
  try {
    for (const row of rows) {
      while (!check.stopping && (c.intakePaused || c.intakeStaging || c.writesPaused)) {
        progress.phase = "waiting";
        await new Promise(resolve => setTimeout(resolve, WAIT_MS));
      }
      if (check.stopping) { ended = " Stopped; what was found is kept."; break; }
      progress.phase = "checking";
      // Staged, skipped or changed since the check began: not ours to look at any more.
      const still = c.data.prepare("SELECT 1 FROM intake_files WHERE path = ? AND sha256 = ? AND status = 'candidate'").get(row.path, row.sha256);
      if (still) {
        progress.file = row.path;
        await checkFile(c, config, root, row, tally);
        progress.file = undefined;
      }
      progress.done++;
      await new Promise(resolve => setImmediate(resolve));
    }
  } catch (error) {
    ended = ` Stopped at ${progress.file ?? "the next file"}: ${(error as Error).message}. If the NAS is working, leave that file on the NAS and check the rest.`;
  } finally {
    check.summary = `Checked ${plural(tally.checked.length, "file")}: ${tally.checked.filter(key => tally.attention.has(key)).length} to look at` +
      (tally.problems ? `, and ${tally.problems} could not be used; see Damaged or DRM` : "") + "." + ended;
    check.progress = null;
  }
}

/** Files by checkKey. One checked earlier can enter or leave `attention` when its other format is checked. */
interface Tally { checked: string[]; attention: Set<string>; problems: number }
const checkKey = (file: { sha256: string; filename: string }) => `${file.sha256} ${file.filename}`;

async function checkFile(c: Corpus, config: Config, root: string, row: Row, tally: Tally): Promise<void> {
  const filename = path.posix.basename(row.path), { cleanName, ext } = parseUploadExtension(filename);
  const key = checkKey({ sha256: row.sha256, filename });
  const problem = (text: string) => {
    c.data.prepare("UPDATE intake_files SET status = 'problem', problem = ?, seen_at = ? WHERE path = ? AND sha256 = ? AND status = 'candidate'")
      .run(text, new Date().toISOString(), row.path, row.sha256);
    tally.problems++;
  };
  let read = knownRead(c.data, row.sha256, filename) ?? null;
  if (!read) {
    let real: string | null = null;
    try {
      real = await resolveIntakeFile(root, row.path);
      read = (await readUpload({ source: real, filename: cleanName, ext, sha256: row.sha256 })).read;
    } catch (error) {
      if (error instanceof ToolError) return problem(error.message);
      if (error instanceof PdfTimeout) {
        saveCheck(c.data, row.sha256, filename, null, { title: null, authors: [], year: null, isbn: null, reasons: ["Reading it took too long; the file may be damaged."] }, false);
        tally.checked.push(key);
        tally.attention.add(key);
        return;
      }
      const source = real;
      if (source && await fs.promises.stat(source).then(() => false, (e: NodeJS.ErrnoException) => e.code === "ENOENT")) {
        return problem(`${row.path} is no longer in the intake directory.`);
      }
      // Anything else may be the share's fault, not the file's.
      throw error;
    }
    if (!read) return problem("Changed since the last scan. Scan again before staging it.");
  }
  // The scan reads only the start of a PDF, so damage or DRM may first show here.
  if (read.sniff.problem) return problem(read.sniff.problem);
  const { failed, ...result } = await checkMetadata(c, config, read);
  saveCheck(c.data, row.sha256, filename, read, result, failed);
  tally.checked.push(key);
  if (result.reasons.length) tally.attention.add(key);
  for (const file of shareIsbn(c.data, result)) tally.attention[file.attention ? "add" : "delete"](checkKey(file));
}
