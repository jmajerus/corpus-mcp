#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { loadConfig } from "./config.js";
import { backupDataStore, notYetLogged, openDataStore, recordChanges } from "./data.js";
import { openDatabase } from "./db.js";
import { scanLibraries } from "./indexer.js";
import { reanchorAnchors } from "./anchors.js";
import { reanchorQuotes } from "./quotes.js";
import { applyPageLabelPins } from "./printed-pages.js";
import { fillPdfMakers } from "./pdf-makers.js";

const USAGE = `Usage:
  corpus-mcp index [--force]   Scan the libraries and update the index
  corpus-mcp serve [--stdio]   Serve MCP over Streamable HTTP (default) or stdio
  corpus-mcp backup            Copy data.db (pinned citekeys) to the backup directory
  corpus-mcp labels-backfill [--apply] [--json] [--limit <n>] [--book <id>]... [--yield-to <systemd unit>]
                               Decide the page labels of the "file" PDFs indexed before the refresh decided them
                               at extraction (src/label-backfill.ts), reading each PDF again: without --apply a
                               dry run that changes nothing (both databases read-only); with --apply, writes
                               each decision and relabels its quotes' anchors. --yield-to waits between books
                               while that unit (corpus-refresh.service) is running. labels-dry-run is the dry run.
  corpus-mcp publish [--sql <file>] [--status]
                               Rebuild the public catalogue snapshot (CORPUS_PUBLIC=catalogue) and ship
                               what changed to its replica in D1, as the server's drain does every 15 s;
                               --sql writes a file that loads a local D1 from scratch; --status shows the queue

Environment: CORPUS_BOOKS_ROOT, CORPUS_LIBRARIES, CORPUS_EXCLUDE_TAGS, CORPUS_DB, CORPUS_DATA_DB,
CORPUS_BACKUP_DIR, CORPUS_HOST, CORPUS_PORT, CORPUS_PUBLIC, CORPUS_PUBLIC_DB, CORPUS_PUBLIC_PORT,
CORPUS_PUBLIC_TITLE, CORPUS_PUBLIC_URL, CORPUS_PUBLIC_COVERS, CORPUS_SITE_LINKS,
CORPUS_PUBLISH_INTERVAL_MINUTES, CORPUS_D1_PROXY_URL, CORPUS_D1_PROXY_TOKEN, CORPUS_R2_BUCKET, CORPUS_AUTO_UNPAGINATED`;

