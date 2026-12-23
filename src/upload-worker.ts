import { servePdfTasks } from "@jmajerus/pdf-text";
import { type ReadUploadTask, readUploadFile } from "./upload-file.js";

/** The worker thread src/pdf-runner.ts starts for files being staged or scanned: one at a time, answered by id. */
servePdfTasks<ReadUploadTask>(readUploadFile);
