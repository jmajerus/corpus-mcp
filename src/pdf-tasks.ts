import fs from "node:fs";
import { type RenderedPage, type Thumbnail, renderPage, thumbnail } from "@jmajerus/pdf-text";
import { type ContentProfile, epubProfile, pdfProfile } from "./duplicate-contents.js";
import type { BookFormat } from "./extract.js";

export type { RenderedPage, Thumbnail } from "@jmajerus/pdf-text";

/**
 * The MuPDF work the HTTP server does on request: a book file's content profile (the duplicates page), a
 * rendered page (covers and render_page), and a cover thumbnail for the public catalogue. MuPDF is synchronous and a damaged file can keep it busy for many
 * minutes, so the server runs these in a worker thread (src/pdf-runner.ts); the CLI and tests call them here.
 */
export type PdfTask =
  | { kind: "profile"; file: string; format: "EPUB" | "PDF" }
  | { kind: "render"; file: string; format: BookFormat; page: number; scale: number }
  | { kind: "thumb"; file: string; format: BookFormat | "image"; width: number };

export function runPdfTask(task: PdfTask): ContentProfile | RenderedPage | Thumbnail {
  const data = fs.readFileSync(task.file);
  if (task.kind === "profile") return (task.format === "EPUB" ? epubProfile : pdfProfile)(data);
  if (task.kind === "thumb") return thumbnail(data, task.format, task.width);
  return renderPage(data, task.format, task.page, task.scale);
}
