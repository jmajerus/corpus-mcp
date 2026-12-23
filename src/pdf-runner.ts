import { PdfRunner as SharedRunner, type WorkerModule } from "@jmajerus/pdf-text";
import type { PdfTask } from "./pdf-tasks.js";

export { PdfTimeout } from "@jmajerus/pdf-text";

/** A worker module beside this file: built, dist/<name>.js; under the tests (tsx), src/<name>.ts, loaded through tsx. */
export function workerModule(name: string): WorkerModule {
  const source = import.meta.url.endsWith(".ts");
  return { url: new URL(`./${name}.${source ? "ts" : "js"}`, import.meta.url), ...(source ? { execArgv: ["--import", "tsx"] } : {}) };
}

/** A runner for corpus-mcp's own tasks (src/pdf-tasks.ts), in its own worker (src/pdf-worker.ts). */
export class PdfRunner extends SharedRunner<PdfTask> {
  constructor(timeoutMs: number, idleMs?: number) {
    super(workerModule("pdf-worker"), timeoutMs, idleMs);
  }
}

/** How the server runs MuPDF: in workers (the HTTP server), or inline on the caller's thread (CLI, tests). */
let runners: { profile: PdfRunner; render: PdfRunner } | null = null;

/**
 * Switches MuPDF work to worker threads: one for content profiles, which run in the background and may take
 * a while, and one for page renders, which a person waits for. Called by the HTTP server at startup.
 */
export function usePdfWorkers(options: { profileTimeoutMs?: number; renderTimeoutMs?: number } = {}): void {
  runners ??= { profile: new PdfRunner(options.profileTimeoutMs ?? 120_000), render: new PdfRunner(options.renderTimeoutMs ?? 30_000) };
}

export function pdfWorkers(): { profile: PdfRunner; render: PdfRunner } | null {
  return runners;
}

/** Back to inline MuPDF work (tests). */
export function stopPdfWorkers(): void {
  runners?.profile.close();
  runners?.render.close();
  runners = null;
}
