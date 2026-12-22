import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.js";
import { assertDuplicateMovable, bookFiling, duplicatePairs, duplicateReferences, filingReferences } from "./duplicates.js";
import { type HealthBackup, latestHealthReport } from "./health.js";
import { UPLOAD_EXTENSIONS, stageUpload } from "./upload.js";
import { type BookRow, type Corpus, ToolError } from "./tools.js";

/**
 * Library health repairs (PLAN.md, Library health, stage 2): the latest report's findings as a plan for
 * tools/calibre-health-repair.py, which checks each one again on the Calibre-Web host just before acting.
 * Nothing is deleted. Old backups move out of the library into the backup folder; a folder no record points to
 * moves aside to a holding folder; a record whose folder is missing leaves metadata.db, after its saved references
 * move to another copy (as a duplicate merge moves them), or when it has none. What Calibre's own Check library
 * already fixes, such as covers it doesn't record, is left to Calibre.
 */

export interface RepairSelection {
  backups?: boolean;
  /** Folders no record points to, by their path in the library. */
  folders?: string[];
  /** Records whose folder is missing, each with the other copy its references move to, if any. */
  records?: { book_id: string; keeper?: string | null }[];
}

export interface RepairPlan {
  library: string;
  backups: boolean;
  /** The backups as the check saw them: the host moves only those still the same. */
  backup_items?: HealthBackup[];
  folders: { path: string; id: number; kind: "leftover" | "lost" | "empty"; files: { file: string; bytes: number; sha256: string }[]; bytes: number }[];
  records: { calibre_id: number; uuid: string; title: string; book_id: string; references: Record<string, number>;
    keeper: { id: number; uuid: string; book_id: string; title: string } | null; blockers: string[] }[];
  /** What the preview shows of the backups: how many, and where they go. */
  backups_found?: { count: number; bytes: number; to: string | null };
}

/** The most folders and records in one repair (calibre-health-repair.py's limits). */
export const MAX_REPAIR_FOLDERS = 500;
export const MAX_REPAIR_RECORDS = 100;

const refsText = (refs: Record<string, number>) => Object.entries(refs).map(([k, v]) => `${k.replace(/_/g, " ")} ${v}`).join(", ");

