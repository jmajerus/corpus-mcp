import { servePdfTasks } from "@jmajerus/pdf-text";
import { type PdfTask, runPdfTask } from "./pdf-tasks.js";

/** The worker thread src/pdf-runner.ts starts: one task at a time, answered by id. */
servePdfTasks<PdfTask>(runPdfTask);
