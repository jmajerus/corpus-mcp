import { Worker, parentPort } from "node:worker_threads";

/** A task that ran past its time limit; the worker running it was stopped. */
export class PdfTimeout extends Error {
  constructor(readonly seconds: number) {
    super(`took longer than ${seconds} s`);
  }
}

/** The worker module a runner starts, and Node options for it (["--import", "tsx"] to run a .ts worker). */
export interface WorkerModule { url: URL; execArgv?: string[] }

interface Pending<Task> { id: number; task: Task; resolve: (value: unknown) => void; reject: (error: Error) => void }

/**
 * Runs MuPDF tasks one at a time in a worker thread, so the caller's thread stays free while a file is
 * read. A task past its time limit stops the worker (MuPDF can't be interrupted otherwise) and fails with
 * PdfTimeout; the next task starts a fresh worker. An idle worker is stopped to give its memory back.
 *
 * The worker module is the caller's own: it calls servePdfTasks with a function that runs its tasks
 * (renderPage, thumbnail, extractDocument, or anything else), so each server keeps its own task kinds.
 */
export class PdfRunner<Task = unknown> {
  private worker: Worker | null = null;
  private queue: Pending<Task>[] = [];
  private busy: Pending<Task> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private idle: NodeJS.Timeout | null = null;
  private nextId = 1;

  constructor(private readonly module: WorkerModule, readonly timeoutMs: number, private readonly idleMs = 300_000) {}

  run<T>(task: Task): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ id: this.nextId++, task, resolve: resolve as (value: unknown) => void, reject });
      this.next();
    });
  }

  /** Stops the worker and fails whatever is queued (server shutdown, tests). */
  close(): void {
    for (const p of [...(this.busy ? [this.busy] : []), ...this.queue]) p.reject(new Error("The PDF worker was stopped."));
    this.busy = null;
    this.queue = [];
    this.stop();
  }

  private start(): Worker {
    const worker = new Worker(this.module.url, this.module.execArgv ? { execArgv: this.module.execArgv } : {});
    worker.unref();
    worker.on("message", (message: { id: number; ok: boolean; result?: unknown; error?: string }) => {
      const p = this.busy;
      if (!p || p.id !== message.id) return;
      this.finish();
      if (message.ok) p.resolve(message.result);
      else p.reject(new Error(message.error));
      this.next();
    });
    const lost = (error: Error) => {
      if (this.worker !== worker) return;
      this.worker = null;
      const p = this.busy;
      this.finish();
      p?.reject(error);
      this.next();
    };
    worker.on("error", lost);
    worker.on("exit", (code) => lost(new Error(`The PDF worker stopped (exit code ${code}).`)));
    return worker;
  }

  private next(): void {
    if (this.busy || !this.queue.length) {
      if (!this.busy && !this.queue.length && this.worker && !this.idle) {
        this.idle = setTimeout(() => this.stop(), this.idleMs);
        this.idle.unref();
      }
      return;
    }
    if (this.idle) {
      clearTimeout(this.idle);
      this.idle = null;
    }
    const p = this.queue.shift()!;
    this.busy = p;
    this.worker ??= this.start();
    this.timer = setTimeout(() => {
      if (this.busy !== p) return;
      this.finish();
      this.stop();
      p.reject(new PdfTimeout(Math.round(this.timeoutMs / 1000)));
      this.next();
    }, this.timeoutMs);
    this.timer.unref();
    this.worker.postMessage({ id: p.id, task: p.task });
  }

  private finish(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.busy = null;
  }

  private stop(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const worker = this.worker;
    this.worker = null;
    void worker?.terminate();
  }
}

/** In a worker module: answers a PdfRunner's tasks, one at a time, by id. */
export function servePdfTasks<Task>(run: (task: Task) => unknown): void {
  if (!parentPort) throw new Error("servePdfTasks runs in a worker thread.");
  const port = parentPort;
  port.on("message", ({ id, task }: { id: number; task: Task }) => {
    try {
      port.postMessage({ id, ok: true, result: run(task) });
    } catch (error) {
      port.postMessage({ id, ok: false, error: (error as Error).message });
    }
  });
}