export function repairPlan(c: Corpus, config: Config, selection: RepairSelection): RepairPlan {
  const latest = latestHealthReport(c.data);
  if (!latest) throw new ToolError("Check the library first.");
  const r = latest.report, library = config.shelvesLibrary;
  const folders = [...new Set(selection.folders ?? [])], records = selection.records ?? [];
  if (!selection.backups && !folders.length && !records.length) throw new ToolError("Choose something to repair.");
  if (folders.length > MAX_REPAIR_FOLDERS || records.length > MAX_REPAIR_RECORDS) {
    throw new ToolError(`At most ${MAX_REPAIR_FOLDERS} folders and ${MAX_REPAIR_RECORDS} records in one repair.`);
  }
  if (selection.backups && !r.counts.corpus_backups) throw new ToolError("The last check found no corpus-mcp backups in the library folder.");

  const plan: RepairPlan = { library, backups: !!selection.backups, folders: [], records: [] };
  if (plan.backups) {
    if (!r.corpus_backups.items) throw new ToolError("The last check predates the backup list, which a repair compares. Check again.");
    plan.backup_items = r.corpus_backups.items;
    plan.backups_found = { count: r.counts.corpus_backups, bytes: r.corpus_backups.bytes, to: r.backups?.dir ?? null };
  }

  const orphans = new Map(r.orphans.map(o => [o.path, o]));
  for (const p of folders) {
    const o = orphans.get(p);
    if (!o) throw new ToolError(`The last check did not list the folder "${p}". Check again.`);
    if (o.files.some(f => !f.sha256)) throw new ToolError("The last check predates file digests, which a repair compares. Check again.");
    plan.folders.push({ path: o.path, id: o.id, kind: o.kind, files: o.files.map(f => ({ file: f.file, bytes: f.bytes, sha256: f.sha256! })), bytes: o.bytes });
  }

  if (records.length) {
    const missing = new Map(r.records_missing.map(m => [`${library}:${m.id}`, m]));
    const { pairs } = duplicatePairs(c, library, true);
    const seen = new Set<string>();
    for (const sel of records) {
      const m = missing.get(sel.book_id);
      if (!m) throw new ToolError(`The last check did not list ${sel.book_id} as a record with missing files. Check again.`);
      if (!m.folder_missing) throw new ToolError(`${sel.book_id} still has its folder; only a record whose whole folder is missing can be removed here.`);
      if (seen.has(sel.book_id)) throw new ToolError(`${sel.book_id} is chosen twice.`);
      seen.add(sel.book_id);
      const references = Object.fromEntries(Object.entries(duplicateReferences(c, m.uuid)).filter(([, n]) => n > 0));
      const blockers: string[] = [];
      let keeper: RepairPlan["records"][number]["keeper"] = null;
      if (sel.keeper) {
        const other = pairs.find(p => p.books.some(b => b.id === sel.book_id) && p.books.some(b => b.id === sel.keeper))?.books.find(b => b.id === sel.keeper);
        if (!other) throw new ToolError(`${sel.keeper} is not one of the other copies of ${sel.book_id}.`);
        if (seen.has(other.id) || records.some(x => x.book_id === other.id)) throw new ToolError(`${other.id} can't be both removed and kept.`);
        const row = c.db.prepare<[string], { uuid: string; title: string }>("SELECT uuid, title FROM books WHERE id = ?").get(other.id);
        if (!row) throw new ToolError(`${other.id} is no longer in the index. Refresh and check again.`);
        keeper = { id: Number(other.id.split(":")[1]), uuid: row.uuid, book_id: other.id, title: row.title };
        try {
          assertDuplicateMovable(c, library, { keep: { id: keeper.id, uuid: keeper.uuid }, remove: [{ id: m.id, uuid: m.uuid }], discard_conflicts: false }, pairs);
        } catch (error) {
          if (!(error instanceof ToolError)) throw error;
          blockers.push(error.message);
        }
      } else if (Object.keys(references).length) {
        blockers.push(`It has saved references (${refsText(references)}). Choose its other copy to move them to.`);
      }
      plan.records.push({ calibre_id: m.id, uuid: m.uuid, title: m.title, book_id: sel.book_id, references, keeper, blockers });
    }
    for (const { records: clash, message } of keeperConflicts(c, plan.records)) for (const x of clash) x.blockers.push(message);
  }
  return plan;
}

/**
 * Records whose citekeys or Zotero items would all move to one keeper: each is checked against the keeper's own
 * filing, but not against each other, so two that are filed differently (the keeper having neither) would leave
 * only the first one's filing. Such records are kept apart: a repair takes one of them at a time.
 */
function keeperConflicts(c: Corpus, records: RepairPlan["records"]) {
  const byUuid = c.db.prepare<[string], BookRow>("SELECT * FROM books WHERE uuid = ?");
  const groups = new Map<string, { x: RepairPlan["records"][number]; citekey: string | null; zotero: string | null }[]>();
  for (const x of records) {
    if (!x.keeper || !filingReferences(duplicateReferences(c, x.uuid))) continue;
    const row = byUuid.get(x.uuid);
    if (!row) continue; // assertDuplicateMovable already blocks a record the index no longer has
    const f = bookFiling(c, row);
    const list = groups.get(x.keeper.uuid) ?? [];
    list.push({ x, citekey: f.citekey?.toLowerCase() ?? null, zotero: f.zotero });
    groups.set(x.keeper.uuid, list);
  }
  const conflicts: { records: RepairPlan["records"]; message: string }[] = [];
  for (const list of groups.values()) {
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
      const differ = (a.citekey && b.citekey && a.citekey !== b.citekey) || (a.zotero && b.zotero && a.zotero !== b.zotero);
      if (differ) conflicts.push({ records: [a.x, b.x], message: `${a.x.book_id} and ${b.x.book_id} are filed differently (citekey or Zotero item) and would both move to ${a.x.keeper!.book_id}. Remove one of them at a time.` });
    }
  }
  return conflicts;
}

