import fs from "node:fs";
import path from "node:path";
import { readPdfMetadata } from "@jmajerus/pdf-text";
import type { DB } from "./db.js";

/**
 * books.pdf_producer and pdf_creator: what the PDF's document info says made it, which unpaginated
 * detection reads (@jmajerus/pdf-text classifyProducer; quote-mcp docs/dev-briefs/unpaginated-locators.md
 * §4). A newly extracted PDF gets them from its extraction; this fills them in for PDFs indexed before,
 * reading each file's document info (no page is loaded). NULL is not read yet; '' is a PDF that names none.
 * Each refresh reads for at most budgetMs, so the first few refreshes after an upgrade stay short; a
 * file that can't be read is left NULL and tried again on the next refresh.
 */
export function fillPdfMakers(db: DB, booksRoot: string, { budgetMs = 60_000 } = {}): { read: number; failed: number; left: number } {
  const rows = db.prepare(
    "SELECT id, file_path FROM books WHERE status = 'indexed' AND format = 'pdf' AND pdf_producer IS NULL AND file_path IS NOT NULL ORDER BY id",
  ).all() as { id: string; file_path: string }[];
  const set = db.prepare("UPDATE books SET pdf_producer = ?, pdf_creator = ? WHERE id = ?");
  const deadline = Date.now() + budgetMs;
  const counts = { read: 0, failed: 0, left: 0 };
  for (const [i, row] of rows.entries()) {
    if (Date.now() >= deadline) { counts.left = rows.length - i; break; }
    try {
      const info = readPdfMetadata(fs.readFileSync(path.join(booksRoot, row.file_path)));
      set.run(info.producer ?? "", info.creator ?? "", row.id);
      counts.read++;
    } catch {
      counts.failed++;
    }
  }
  return counts;
}