async function main(argv: string[]): Promise<void> {
  const [command, ...flags] = argv;
  const config = loadConfig();

  switch (command) {
    case "index": {
      const db = openDatabase(config.dbPath);
      const data = openDataStore(config.dataDbPath);
      const started = Date.now();
      // Changes the scan sees in Calibre go to the change log, unless an admin job already logged them.
      const record = (changes: Parameters<typeof notYetLogged>[1]) => recordChanges(data, notYetLogged(data, changes));
      const summary = scanLibraries(config, db, { force: flags.includes("--force"), log: (m) => console.error(m), record });
      // What made each PDF indexed before the index kept it, a minute's worth per refresh (src/pdf-makers.ts).
      const makers = fillPdfMakers(db, config.booksRoot);
      if (makers.read || makers.failed) console.error(`pdf makers: ${makers.read} read, ${makers.failed} unreadable, ${makers.left} left for the next refresh`);
      // Pinned page numberings (pin_page_labels) into the index, and quote-mcp's anchors on those books; then
      // books.label_source for every book that doesn't have it yet (src/label-source.ts).
      const labels = applyPageLabelPins(db, data, config.booksRoot, { autoUnpaginated: config.autoUnpaginated !== false });
      if (labels.books || labels.anchors) console.error(`page labels: ${labels.pages} page(s) on ${labels.books} book(s) relabelled, ${labels.anchors} anchor(s) updated`);
      if (labels.stale.length) console.error(`page labels: pinned for another file, not applied: ${labels.stale.join(", ")}`);
      // Quotes whose book file changed are found again by their text, or marked orphaned.
      const quotes = reanchorQuotes(db, data);
      if (quotes.reanchored || quotes.orphaned) console.error(`quotes: ${quotes.reanchored} re-anchored, ${quotes.orphaned} orphaned`);
      // quote-mcp's quotes too, as changes it follows (src/anchors.ts).
      const anchors = reanchorAnchors(db, data);
      if (anchors.reanchored || anchors.orphaned || anchors.found) {
        console.error(`anchors: ${anchors.reanchored} re-anchored, ${anchors.found} found again, ${anchors.orphaned} orphaned`);
      }
      db.close();
      data.close();
      console.error(`scan finished in ${((Date.now() - started) / 1000).toFixed(1)}s`, summary);
      // A book that fails extraction is recorded and reported by corpus_status; only an
      // unreadable library catalogue fails the run.
      if (summary.unreadableLibraries.length > 0) process.exitCode = 2;
      break;
    }
    case "labels-dry-run":
    case "labels-backfill": {
      const { formatDryRun, labelDryRun } = await import("./label-backfill.js");
      const { execFileSync } = await import("node:child_process");
      const apply = command === "labels-backfill" && flags.includes("--apply");
      const value = (flag: string) => flags.flatMap((f, i) => (f === flag && flags[i + 1] ? [flags[i + 1]] : []));
      const unit = value("--yield-to")[0];
      // A oneshot unit (the refresh) is "activating" while it runs; is-active succeeds only for "active".
      const active = () => {
        try {
          return ["active", "activating", "deactivating", "reloading"].includes(execFileSync("systemctl", ["show", "-p", "ActiveState", "--value", unit], { encoding: "utf8" }).trim());
        } catch {
          return false;
        }
      };
      // A dry run opens both read-only, without checking the index's schema, so it runs against an index older
      // than this code. The backfill writes: the index (migrated first) and data.db, waiting out the refresh's
      // and the server's writes.
      const index = apply ? openDatabase(config.dbPath) : new Database(config.dbPath, { readonly: true, fileMustExist: true });
      const data = apply ? openDataStore(config.dataDbPath) : new Database(config.dataDbPath, { readonly: true, fileMustExist: true });
      if (apply) for (const db of [index, data]) db.pragma("busy_timeout = 60000");
      const report = await labelDryRun(index, data, {
        booksRoot: config.booksRoot,
        apply,
        autoUnpaginated: config.autoUnpaginated !== false,
        bookIds: value("--book").length ? value("--book") : undefined,
        limit: value("--limit")[0] ? Number(value("--limit")[0]) : undefined,
        log: (m: string) => console.error(m),
        beforeBook: unit ? async () => {
          if (!active()) return;
          console.error(`${unit} is running; waiting`);
          while (active()) await new Promise((r) => setTimeout(r, 15_000));
        } : undefined,
      });
      index.close();
      data.close();
      console.log(flags.includes("--json") ? JSON.stringify(report, null, 2) : formatDryRun(report));
      break;
    }
    case "backup": {
      const data = openDataStore(config.dataDbPath);
      console.error(`backed up to ${await backupDataStore(data, config.backupDir)}`);
      data.close();
      break;
    }
    case "publish": {
      const { openCorpus } = await import("./server.js");
      const { publishSnapshot } = await import("./public/snapshot.js");
      const drain = await import("./public/drain.js");
      const { coverStore, d1ConfigFrom, d1Http } = await import("./public/d1-http.js");
      const file = config.public?.file ?? "";
      const state = () => drain.openReplicaState(drain.replicaStateFile(file));
      if (flags.includes("--status")) {
        console.log(JSON.stringify(drain.pending(state())));
        break;
      }
      const c = openCorpus(config);
      const s = await publishSnapshot(c, config, (line) => console.error(line));
      console.error(s.changed ? `public snapshot written to ${s.file}` : `public snapshot unchanged (${s.file})`,
        { books: s.books, subjects: s.subjects, shelves: s.shelves, links: s.links });
      c.db.close();
      c.data.close();
      const sqlAt = flags.indexOf("--sql");
      if (sqlAt >= 0) {
        const out = flags[sqlAt + 1];
        if (!out) throw new Error("--sql takes a file name.");
        const { replicaScript } = await import("./public/replica.js");
        const snap = new Database(file, { readonly: true });
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, replicaScript(snap));
        snap.close();
        console.error(`replica SQL written to ${out}`);
        break;
      }
      const d1 = d1ConfigFrom(process.env, "worker/wrangler.jsonc");
      if (!d1) {
        console.error("No D1 configured (CORPUS_D1_PROXY_URL and CORPUS_D1_PROXY_TOKEN); the snapshot is built for the LAN only.");
        break;
      }
      const shipped = await drain.tick(file, state(), d1Http(d1), coverStore(d1));
      console.error(shipped.busy ? "replica: the server's drain is shipping now; it will send this snapshot's changes too"
        : `replica: ${shipped.queued} queued, ${shipped.shipped} shipped to D1`);
      break;
    }
    case "serve": {
      const { serveHttp, serveStdio } = await import("./server.js");
      await (flags.includes("--stdio") ? serveStdio(config) : serveHttp(config));
      break;
    }
    default:
      console.error(USAGE);
      process.exitCode = command ? 1 : 0;
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error);
  process.exit(1);
});
