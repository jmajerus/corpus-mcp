import type { PrintedNumbering } from "@jmajerus/pdf-text";
import { relabelAnchors } from "./anchors.js";
import { type DataStore, recordChanges, resolveUuid } from "./data.js";
import type { DB } from "./db.js";
import { decideFromFile, decisionDetail, writeDecision } from "./label-decision.js";
import { isClear, pageLabelPin, pinHolds } from "./label-source.js";

/**
 * The label decision (src/label-decision.ts) for the PDFs indexed before the refresh made it at extraction:
 * those whose label_source is "file" (quote-mcp docs/dev-briefs/unpaginated-locators.md §9b). Each is read
 * again with its running heads and folios (margins), which the index doesn't keep and the inference needs:
 *
 *   unpaginated  tier 1: a converter made it, it has no page-label metadata, and no printed numbering is found
 *   inferred     its contents and folios agree on a printed numbering well enough to cite (INFERRED_BAR): at
 *                offset 0 only the source changes (the file positions are the printed numbers), otherwise
 *                every label moves
 *   below_bar    a numbering is suggested, too weakly to cite: stays "file", and the outline offers it as a pin
 *   hint         tier 2: stays "file", with a hint that it may print no page numbers
 *   file         stays "file"
 *
 * with the verified anchors (quotes saved in quote-mcp) on it, which quote-mcp relabels when the book's
 * label_source changes. By default a dry run that changes nothing: the caller opens both databases
 * read-only. With apply, each book's decision is written as it is made (labels, label_source,
 * label_decision) and its anchors relabelled, each a change quote-mcp follows; a book that stays "file"
 * gets its label_decision only. Running it again goes on with the books still "file" and not yet decided.
 */

export interface DryRunBook {
  id: string;
  title: string;
  anchors: number;
  pages: number;
  producer: string | null;
  creator: string | null;
  outcome: "unpaginated" | "inferred" | "below_bar" | "hint" | "file";
  /** The converter (tier 1) or ambiguous maker (tier 2) matched. */
  matched?: string | null;
  inferred?: PrintedNumbering;
  /** With apply: the pages whose label changed, and the anchors relabelled. */
  applied?: { pages: number; anchors: number };
}

export interface DryRunReport {
  generated_at: string;
  /** Whether the decisions were written (apply), or only reported. */
  applied: boolean;
  seconds: number;
  /** "file" PDFs in the index, how many were read, and those skipped with why. */
  scope: { file_pdfs: number; examined: number; skipped: { id: string; title: string; anchors: number; reason: string }[] };
  books: DryRunBook[];
}

export interface DryRunOptions {
  booksRoot: string;
  /** Write each decision and relabel its anchors; the databases must be open for writing. */
  apply?: boolean;
  /** Tier 1 of unpaginated detection (config.autoUnpaginated); on by default. */
  autoUnpaginated?: boolean;
  /** Only these book ids. */
  bookIds?: string[];
  /** At most this many books. */
  limit?: number;
  /** Called before each book: wait here while something else should have the machine (the refresh). */
  beforeBook?: () => Promise<void>;
  log?: (line: string) => void;
}

interface FileBook { id: string; uuid: string | null; title: string; file_path: string | null; sha256: string | null }

