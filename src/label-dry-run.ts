import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type LabelPage, type PrintedNumbering, decideLabels, extractDocument, inferNumbering } from "@jmajerus/pdf-text";
import type { DataStore } from "./data.js";
import { resolveUuid } from "./data.js";
import type { DB } from "./db.js";
import { EXTRACTOR_VERSION } from "./extract.js";
import { isClear, pageLabelPin, pinHolds } from "./label-source.js";

/**
 * What the shared label decision (@jmajerus/pdf-text decideLabels) would change if the refresh adopted it
 * (quote-mcp docs/dev-briefs/unpaginated-locators.md §4, Phase 3), for the owner to review before it is
 * switched on. Changes nothing: it reads the index and data.db, and reads each "file" PDF again with its
 * running heads and folios (margins), which the index doesn't keep and the inference needs. For each PDF:
 *
 *   unpaginated  tier 1: a converter made it, it has no page-label metadata, and no printed numbering is found
 *   inferred     its contents and folios agree on a printed numbering: at offset 0 only the source changes
 *                (the file positions are the printed numbers), otherwise every label moves
 *   hint         tier 2: stays "file", with a hint that it may print no page numbers
 *   file         stays "file"
 *
 * with the verified anchors (quotes saved in quote-mcp) on it, which quote-mcp relabels when the book's
 * label_source changes.
 */

export interface DryRunBook {
  id: string;
  title: string;
  anchors: number;
  pages: number;
  producer: string | null;
  creator: string | null;
  outcome: "unpaginated" | "inferred" | "hint" | "file";
  /** The converter (tier 1) or ambiguous maker (tier 2) matched. */
  matched?: string | null;
  inferred?: PrintedNumbering;
  /** The numbering is found only with the margins: the index's text alone doesn't give it. */
  needs_margins?: boolean;
}

export interface DryRunReport {
  generated_at: string;
  seconds: number;
  /** "file" PDFs in the index, how many were read, and those skipped with why. */
  scope: { file_pdfs: number; examined: number; skipped: { id: string; title: string; anchors: number; reason: string }[] };
  books: DryRunBook[];
}

export interface DryRunOptions {
  booksRoot: string;
  /** Only these book ids. */
  bookIds?: string[];
  /** At most this many books. */
  limit?: number;
  /** Called before each book: wait here while something else should have the machine (the refresh). */
  beforeBook?: () => Promise<void>;
  log?: (line: string) => void;
}

interface FileBook { id: string; uuid: string | null; title: string; file_path: string | null; sha256: string | null }

/** The dry run. The caller opens both databases read-only; nothing is written anywhere. */
export async function labelDryRun(index: DB, data: DataStore, options: DryRunOptions): Promise<DryRunReport> {
  const started = Date.now();
  const all = index.prepare(
    "SELECT id, uuid, title, file_path, sha256 FROM books WHERE status = 'indexed' AND format = 'pdf' AND label_source = 'file' ORDER BY id",
  ).all() as FileBook[];
  const wanted = options.bookIds ? all.filter((b) => options.bookIds!.includes(b.id)) : all;
  const books = options.limit ? wanted.slice(0, options.limit) : wanted;
  const anchorCount = data.prepare("SELECT COUNT(*) FROM anchors WHERE status = 'verified' AND calibre_uuid = ? COLLATE NOCASE").pluck();
  const anchorsOf = (b: FileBook) => (b.uuid ? anchorCount.get(resolveUuid(data, b.uuid)) as number : 0);
  const report: DryRunReport = { generated_at: new Date().toISOString(), seconds: 0, scope: { file_pdfs: all.length, examined: 0, skipped: [] }, books: [] };
  const skip = (b: FileBook, reason: string) => report.scope.skipped.push({ id: b.id, title: b.title, anchors: anchorsOf(b), reason });

  for (const [n, book] of books.entries()) {
    await options.beforeBook?.();
    if (n && n % 25 === 0) options.log?.(`${n}/${books.length} read, ${Math.round((Date.now() - started) / 1000)}s`);
    const pin = pageLabelPin(data, book.uuid);
    if (pin && (pinHolds(pin, book.sha256) || isClear(pin))) { skip(book, "a pin is waiting for the refresh"); continue; }
    if (!book.file_path) { skip(book, "no file"); continue; }
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(path.join(options.booksRoot, book.file_path));
    } catch (error) {
      skip(book, `unreadable: ${(error as Error).message}`);
      continue;
    }
    if (createHash("sha256").update(bytes).digest("hex") !== book.sha256) { skip(book, "the file changed since it was indexed"); continue; }
    try {
      const doc = extractDocument(bytes, "pdf", { version: EXTRACTOR_VERSION, margins: true });
      const pages: LabelPage[] = doc.pages.map((p) => ({ page_index: p.index, label: p.label, text: p.paragraphs.join("\n\n"), margins: p.margins }));
      const d = decideLabels(pages, { metadata: doc.metadata, autoUnpaginated: true });
      const row: DryRunBook = {
        id: book.id, title: book.title, anchors: anchorsOf(book), pages: pages.length,
        producer: doc.metadata?.producer ?? null, creator: doc.metadata?.creator ?? null,
        outcome: d.source === "unpaginated" ? "unpaginated" : d.source === "inferred" ? "inferred" : d.unpaginated_hint ? "hint" : "file",
      };
      if (d.detected) row.matched = d.detected.producer;
      if (d.source === "inferred" && d.inferred) {
        row.inferred = d.inferred;
        row.needs_margins = !inferNumbering(pages.map(({ margins: _, ...p }) => p)).numbering;
      }
      if (d.source !== "file" && d.source !== "unpaginated" && d.source !== "inferred") skip(book, `decided ${d.source}`);
      else report.books.push(row);
      report.scope.examined++;
    } catch (error) {
      skip(book, `extraction failed: ${(error as Error).message}`);
    }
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

/** The report as text: totals, then each group, with the books that hold verified anchors. */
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
  const hints = of("hint");
  const stays = of("file");

  line(`Label dry run, ${r.generated_at} (${r.seconds}s): what the shared label decision would change. Nothing was changed.`);
  line(`"file" PDFs in the index: ${r.scope.file_pdfs}; read: ${r.scope.examined}; skipped: ${r.scope.skipped.length}.`);
  line();
  line("Totals (books / saved quotes on them):");
  line(`  (a) tier 1 → unpaginated:            ${tier1.length} / ${sum(tier1)}`);
  line(`  (b) → inferred, offset 0:            ${zero.length} / ${sum(zero)}   (labels stay; the source becomes printed numbering)`);
  line(`      → inferred, offset ≠ 0:          ${shifted.length} / ${sum(shifted)}   (every label moves)`);
  line(`      of the inferred, found only with the margins: ${inferred.filter((b) => b.needs_margins).length}`);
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
  line("Tier 2 hints, by maker:");
  for (const [named, group] of groupBy(hints, (b) => b.matched ?? "no Producer or Creator")) line(`  ${group.length} × ${named}${sum(group) ? `, ${sum(group)} quote(s)` : ""}`);
  if (r.scope.skipped.length) {
    line();
    line("Skipped:");
    for (const s of r.scope.skipped) line(`  ${s.id}  ${s.title}${s.anchors ? ` (${s.anchors} quote(s))` : ""}: ${s.reason}`);
  }
  return out.join("\n");
}

const evidence = (n: PrintedNumbering) =>
  `contents ${n.evidence.contents_entries}/${n.evidence.contents_entries_checked}, folios ${n.evidence.folios}/${n.evidence.folios_checked}`;