/**
 * Just before the apply: each record's saved references and keeper checked again, since corpus-mcp kept taking
 * writes between the preview and now (the apply then pauses them until its refresh is done).
 */
export function assertRecordsRemovable(c: Corpus, library: string, plan: RepairPlan): void {
  for (const x of plan.records) {
    if (x.keeper) {
      assertDuplicateMovable(c, library, { keep: { id: x.keeper.id, uuid: x.keeper.uuid }, remove: [{ id: x.calibre_id, uuid: x.uuid }], discard_conflicts: false });
      continue;
    }
    const references = Object.entries(duplicateReferences(c, x.uuid)).filter(([, n]) => n > 0);
    if (references.length) throw new ToolError(`${x.book_id} has saved references since the preview (${refsText(Object.fromEntries(references))}). Preview again.`);
  }
  const conflict = keeperConflicts(c, plan.records)[0];
  if (conflict) throw new ToolError(`${conflict.message} Preview again.`);
}

/** The repairs an apply sends: a record with blockers stays as it is. */
export function applicablePlan(plan: RepairPlan): RepairPlan {
  return { ...plan, records: plan.records.filter(x => !x.blockers.length) };
}

/**
 * Stages a lost folder's book files on the Upload page, from the corpus mirror (the refresh pulls every folder's
 * PDF, EPUB, MOBI and AZW3 files), so they go through the Upload page's duplicate check like any other file.
 * Files the library already has, and files the mirror doesn't keep (KFX, notes), are left out with the reason.
 */
export function stageHealthFolder(c: Corpus, config: Config, folderPath: string, actor?: string) {
  const latest = latestHealthReport(c.data);
  const o = latest?.report.orphans.find(x => x.path === folderPath);
  if (!o) throw new ToolError(`The last check did not list the folder "${folderPath}". Check again.`);
  if (o.kind !== "lost") throw new ToolError("Only a lost folder has files the library doesn't, so only a lost folder can be staged.");
  const root = path.resolve(config.booksRoot, config.shelvesLibrary);
  const staged: { file: string; id: string }[] = [], skipped: { file: string; reason: string }[] = [];
  for (const f of o.files) {
    if (f.matches.length) { skipped.push({ file: f.file, reason: "The library already has this file." }); continue; }
    const lower = f.file.toLowerCase();
    if (!UPLOAD_EXTENSIONS.some(e => lower.endsWith(`.${e}`))) { skipped.push({ file: f.file, reason: "Not an e-book file the Upload page takes." }); continue; }
    const file = path.resolve(root, o.path, f.file);
    if (!file.startsWith(root + path.sep)) { skipped.push({ file: f.file, reason: "Outside the library." }); continue; }
    let data: Buffer;
    try { data = fs.readFileSync(file); }
    catch { skipped.push({ file: f.file, reason: "Not in corpus-mcp's copy of the library, which keeps only PDF, EPUB, MOBI and AZW3 files." }); continue; }
    if (!f.sha256) { skipped.push({ file: f.file, reason: "The last check predates file digests. Check again." }); continue; }
    if (data.length !== f.bytes || createHash("sha256").update(data).digest("hex") !== f.sha256) {
      skipped.push({ file: f.file, reason: "corpus-mcp's copy differs from the file the check saw. Refresh, then try again." }); continue;
    }
    try {
      staged.push({ file: f.file, id: stageUpload(c, config, path.basename(f.file), data, actor).id });
    } catch (error) {
      // One file the Upload page refuses (empty, too large, staging full) leaves the rest to be staged.
      if (!(error instanceof ToolError)) throw error;
      skipped.push({ file: f.file, reason: error.message });
    }
  }
  return { path: o.path, staged, skipped };
}
