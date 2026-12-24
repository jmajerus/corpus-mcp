import { COLLECTORS } from "./collectors.js";
import type { DataStore } from "./data.js";
import { UPLOAD_METADATA_SCAN, type UploadFileRead } from "./upload-file.js";

/**
 * What checking an intake file before staging found (src/intake-check.ts), kept in data.db by the file's
 * SHA-256 and name, so a file that is moved keeps it and staging needn't work it out again. A renamed one is
 * checked again, since its title and authors may be guessed from its name.
 */

/** Findings of an older reader or catalogue collector count as none. */
export const CHECK_VERSION = `${UPLOAD_METADATA_SCAN}.${COLLECTORS.catalogue}`;

export interface CheckResult {
  /** Null when the file couldn't be read. */
  title: string | null;
  authors: string[];
  year: number | null;
  isbn: string | null;
  /** What a person should look at before staging the file; empty when nothing. */
  reasons: string[];
}

interface CheckRow { read: string | null; failed: number }

/** Joins each intake file (f) to its current findings (k). Needs @version. */
export const CHECK_JOIN = `LEFT JOIN intake_checks k ON k.sha256 = f.sha256 AND k.version = @version
  AND substr('/' || f.path, -length(k.filename) - 1) = '/' || k.filename`;

function currentCheck(data: DataStore, sha256: string, filename: string): CheckRow | undefined {
  return data.prepare("SELECT read, failed FROM intake_checks WHERE sha256 = ? AND filename = ? AND version = ?").get(sha256, filename, CHECK_VERSION) as CheckRow | undefined;
}

/** Whether a file has been checked, and no lookup that failed is worth another try. */
export function isChecked(data: DataStore, sha256: string, filename: string): boolean {
  return currentCheck(data, sha256, filename)?.failed === 0;
}

/** What reading the file gave, if it was read under this name. */
export function knownRead(data: DataStore, sha256: string, filename: string): UploadFileRead | undefined {
  const row = currentCheck(data, sha256, filename);
  return row?.read ? JSON.parse(row.read) as UploadFileRead : undefined;
}

export function saveCheck(data: DataStore, sha256: string, filename: string, read: UploadFileRead | null, result: CheckResult, failed: boolean): void {
  data.prepare(`INSERT OR REPLACE INTO intake_checks (sha256, version, filename, read, result, attention, failed, checked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(sha256, CHECK_VERSION, filename, read && JSON.stringify(read), JSON.stringify(result), result.reasons.length ? 1 : 0, failed ? 1 : 0, new Date().toISOString());
}

const KEEP_MS = 30 * 24 * 3600_000;

/** Drops findings over 30 days old for files no longer in the intake directory. */
export function pruneChecks(data: DataStore): void {
  data.prepare(`DELETE FROM intake_checks WHERE checked_at < ?
    AND sha256 NOT IN (SELECT sha256 FROM intake_files WHERE sha256 IS NOT NULL AND status != 'absent')`)
    .run(new Date(Date.now() - KEEP_MS).toISOString());
}

/** How many of the files ready to stage are unchecked, need attention, or checked well. */
export function checkCounts(data: DataStore): { unchecked: number; attention: number; ok: number } {
  return data.prepare(`SELECT COUNT(*) - COUNT(k.sha256) AS unchecked, COALESCE(SUM(k.attention = 1), 0) AS attention, COALESCE(SUM(k.attention = 0), 0) AS ok
    FROM intake_files f ${CHECK_JOIN} WHERE f.status = 'candidate'`).get({ version: CHECK_VERSION }) as { unchecked: number; attention: number; ok: number };
}
