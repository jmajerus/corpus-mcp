import { servePdfTasks } from "@jmajerus/pdf-text";
import { type DB, openDatabase } from "./db.js";
import { type RankTask, rankPage } from "./search-rank.js";

/** The worker thread src/search-runner.ts starts: one search at a time, on its own read-only connection. */
let open: { path: string; db: DB } | null = null;

servePdfTasks<RankTask & { dbPath: string }>(({ dbPath, ...task }) => {
  if (open?.path !== dbPath) {
    open?.db.close();
    open = { path: dbPath, db: openDatabase(dbPath, { readonly: true }) };
  }
  return rankPage(open.db, task);
});
