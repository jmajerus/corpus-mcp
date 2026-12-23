import { PdfRunner as TaskRunner, PdfTimeout } from "@jmajerus/pdf-text";
import { workerModule } from "./pdf-runner.js";
import type { RankTask, RankedPage } from "./search-rank.js";

/** A search that ran past its time limit. */
export class SearchTimeout extends Error {}

/**
 * Ranks searches in worker threads, so one for a very common word (many seconds) doesn't stop the server
 * answering. There are two, so that a quick search needn't wait behind a slow one. The runner is the one
 * the PDF work uses; nothing in it is particular to PDFs but its name.
 */
export class SearchWorkers {
  private readonly workers: { runner: TaskRunner<RankTask & { dbPath: string }>; waiting: number }[];

  constructor(private readonly dbPath: string, { count = 2, timeoutMs = 90_000 } = {}) {
    this.workers = Array.from({ length: count }, () => ({ runner: new TaskRunner(workerModule("search-worker"), timeoutMs), waiting: 0 }));
  }

  async rank(task: RankTask): Promise<RankedPage> {
    const worker = this.workers.reduce((a, b) => (b.waiting < a.waiting ? b : a));
    worker.waiting++;
    try {
      return await worker.runner.run<RankedPage>({ ...task, dbPath: this.dbPath });
    } catch (error) {
      if (error instanceof PdfTimeout) throw new SearchTimeout(`it took longer than ${error.seconds} s, so it was stopped. Use rarer words or a "quoted phrase"`);
      throw error;
    } finally {
      worker.waiting--;
    }
  }

  close(): void {
    for (const w of this.workers) w.runner.close();
  }
}