/** The backfill, or (without apply) its dry run. */
export async function labelDryRun(index: DB, data: DataStore, options: DryRunOptions): Promise<DryRunReport> {
  const started = Date.now();
  const apply = !!options.apply;
  // Not yet decided: a book the backfill has already judged has a label_decision. A dry run may read an
  // index from before the column (schema 9), where none is decided.
  const decided = (index.prepare("PRAGMA table_info(books)").all() as { name: string }[]).some((c) => c.name === "label_decision");
  const all = index.prepare(
    `SELECT id, uuid, title, file_path, sha256 FROM books WHERE status = 'indexed' AND format = 'pdf' AND label_source = 'file'${decided ? " AND label_decision IS NULL" : ""} ORDER BY id`,
  ).all() as FileBook[];
  const wanted = options.bookIds ? all.filter((b) => options.bookIds!.includes(b.id)) : all;
  const books = options.limit ? wanted.slice(0, options.limit) : wanted;
  const anchorCount = data.prepare("SELECT COUNT(*) FROM anchors WHERE status = 'verified' AND calibre_uuid = ? COLLATE NOCASE").pluck();
  const anchorsOf = (b: FileBook) => (b.uuid ? anchorCount.get(resolveUuid(data, b.uuid)) as number : 0);
  const report: DryRunReport = { generated_at: new Date().toISOString(), applied: apply, seconds: 0, scope: { file_pdfs: all.length, examined: 0, skipped: [] }, books: [] };
  const skip = (b: FileBook, reason: string) => report.scope.skipped.push({ id: b.id, title: b.title, anchors: anchorsOf(b), reason });

  for (const [n, book] of books.entries()) {
    await options.beforeBook?.();
    if (n && n % 25 === 0) options.log?.(`${n}/${books.length} read, ${Math.round((Date.now() - started) / 1000)}s`);
    const pin = pageLabelPin(data, book.uuid);
    if (pin && (pinHolds(pin, book.sha256) || isClear(pin))) { skip(book, "a pin is waiting for the refresh"); continue; }
    let judged: ReturnType<typeof decideFromFile>;
    try {
      judged = decideFromFile(options.booksRoot, book, options.autoUnpaginated !== false);
    } catch (error) {
      skip(book, `extraction failed: ${(error as Error).message}`);
      continue;
    }
    if (!judged) { skip(book, "unreadable, or the file changed since it was indexed"); continue; }
    const { decision: d, metadata } = judged;
    if (d.source !== "file" && d.source !== "unpaginated" && d.source !== "inferred") { skip(book, `decided ${d.source}`); continue; }
    const row: DryRunBook = {
      id: book.id, title: book.title, anchors: anchorsOf(book), pages: d.labels.length,
      producer: metadata?.producer ?? null, creator: metadata?.creator ?? null,
      outcome: d.source === "unpaginated" ? "unpaginated" : d.source === "inferred" ? "inferred" : d.inferred ? "below_bar" : d.unpaginated_hint ? "hint" : "file",
    };
    if (d.detected) row.matched = d.detected.producer;
    if (d.inferred) row.inferred = d.inferred;
    if (apply) {
      // The decision is the checkpoint: a book with one isn't taken again. Should this stop between it and the
      // anchors (data.db), the next refresh's reanchorAnchors relabels them, as it does any anchor whose book's
      // labels or source changed on an unchanged file.
      const pages = writeDecision(index, book.id, d);
      const anchors = d.source === "file" ? 0 : relabelAnchors(index, data, book.id);
      if (d.source !== "file") {
        recordChanges(data, [{ kind: "page_labels_applied", source: "cli", book_id: book.id, calibre_uuid: book.uuid, title: book.title, detail: decisionDetail(d) }]);
      }
      row.applied = { pages, anchors };
    }
    report.books.push(row);
    report.scope.examined++;
  }
  report.seconds = Math.round((Date.now() - started) / 1000);
  return report;
}

const sum = (books: DryRunBook[]) => books.reduce((n, b) => n + b.anchors, 0);

function groupBy<K>(books: DryRunBook[], key: (b: DryRunBook) => K): [K, DryRunBook[]][] {
  const groups = new Map<K, DryRunBook[]>();
  for (const b of books) groups.set(key(b), [...(groups.get(key(b)) ?? []), b]);
  return [...groups].sort((a, b) => b[1].length - a[1].length);
}

const maker = (b: DryRunBook) => [b.producer && `Producer "${b.producer}"`, b.creator && `Creator "${b.creator}"`].filter(Boolean).join(", ") || "no Producer or Creator";

/** The report as text: totals, then each group, with the books that hold verified anchors, and every book below the bar. */
export function formatDryRun(r: DryRunReport): string {
  const out: string[] = [];
  const line = (s = "") => out.push(s);
  const withAnchors = (books: DryRunBook[], detail: (b: DryRunBook) => string) => {
    const held = books.filter((b) => b.anchors).sort((a, b) => b.anchors - a.anchors);
    for (const b of held) line(`    ${b.id}  ${b.anchors} quote(s)  ${b.title}  — ${detail(b)}`);
    if (!held.length) line("    (no book here holds saved quotes)");
  };
  const of = (outcome: DryRunBook["outcome"]) => r.books.filter((b) => b.outcome === outcome);
  const tier1 = of("unpaginated");
  const inferred = of("inferred");
  const zero = inferred.filter((b) => b.inferred!.offset === 0);
  const shifted = inferred.filter((b) => b.inferred!.offset !== 0);
  const below = of("below_bar");
  const hints = of("hint");
  const stays = of("file");
  const verb = r.applied ? "changed" : "would change";

  line(r.applied
    ? `Label backfill, ${r.generated_at} (${r.seconds}s): the label decision written for each "file" PDF, and its anchors relabelled.`
    : `Label dry run, ${r.generated_at} (${r.seconds}s): what the label decision would change. Nothing was changed.`);
  line(`"file" PDFs not yet decided: ${r.scope.file_pdfs}; read: ${r.scope.examined}; skipped: ${r.scope.skipped.length}.`);
  if (r.applied) line(`Pages relabelled: ${sum2(r.books, "pages")}; anchors relabelled: ${sum2(r.books, "anchors")}.`);
  line();
  line(`Totals (books / saved quotes on them), what the decision ${verb}:`);
  line(`  (a) tier 1 → unpaginated:            ${tier1.length} / ${sum(tier1)}`);
  line(`  (b) → inferred, offset 0:            ${zero.length} / ${sum(zero)}   (labels stay; the source becomes printed numbering)`);
  line(`      → inferred, offset ≠ 0:          ${shifted.length} / ${sum(shifted)}   (every label moves)`);
  line(`      below the bar, stays file:       ${below.length} / ${sum(below)}   (the outline offers the numbering as a pin to check)`);
  line(`  tier 2 hint, stays file:             ${hints.length} / ${sum(hints)}`);
  line(`  stays file, no hint:                 ${stays.length} / ${sum(stays)}`);
  line();
  line("(a) Tier 1, by converter, then by what the PDF names as its maker:");
  if (!tier1.length) line("  none");
  for (const [converter, books] of groupBy(tier1, (b) => b.matched ?? "?")) {
    line(`  ${converter}: ${books.length} book(s), ${sum(books)} quote(s)`);
    for (const [named, group] of groupBy(books, maker)) line(`    ${group.length} × ${named}${sum(group) ? `, ${sum(group)} quote(s)` : ""}`);
  }
  line("  Books with saved quotes:");
  withAnchors(tier1, maker);
  line();
  line("(b) Inferred, offset 0 (the printed numbers are the file positions):");
  withAnchors(zero, (b) => evidence(b.inferred!));
  line("(b) Inferred, offset ≠ 0 (file_page = printed page + offset):");
  withAnchors(shifted, (b) => `offset ${b.inferred!.offset} (pin file_page ${b.inferred!.suggested_pin.file_page} = "${b.inferred!.suggested_pin.page_label}"); ${evidence(b.inferred!)}`);
  line();
  line("Below the bar (a numbering suggested, too weakly to cite), every book:");
  if (!below.length) line("  none");
  for (const b of below.sort((x, y) => y.anchors - x.anchors || x.id.localeCompare(y.id))) {
    line(`  ${b.id}${b.anchors ? `  ${b.anchors} quote(s)` : ""}  ${b.title}  — offset ${b.inferred!.offset}; ${evidence(b.inferred!)}; ${maker(b)}`);
  }
  line();
  line("Tier 2 hints, by maker:");
  for (const [named, group] of groupBy(hints, (b) => b.matched ?? "no Producer or Creator")) line(`  ${group.length} × ${named}${sum(group) ? `, ${sum(group)} quote(s)` : ""}`);
  if (r.scope.skipped.length) {
    line();
    line("Skipped:");
    for (const s of r.scope.skipped) line(`  ${s.id}  ${s.title}${s.anchors ? ` (${s.anchors} quote(s))` : ""}: ${s.reason}`);
  }
  return out.join("\n");
}

const sum2 = (books: DryRunBook[], key: "pages" | "anchors") => books.reduce((n, b) => n + (b.applied?.[key] ?? 0), 0);

const evidence = (n: PrintedNumbering) =>
  `contents ${n.evidence.contents_entries}/${n.evidence.contents_entries_checked} spanning ${Math.round((n.evidence.contents_span ?? 0) * 100)}%, folios ${n.evidence.folios}/${n.evidence.folios_checked}`;
