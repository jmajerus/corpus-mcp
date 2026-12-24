import { AccessError, authorizeRequest, requestAccessConfig, type RequestAccessConfig } from './http-access.js';
import fs from "node:fs";
import http from "node:http";
import path, { resolve as resolvePath, sep as pathSep } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { JWTVerifyGetKey } from "jose";
import { accessIdentity } from "./access.js";
import { type About, type Deployed, aboutSource } from "./about.js";
import { duplicateGroups, dismissDuplicate, type DuplicateGroupSelection } from "./duplicates.js";
import { DUPLICATES_HTML } from "./web/duplicates.js";
import { startIntakeCheck, stopIntakeCheck } from "./intake-check.js";
import { clearStaging, intakeActivity, intakeRows, listIntake, skipIntakeFiles, skipIntakeStaging, stageIntakeBatch, unskipIntakeFiles } from "./intake.js";
import { OpenBooks } from "./open-books.js";
import { cachedCoverFile } from "./library-covers.js";
import { MAX_UPLOAD_BYTES, stagedCoverFile, listStagedUploads, removeStagedUpload, stageUploadAsync, updateStagedUpload, type UploadSelection } from "./upload.js";
import { INTAKE_HTML } from "./web/intake.js";
import { OPEN_BOOKS_HTML } from "./web/open-books.js";
import { HEALTH_HTML } from "./web/health.js";
import { healthView, latestHealthReport } from "./health.js";
import { type RepairSelection, stageHealthFolder } from "./health-repair.js";
import { UPLOAD_HTML } from "./web/upload.js";
import { metadataCitekeyPreview } from "./metadata-repair.js";
import { adminMetrics } from "./admin.js";
import { adminBook, adminBooks, adminCategories, adminCitekeys, oneOf } from "./adminQueries.js";
import { markBookEditors } from "./creator-roles.js";
import { CALIBRE_FILLS, applyEditorFills, enrichmentReport } from "./enrichment.js";
import { ENRICHMENT_HTML } from "./web/enrichment.js";
import { SearchWorkers } from "./search-runner.js";
import { SEARCH_HTML } from "./web/search.js";
import { MAX_PER_BOOK, isPerBook, searchSettings, setPerBook } from "./search-settings.js";
import { type Config, loadConfig } from "./config.js";
import { JOB_KINDS, type JobCommands, type JobKind, type JobMode, JobRunner, systemCommands } from "./jobs.js";
import { openDataStore, queryChanges } from "./data.js";
import { openDatabase } from "./db.js";
import { BOOK_HTML } from "./web/book.js";
import { BOOKS_HTML } from "./web/books.js";
import { CATEGORIES_HTML, CITEKEYS_HTML, SHELVES_HTML } from "./web/catalog.js";
import { CHANGES_HTML } from "./web/changes.js";
import { DASHBOARD_HTML } from "./web/dashboard.js";
import { JOB_HTML, JOBS_HTML } from "./web/jobs.js";
import { PROPOSALS_HTML } from "./web/proposals.js";
import { READER_HTML } from "./web/quotes.js";
import { type ReaderAdjustRequest, readerRange } from "@jmajerus/reader";
import { forgetWaiting, waitingForCorpus } from "./holdings-worklist.js";
import { QuoteMcpError, adjustReaderQuote, readerQuotes, saveReaderQuote } from "./quoteMcp.js";
import { ABOUT_HTML } from "./web/about.js";
import { TAXONOMY_HTML } from "./web/taxonomy.js";
import { ZOTERO_HTML } from "./web/zotero.js";
import {
  getTagVocabulary, listProposals, normalizeProposalTags, proposeTags, reviewProposal, setBookCategories, tagPlan, taggingWorklist, vocabularyReport,
} from "./tagging.js";
import { VocabularySource } from "./vocabulary.js";
import { addTerm, taxonomyOverview } from "./taxonomy/api.js";
import { TerminologyFollower } from "./taxonomy/terminology.js";
import { replicaStateFile, startDrain } from "./public/drain.js";
import { publishSnapshot } from "./public/snapshot.js";
import { FAVICON_PATHS, favicon } from "./web/favicon.js";
import { coverBook, isPublicPath, renderPublic } from "./public/site.js";
import { coverFile, coversDir } from "./public/covers.js";
import { etagMatches, holdingsBookRows, holdingsBooksResponse } from "./holdings.js";
import { paperCandidatesResponse, paperSignals } from "./papers.js";
import { usePdfWorkers } from "./pdf-runner.js";
import { anchorChanges, cslAnswer, deleteAnchor, storeAnchor, verifyPassage } from "./anchors.js";
import { bookOutline, pinPageLabels } from "./printed-pages.js";
import { timed, watchStalls } from "./stalls.js";
import { type PublicStore, snapshotReader } from "./public/store.js";
import { ZoteroSync, commitPin, linkZotero, zoteroCiteInfo, zoteroReport } from "./zotero.js";
import {
  type BookRow, type Corpus, ToolError, citePassage, corpusStatus, listBooks, listShelves, listTags, pinCitekey, readBook, renderPageAsync,
  getBook, searchLogLine, searchWithSharesAsync, tagCleanupPlan, unpinCitekey,
} from "./tools.js";

const VERSION = "0.2.0";

const INSTRUCTIONS = `Search, read, and cite books in the Calibre libraries (books that are not Zotero attachments; use the Zotero server for those).
Book ids look like "main:42"; any tool that takes a book id also takes the book's citekey (e.g. "nye2011future"). A page has two names: file_page is its 1-based position in the file, and page_label is the number printed on a PDF page, the one to cite. Never pass a printed number as file_page; cite_passage takes page_label too. A PDF with no page-label metadata gets its printed numbering read from its contents and page numbers when they agree well enough (label_source inferred); if not, it has its file positions as page_label in read_book and search, which can differ from the printed numbers, so cite_passage gives it no locator: get_book_outline's page_labels says where page_label comes from (label_source: pdf, inferred, pinned, file, or unpaginated) and suggests the pin that fixes it (pin_page_labels, in another portal; unpaginated: true for a PDF that prints no page numbers). For EPUB and MOBI, file_page is a stable reading location with no printed number; cite those by chapter (the section path). page, the old name for file_page, still works for one release.
Typical flow: search_corpus → read_book around a hit → cite_passage for a CSL JSON item and locator. cite_passage also returns filing data for a reference manager (a BibTeX entry, a valid ISBN, or printed ISBN candidates); once the book is filed there, record the citekey it was given with pin_citekey, which then checks Zotero and says whether the book is matched there.
Quotes are kept in quote-mcp: save one with its add_quote (work = a book id or citekey from here), which checks the words against the book here, and cite it with its cite_quote. This server has no quote tools.`;

const bookId = z.string().describe('Book id from search_corpus or list_books (e.g. "main:42"), or the book\'s citekey');
const page = z.number().int().min(1);
const filePage = (what: string) => page.optional().describe(`${what}: its 1-based position in the file (a physical PDF page; for EPUB and MOBI a reading location, nothing to cite). Not the printed page number`);
const deprecatedPage = (of: string) => page.optional().describe(`Deprecated name for ${of}, kept for one release; pass ${of}`);

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/** Runs a tool body, turning ToolError into an isError result the agent can act on. */
function run(body: () => CallToolResult): CallToolResult {
  try {
    return body();
  } catch (error) {
    if (error instanceof ToolError) return { isError: true, content: [{ type: "text", text: error.message }] };
    throw error;
  }
}

/** run, for a tool body that waits on another server. */
async function runAsync(body: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await body();
  } catch (error) {
    if (error instanceof ToolError) return { isError: true, content: [{ type: "text", text: error.message }] };
    throw error;
  }
}

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export interface ServerOptions {
  /** The HTTP server's Zotero sync, which pin_citekey runs to commit a filing. */
  zotero?: ZoteroSync | null;
  /** Adds the tools that find and request open books. */
  openBooks?: OpenBooks | null;
  /** false: open books can be searched, not requested. */
  openBookRequests?: boolean;
}

/** Adds the Zotero mirror's view of the book to a citation: its item, or a warning before filing a copy. */
function withZotero<T extends { warnings: string[] }>(c: Corpus, bookId: string, cite: T) {
  const info = zoteroCiteInfo(c, getBook(c, bookId));
  if (!info) return cite;
  return { ...cite, zotero: info.zotero, zotero_synced_at: info.synced_at, warnings: info.note ? [...cite.warnings, info.note] : cite.warnings };
}

export function createServer(c: Corpus, options: ServerOptions = {}): McpServer {
  const server = new McpServer({ name: "corpus-mcp", version: VERSION }, { instructions: INSTRUCTIONS });
  // Every tool call is timed (src/stalls.ts), so a slow one shows in the journal with its arguments.
  const register = server.registerTool.bind(server) as (name: string, config: unknown, handler: (...a: unknown[]) => unknown) => unknown;
  (server as unknown as { registerTool: typeof register }).registerTool = (name, config, handler) =>
    register(name, config, (...a: unknown[]) => timed("tool call", name, () => handler(...a), a[0]));

  server.registerTool("search_corpus", {
    title: "Search book text",
    description: "Full-text search over the text of every indexed book. Returns ranked passages with book id, file_page (the position in the file, for read_book and cite_passage), page_kind (\"pdf_page\", or \"location\" for EPUB/MOBI, whose file_page is a reading location and nothing to cite), page_label (the printed page number to cite, PDF only), section, the book's shelves, and a snippet with matches in «». Copies of one file in several libraries count once. So that one book can't fill the page, each book's matches past per_book rank after the other books'; book_matches is how many passages of that book match in all (search it with book_id to see them). has_more says whether more results follow; pass next_offset as offset for them. page repeats file_page under its old name, for one release. Words are ANDed and match their other forms (network finds networks, networking); common words such as the, of and and are dropped unless quoted (dropped_words lists them); put a phrase in double quotes; end a word with * for a prefix match.",
    inputSchema: {
      query: z.string().min(1).describe('Words or "quoted phrases" to find'),
      book_id: bookId.optional().describe("Search within one book"),
      library: z.string().optional().describe("Limit to one Calibre library"),
      shelf: z.string().optional().describe("Limit to one Calibre-Web shelf, by name (see list_shelves)"),
      tag: z.string().optional().describe('Limit to books with this Calibre tag or any tag below it, at any level; vocabulary titles work too ("psychology" or "Psychology" both find social-sciences.psychology.*; see list_tags)'),
      author: z.string().optional().describe("Limit to books whose author contains this text"),
      limit: z.number().int().min(1).max(50).optional().describe("Results to return (default 10)"),
      offset: z.number().int().min(0).optional().describe("Results to skip, for the next page: the previous result's next_offset (default 0)"),
      per_book: z.number().int().min(0).max(MAX_PER_BOOK).optional().describe("Passages per book before its further matches rank after other books'. Omit for the owner's default; 1 to survey many books, higher or 0 (no cap) when depth in the best book matters more. Keep it the same while paging. Ignored with book_id"),
      advanced: z.boolean().optional().describe("Pass query to SQLite FTS5 unchanged (OR, NOT, NEAR(), column filters)"),
    },
    annotations: { title: "Search book text", ...readOnly },
  }, (args) => runAsync(async () => {
    const started = performance.now();
    try {
      const { result, books } = await searchWithSharesAsync(c, args);
      console.error(searchLogLine(args, result, performance.now() - started, books));
      return json(result);
    } catch (error) {
      console.error(searchLogLine(args, error, performance.now() - started));
      throw error;
    }
  }));

  server.registerTool("list_books", {
    title: "List books",
    description: "Look up books by title, author, tag, publisher, ISBN, id, or citekey, optionally on one shelf or under one tag. Returns metadata, shelves, tags, format, page count, citekey (pinned or set in Calibre) and proposed_citekey, and other ids that hold the same file.",
    inputSchema: {
      query: z.string().optional().describe("Text to match; omit to list everything"),
      library: z.string().optional(),
      shelf: z.string().optional().describe("Only books on this Calibre-Web shelf, by name (see list_shelves)"),
      tag: z.string().optional().describe("Only books with this Calibre tag or any tag below it (see list_tags)"),
      include_unindexed: z.boolean().optional().describe("Also list catalogue entries with no readable ebook file"),
      limit: z.number().int().min(1).max(200).optional().describe("Default 25"),
    },
    annotations: { title: "List books", ...readOnly },
  }, (args) => run(() => json(listBooks(c, args))));

  server.registerTool("list_shelves", {
    title: "List shelves",
    description: "Calibre-Web's public shelves (topic collections such as Misinformation), with how many indexed books each holds. Use a shelf name to filter search_corpus or list_books.",
    inputSchema: {},
    annotations: { title: "List shelves", ...readOnly },
  }, () => run(() => json(listShelves(c))));

  server.registerTool("list_tags", {
    title: "List tags",
    description: "Calibre tags (Calibre-Web's Categories) on indexed books, as a tree: \".\" nests tags, and each node counts books with that tag or any tag below it. Use a tag to filter search_corpus or list_books.",
    inputSchema: {
      under: z.string().optional().describe('Show only this tag and the tags below it, e.g. "Social Science"'),
      min_books: z.number().int().min(1).optional().describe("Hide tags on fewer books (default 1)"),
    },
    annotations: { title: "List tags", ...readOnly },
  }, (args) => run(() => json(listTags(c, args))));

  server.registerTool("get_tag_vocabulary", {
    title: "Get tag vocabulary",
    description: "The vocabulary's terms as Calibre tags: ids nested with \".\" (\"social-sciences.psychology.social-psychology\") with their title paths as labels. propose_tags accepts only these, in either form.",
    inputSchema: { under: z.string().optional().describe('Only tags at or below this one, e.g. "social-sciences.psychology" or "Psychology"') },
    annotations: { title: "Get tag vocabulary", ...readOnly },
  }, (args) => run(() => json(getTagVocabulary(c, args))));

  server.registerTool("vocabulary_report", {
    title: "Vocabulary report",
    description: "How Calibre's tags stand against the vocabulary: retired terms still in use (and whether the tags job replaces them automatically), tags shaped like terms that the vocabulary lacks, and books tagged only at a term with narrower terms below it, grouped by term. Use it after a taxonomy change, and to suggest where the taxonomy needs a narrower term; the vocabulary itself is edited only by its owner.",
    inputSchema: {},
    annotations: { title: "Vocabulary report", ...readOnly },
  }, () => run(() => json(vocabularyReport(c))));

  server.registerTool("add_provisional_term", {
    title: "Add a provisional term",
    description: "Propose a new term for the vocabulary to terminology-mcp, when research turns up a subject no existing term fits. Prefer an existing term: check get_tag_vocabulary first. terminology-mcp takes a proposal only when it is copied from a term in a reference vocabulary, so first find one with terminology-mcp's search_terms (e.g. scheme \"loc-classification\", or excludeScheme \"cc-subjects\") and pass it as source. The vocabulary is three levels deep, so parent is a domain or a category. The new term is provisional and usable at once with propose_tags; its owner confirms, merges, or retires it in terminology-mcp. A refusal (no source, a duplicate, too deep) comes back with terminology-mcp's reason; when nothing fits even broadly, leave the term to a person in terminology-mcp's editor.",
    inputSchema: {
      parent: z.string().describe('The term it goes under, as an id or title path, e.g. "social-sciences.psychology" or "Social Sciences › Psychology"'),
      label: z.string().min(1).max(80).describe('Its title, e.g. "Moral Injury"'),
      scope_note: z.string().min(1).max(600).describe("What belongs under the term and what doesn't, in a sentence or two"),
      slug: z.string().optional().describe("Its id segment (lowercase letters, digits, single hyphens); made from the label when omitted"),
      alt_labels: z.array(z.string()).optional().describe("Other names for the same subject"),
      source: z.string().optional().describe("The reference-vocabulary term it is copied from (an id, alias, IRI, or notation from search_terms)"),
      match: z.enum(["closeMatch", "broadMatch", "narrowMatch", "exactMatch", "relatedMatch"]).optional()
        .describe("How the new term relates to source (default closeMatch; broadMatch when the source is wider)"),
      request_id: z.string().max(120).optional().describe("Your own id for this proposal; a retry with the same one returns the original term"),
    },
    annotations: { title: "Add a provisional term", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, (args, extra) => runAsync(async () => json(await addTerm(c, args, accessEmail(extra) ?? "agent"))));

  server.registerTool("tagging_worklist", {
    title: "Get books to tag",
    description: "Indexed books that have no tag proposal yet (and, by default, no vocabulary tag), with title, authors, description, chapter titles, shelves, and existing tags, for choosing vocabulary tags with propose_tags.",
    inputSchema: {
      limit: z.number().int().min(1).max(25).optional().describe("Books to return (default 10)"),
      shelf: z.string().optional().describe("Only books on this Calibre-Web shelf"),
      include_tagged: z.boolean().optional().describe("Also include books that already carry a vocabulary tag"),
    },
    annotations: { title: "Get books to tag", ...readOnly },
  }, (args) => run(() => json(taggingWorklist(c, args))));

  server.registerTool("propose_tags", {
    title: "Propose tags for a book",
    description: "Propose 1-3 vocabulary tags for a book, with a one- or two-sentence rationale. Proposals wait for a person's review on the /review page; nothing is written to Calibre until approved tags are applied.",
    inputSchema: {
      book_id: bookId,
      tags: z.array(z.string()).min(1).max(3).describe("Tags from get_tag_vocabulary, as slugs or titles, most specific first"),
      rationale: z.string().min(1).max(600).describe("Why these tags fit the book"),
    },
    annotations: { title: "Propose tags for a book", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (args, extra) => run(() => {
    const email = extra.requestInfo?.headers["cf-access-authenticated-user-email"];
    return json(proposeTags(c, args, typeof email === "string" ? email : undefined));
  }));

  const accessEmail = (extra: { requestInfo?: { headers: Record<string, unknown> } }) => {
    // Set by Cloudflare Access; informational only, because LAN requests bypass Access.
    const email = extra.requestInfo?.headers["cf-access-authenticated-user-email"];
    return typeof email === "string" ? email : undefined;
  };

  server.registerTool("get_book_outline", {
    title: "Get book outline",
    description: "Metadata and table of contents with where each section starts: file_page (the position in the file, for read_book) and, for PDFs, page_label (the printed number). page repeats file_page under its old name, for one release. For a PDF it also says how far its pages can be trusted: page_labels (source, where page_label comes from: pdf, the PDF's labels; inferred, the printed numbering read from its contents and page numbers; pinned, a pinned numbering; file, its file positions when none is known, never cited; or unpaginated, no printed page numbers: pinned so, or made by a converter such as calibre (detected names it); with the inferred numbering and the pin that would apply it, which for a file PDF is a pin to check, and unpaginated_hint when the PDF may print no page numbers at all) and text_quality (letters the text drops to ligatures, characters with no text). A PDF with no outline gets printed_contents instead, read from the contents it prints, with the file_page each heading starts on. Read this before reading or quoting a long book.",
    inputSchema: { book_id: bookId },
    annotations: { title: "Get book outline", ...readOnly },
  }, ({ book_id }) => run(() => json(bookOutline(c, book_id))));

  server.registerTool("read_book", {
    title: "Read book text",
    description: "Contiguous text for a range of file pages or one outline section, with a header per page naming its file_page and, for PDFs, its page_label (the printed number to cite). Stops at max_chars on a page boundary and says where to continue.",
    inputSchema: {
      book_id: bookId,
      file_page: filePage("First page to read (default 1)"),
      end_file_page: filePage("Last page to read, inclusive (default file_page)"),
      start_page: deprecatedPage("file_page"),
      end_page: deprecatedPage("end_file_page"),
      section: z.string().optional().describe("Outline section title to read instead of a page range"),
      max_chars: z.number().int().min(500).max(40000).optional().describe("Default 12000"),
      skim: z.boolean().optional().describe("Only each page's headings and the first sentence of each paragraph: a long range for a fraction of the characters, to plan what to read in full"),
    },
    annotations: { title: "Read book text", ...readOnly },
  }, (args) => run(() => ({ content: [{ type: "text", text: readBook(c, args) }] })));

  server.registerTool("render_page", {
    title: "Render PDF page",
    description: "A PNG image of one PDF page, for figures, tables, and equations that text extraction garbles. PDF only.",
    inputSchema: {
      book_id: bookId,
      file_page: filePage("The page to render"),
      page: deprecatedPage("file_page"),
      scale: z.number().min(0.5).max(3).optional().describe("Zoom factor (default 1.5)"),
    },
    annotations: { title: "Render PDF page", ...readOnly },
  }, (args) => runAsync(async () => {
    const image = await renderPageAsync(c, args);
    return {
      content: [
        { type: "image", data: image.png, mimeType: "image/png" },
        { type: "text", text: `${args.book_id} file_page ${image.file_page}${image.page_label ? `, page_label ${image.page_label}` : ""} (${image.width}×${image.height})` },
      ],
    };
  }));

  server.registerTool("cite_passage", {
    title: "Cite a book",
    description: "A book's citation as a CSL JSON item (csl), with a CSL locator ({ label: \"page\", locator }) for an optional page range and the reading position (file_page and, for PDFs, page_label). Name the pages by file_page (from search_corpus or read_book) or by page_label (the printed number); a label printed on more than one page is refused. PDF locators use printed page labels; position.label_source says where they come from. EPUB and MOBI file pages are reading locations, not pages, and a PDF with only file positions (label_source file) or unpaginated (pinned so, or made by a converter) has no printed page, so their locator is null (position.section names the chapter) and warnings say what to do. Also returns the citekey and plain filing data: a BibTeX entry built from Calibre's metadata (bibtex), a check-digit-valid ISBN (isbn), and ISBNs printed in the book (isbn_candidates) when Calibre has none, plus warnings about missing metadata. When Calibre has no publication year, the year printed on the book's copyright page is used, with year_source \"printed\" and year_evidence (page and line); confirm it before relying on it. The legacy citation field remains for one release.",
    inputSchema: {
      book_id: bookId,
      file_page: filePage("Where the cited passage starts"),
      end_file_page: filePage("Where it ends, if it spans pages"),
      page_label: z.string().min(1).optional().describe("The printed page number where the passage starts (PDF only), instead of file_page"),
      end_page_label: z.string().min(1).optional().describe("The printed page number where it ends, if it spans pages"),
      page: deprecatedPage("file_page"),
      end_page: deprecatedPage("end_file_page"),
    },
    annotations: { title: "Cite a book", ...readOnly },
  }, (args) => run(() => json(withZotero(c, args.book_id, citePassage(c, args)))));

  server.registerTool("pin_citekey", {
    title: "Pin a book's citekey",
    description: "Record a citekey assigned elsewhere, such as by the reference manager the book was filed in; the last step of filing a book. Pinned keys are stored by Calibre UUID, never change on their own, and are then accepted anywhere a book id is. Any BibTeX-safe key is accepted; a key that doesn't follow this server's rule gets a warning. Then it refreshes the Zotero mirror (through holdings-mcp) and answers with the book's Zotero match: zotero ({ library, key, citekey, matched_by } or null), zotero_state (matched, citekey_differs, not_matched, or not_checked), and zotero_note saying why when it isn't matched. A failed or slow refresh never undoes the pin. Calling it again with the same key re-checks the match.",
    inputSchema: {
      book_id: bookId,
      citekey: z.string().min(1).describe("The citekey the book was given"),
      replace: z.boolean().optional().describe("Replace a different key already pinned to this book"),
    },
    annotations: { title: "Pin a book's citekey", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (args, extra) => runAsync(async () => json(await commitPin(c, args, options.zotero, accessEmail(extra)))));

  server.registerTool("pin_page_labels", {
    title: "Pin a PDF's page numbering",
    description: "Record a PDF's printed page numbering when its page_label is wrong or missing: a PDF with no page-label metadata gets its file positions as labels unless its printed numbering could be read from its contents and page numbers (get_book_outline's page_labels says which, and suggests the pin from the book's contents and folios); a PDF a converter made is taken as unpaginated, which a pin undoes. Give the file_page and the number printed on it (check with render_page); the numbering counts on from there, in arabic or roman as given. Pages before the first range get no label; pass ranges for roman front matter and an arabic body. unpaginated: true says the PDF has no printed page numbers at all (one converted from an e-book or a web page): its pages lose their page_label and quotes from it are cited by chapter. Stored by Calibre UUID and the file it was checked on; verify and cite_passage use it at once, and the next refresh (within about ten minutes) applies it to every page_label and to the quotes saved from the book, which quote-mcp then follows. clear: true goes back to the labels the PDF would have without a pin.",
    inputSchema: {
      book_id: bookId,
      file_page: z.number().int().min(1).optional().describe("A file page whose printed number you have checked (with file_page from read_book or render_page)"),
      page_label: z.string().min(1).optional().describe("The number printed on that page: \"15\", or roman \"xii\""),
      ranges: z.array(z.object({
        file_page: z.number().int().min(1).describe("Where this numbering starts"),
        page_label: z.string().min(1).describe("The number printed there"),
      })).optional().describe("Several numberings, each running to the next (roman front matter, then arabic), instead of file_page and page_label"),
      clear: z.boolean().optional().describe("Remove the pinned numbering"),
      unpaginated: z.boolean().optional().describe("Mark this PDF as having no citable printed page numbers (e.g. converted from an EPUB or web page); quotes from it are cited by chapter/section instead. Not with ranges, file_page and page_label, or clear"),
    },
    annotations: { title: "Pin a PDF's page numbering", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (args, extra) => run(() => json(pinPageLabels(c, args, accessEmail(extra)))));

  const { openBooks } = options;
  if (openBooks) {
    server.registerTool("find_open_books", {
      title: "Find open books",
      description: "Search two catalogues of free books for a subject the library here is thin on: the Open Textbook Library (about 1,900 openly licensed college textbooks) and OAPEN (about 36,000 open-access academic books, most from university presses, in English, German, Italian and other languages). Use it after search_corpus and list_books have shown the gap, not instead of them. It matches words in the title, subjects, authors, and description, so try two or three phrasings; match says whether a book has all the words or only most, and each catalogue's best come in turn. source keeps to one catalogue; language narrows OAPEN's (OTL's are almost all English). book is the id to request; library_book is the copy already held, request where a download already asked for stands, and has_pdf whether the catalogue links a PDF (null: it doesn't say). OAPEN's catalogue is downloaded the first time it is searched, which takes a few minutes; catalogues says when one isn't ready. A book's text can't be searched until it is added. Show the owner the few that fit: they can request one on the admin Open books page, or have it requested with request_open_book, which may be in another portal. The descriptions are the publishers' own.",
      inputSchema: {
        query: z.string().min(1).max(300).describe('The subject, in a few words, e.g. "epidemiology" or "moral injury"'),
        limit: z.number().int().min(1).max(30).optional().describe("Most books (default 10)"),
        source: z.enum(["otl", "oapen"]).optional().describe('"otl" for the Open Textbook Library only, "oapen" for OAPEN only; both when left out'),
        language: z.string().min(2).max(40).optional().describe('Only OAPEN books in this language: "English", "en" or "eng"'),
      },
      annotations: { title: "Find open books", ...readOnly, openWorldHint: true },
    }, (args) => runAsync(async () => json(await openBooks.find(args))));

    if (options.openBookRequests !== false) server.registerTool("request_open_book", {
      title: "Request an open book",
      description: "Download a free book that find_open_books found, for the owner to review. Request only books the owner has said they want. The PDF goes to the Upload page, where the owner checks it and adds it to the library; until then it can't be searched. OAPEN holds most of its books' files, but many textbook publishers refuse automated downloads: then state is manual, and the owner downloads it from links and hands it over on the Open books page. Pass the links on. A download can take minutes; call again with the same book for where it stands, and next says what happens next.",
      inputSchema: {
        book: z.string().regex(/^(?:otl|oapen):\d{1,12}$/).optional().describe('The book\'s id from find_open_books, e.g. "oapen:87674"'),
        otl_id: z.number().int().min(1).optional().describe("The old way to name an Open Textbook Library book, by its number: use book"),
        retry: z.boolean().optional().describe("Try again a download that failed, or that the owner had to do by hand"),
      },
      annotations: { title: "Request an open book", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    }, (args, extra) => runAsync(async () => json(await openBooks.request(args, accessEmail(extra) ?? "agent"))));
  }

  server.registerTool("status", {
    title: "Corpus status",
    description: "Index freshness, book counts by library and format, books that failed, have no text layer, or have no outline, citekey readiness (pinned keys, and books blocked from filing by missing Calibre metadata), and the ISBNs, publication years, authors, and titles books print that Calibre lacks.",
    inputSchema: {},
    annotations: { title: "Corpus status", ...readOnly },
  }, () => run(() => json(corpusStatus(c))));

  return server;
}

export function openCorpus(config: Config): Corpus {
  const db = openDatabase(config.dbPath, { readonly: true });
  const data = openDataStore(config.dataDbPath);
  // Each new vocabulary rewrites stored proposals into its terms (titles to ids, retired ids to their replacement).
  const source = new VocabularySource(config.vocabularyPath, (vocabulary) => {
    const normalized = normalizeProposalTags({ db, data, booksRoot: config.booksRoot, vocabulary });
    if (normalized) console.error(`rewrote ${normalized} tag proposal(s) into the vocabulary's terms`);
  });
  // Both servers can propose terms; only the HTTP server runs the follower's timer.
  const terminology = config.terminology ? new TerminologyFollower(data, source, config.terminology) : undefined;
  return {
    db, data, booksRoot: config.booksRoot, citekeyPreset: config.citekeyPreset, vocabularySource: source, terminology,
    get vocabulary() { return source.current(); },
  };
}

export async function serveStdio(config: Config): Promise<void> {
  const corpus = openCorpus(config);
  // No timer here (the HTTP server keeps the mirror current); pin_citekey still syncs to commit a filing.
  const zotero = config.zotero ? new ZoteroSync(corpus, config.zotero, { quoteMcpUrl: config.admin?.quoteMcpUrl }) : null;
  const openBooks = config.openBooks ? new OpenBooks(corpus, config) : null;
  // Search only: a download would end with this process, and leave its request looking as if it were still
  // running. Recovering such requests here isn't safe, since the HTTP server may be running them.
  await createServer(corpus, { zotero, openBooks, openBookRequests: false }).connect(new StdioServerTransport());
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
}

/** Room for some thousands of paths ticked on the Intake page. */
const INTAKE_PATHS_BYTES = 1024 * 1024;

async function readJson(req: http.IncomingMessage, limit = 64 * 1024): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new ToolError("Request body too large.");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new ToolError("Request body is not JSON.");
  }
}

/** The files a request from the Intake page names, or undefined when it names none. An empty or odd choice is refused. */
async function intakePaths(req: http.IncomingMessage, message: string): Promise<string[] | undefined> {
  const body = await readJson(req, INTAKE_PATHS_BYTES);
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new ToolError(message);
  const { paths } = body as { paths?: unknown };
  if (paths === undefined) return undefined;
  if (!Array.isArray(paths) || !paths.length || paths.some(p => typeof p !== "string")) throw new ToolError(message);
  return paths as string[];
}

async function readBytes(req: http.IncomingMessage, limit = MAX_UPLOAD_BYTES): Promise<Buffer> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new ToolError("Uploaded file exceeds the 250 MB limit.");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export interface WebOptions {
  requestAccess?: RequestAccessConfig;
  /** Access signing keys (tests); production fetches the team's keys. */
  accessKeys?: JWTVerifyGetKey;
  /** Job processes (tests); production runs systemctl and ssh. */
  jobCommands?: JobCommands;
  /** false: no background Zotero sync (tests run it through the job). */
  zoteroTimer?: boolean;
  /** false: no background terminology-mcp follower (tests sync it themselves). */
  terminologyTimer?: boolean;
  /** false: no background rebuild of the public snapshot (tests build it themselves). */
  publishTimer?: boolean;
  /** false: no daily library health check (tests run it through the job). */
  healthTimer?: boolean;
}

interface Web { c: Corpus; config: Config; runner: JobRunner; options: WebOptions; openBooks?: OpenBooks | null; about?: () => Promise<About> }

/**
 * The tag review page, the admin dashboard, and their JSON API. Reads are open on the LAN; every
 * write needs a verified Cloudflare Access identity. These routes send no CORS headers, so another
 * site cannot read them, and writes require a JSON body, which a cross-site form cannot send.
 */
async function serveWeb(web: Web, req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  const { c, config, runner } = web;
  const admin = config.admin!;
  const writer = async () => {
    const result = await accessIdentity(req, admin.access, web.options.accessKeys);
    if ("error" in result) {
      sendJson(res, result.status, { error: result.error });
      return null;
    }
    if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) {
      sendJson(res, 400, { error: "Send JSON." });
      return null;
    }
    return result.identity.email ?? result.identity.subject;
  };
  // The reader's highlights: the book's quotes from quote-mcp, or none, with why, when it can't be asked.
  const quotesForReader = async (book: BookRow, from: number, to: number) => {
    if (!admin.quoteMcpUrl) return { quotes: [], quote_tags: [], quotes_error: "quote-mcp isn't set up here (CORPUS_QUOTE_MCP_URL)." };
    try {
      const { quotes, tags, public_site } = await readerQuotes(admin.quoteMcpUrl, book, from, to, c.data);
      return { quotes, quote_tags: tags, ...(public_site ? { public_site } : {}) };
    }
    catch (error) { if (error instanceof QuoteMcpError) return { quotes: [], quote_tags: [], quotes_error: error.message }; throw error; }
  };
  const html = (body: string) => res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(body);
  try {
    if (req.method !== "GET" && c.writesPaused) throw new ToolError(c.writesPaused);
    // A change here (a pin, a Zotero match) can settle an item holdings-mcp has waiting for us.
    if (req.method !== "GET") forgetWaiting();
    const path = url.pathname;
    const pages: Record<string, string> = {
      "/admin/upload": UPLOAD_HTML, "/admin/intake": INTAKE_HTML, "/admin/open-books": OPEN_BOOKS_HTML, "/admin/health": HEALTH_HTML, "/admin/duplicates": DUPLICATES_HTML, "/admin": DASHBOARD_HTML, "/admin/books": BOOKS_HTML, "/admin/categories": CATEGORIES_HTML, "/admin/citekeys": CITEKEYS_HTML,
      "/admin/proposals": PROPOSALS_HTML, "/admin/shelves": SHELVES_HTML, "/admin/jobs": JOBS_HTML, "/admin/changes": CHANGES_HTML,
      "/admin/zotero": ZOTERO_HTML, "/admin/enrichment": ENRICHMENT_HTML, "/admin/taxonomy": TAXONOMY_HTML, "/admin/about": ABOUT_HTML, "/admin/search": SEARCH_HTML,
    };
    const bookPath = path.match(/^\/api\/books\/([^/]+)(\/categories|\/citekey|\/editors|\/pages|\/quotes|\/metadata|\/metadata-preview|\/cover)?$/);
    const adjustPath = path.match(/^\/api\/books\/([^/]+)\/quotes\/(\d+)$/);
    const uploadItemPath = path.match(/^\/api\/upload\/files\/([^/]+)(\/remove|\/cover)?$/);
    const openBookFile = path.match(/^\/api\/open-books\/((?:otl|oapen)(?::|%3A)\d{1,12})\/file$/i);
    const anchorPath = path.match(/^\/api\/anchors\/(\d+)$/);
    if (req.method === "GET" && path === "/review") res.writeHead(302, { location: "/admin/proposals" }).end();
    else if (req.method === "GET" && pages[path]) html(pages[path]);
    else if (req.method === "GET" && /^\/admin\/books\/[^/]+$/.test(path)) html(BOOK_HTML);
    else if (req.method === "GET" && /^\/admin\/books\/[^/]+\/read$/.test(path)) html(READER_HTML);
    else if (req.method === "GET" && /^\/admin\/quotes(?:\/\d+)?$/.test(path)) {
      // Quotes are kept in quote-mcp: its admin pages, on this request's host with quote-mcp's name.
      const host = String(req.headers.host ?? "");
      // Through the tunnel the request reaches here as http, so the scheme comes from Cloudflare's header.
      const scheme = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() || url.protocol.replace(/:$/, "");
      const base = !admin.quoteMcpUrl ? undefined : /^corpus-mcp[.:]/.test(host) ? `${scheme}://${host.replace(/^corpus-mcp/, "quote-mcp")}` : admin.quoteMcpUrl;
      if (!base) sendJson(res, 404, { error: "Quotes are kept in quote-mcp, which isn't set up here (CORPUS_QUOTE_MCP_URL)." });
      else res.writeHead(302, { location: base + path + url.search }).end();
    }
    else if (req.method === "GET" && path === "/admin/holdings-worklist") {
      // Dismissing a waiting item is done on holdings-mcp's worklist, on this request's host with holdings-mcp's name.
      const host = String(req.headers.host ?? "");
      const scheme = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() || url.protocol.replace(/:$/, "");
      const base = !admin.holdingsUrl ? undefined : /^corpus-mcp[.:]/.test(host) ? `${scheme}://${host.replace(/^corpus-mcp/, "holdings-mcp")}` : admin.holdingsUrl;
      if (!base) sendJson(res, 404, { error: "holdings-mcp isn't set up here (CORPUS_HOLDINGS_URL)." });
      else res.writeHead(302, { location: base + "/worklist?owner=corpus-mcp" }).end();
    }
    else if (req.method === "GET" && bookPath?.[2] === "/cover") {
      const book = getBook(c, decodeURIComponent(bookPath[1]));
      const folder = c.db.prepare("SELECT folder FROM books WHERE id=?").pluck().get(book.id) as string;
      const cover = resolvePath(config.booksRoot, folder, "cover.jpg");
      if (!cover.startsWith(resolvePath(config.booksRoot) + pathSep)) throw new ToolError("Invalid cover path.");
      if (fs.existsSync(cover)) res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "private, max-age=300" }).end(fs.readFileSync(cover));
      else if (book.format === "pdf") {
        const image = await renderPageAsync(c, { book_id: book.id, file_page: 1, scale: 1 });
        res.writeHead(200, { "content-type": "image/png", "cache-control": "private, max-age=300" }).end(Buffer.from(image.png, "base64"));
      } else sendJson(res, 404, { error: "No cover image is available yet." });
    }
    else if (req.method === "GET" && bookPath?.[2] === "/pages") {
      const book = getBook(c, decodeURIComponent(bookPath[1]));
      if (book.status !== "indexed" || !book.page_count) throw new ToolError(`${book.id} has no indexed text.`);
      const { start, end } = readerRange(book.page_count, url.searchParams.get("start"), url.searchParams.get("count"));
      const pages = c.db.prepare("SELECT page_index, label, section_path, text, separator_before FROM pages WHERE book_id = ? AND page_index BETWEEN ? AND ? ORDER BY page_index")
        .all(book.id, start - 1, end - 1) as { page_index: number; label: string | null; section_path: string | null; text: string; separator_before: string | null }[];
      sendJson(res, 200, {
        book_id: book.id, title: book.title, authors: JSON.parse(book.authors), page_count: book.page_count, page_kind: book.reflowable ? "location" : "pdf_page",
        // A new quote inherits these unless it is given its own.
        categories: (JSON.parse(book.tags) as string[]).filter((t) => c.vocabulary.has(t)),
        outline: c.db.prepare("SELECT level, title, start_page FROM outline WHERE book_id = ? AND level <= 1 AND start_page IS NOT NULL ORDER BY ord").all(book.id)
          .map((o) => ({ ...(o as { level: number; title: string; start_page: number }), page: (o as { start_page: number }).start_page + 1 })),
        start, end,
        pages: pages.map((p) => ({ page: p.page_index + 1, label: p.label, section: p.section_path, text: p.text, separator_before: p.separator_before })),
        ...(await quotesForReader(book, start - 1, end - 1)),
      });
    }
    else if (req.method === "POST" && bookPath?.[2] === "/quotes") {
      const by = await writer();
      if (by === null) return;
      if (!admin.quoteMcpUrl) throw new ToolError("Saving quotes needs quote-mcp (CORPUS_QUOTE_MCP_URL).");
      const book = getBook(c, decodeURIComponent(bookPath[1]));
      const body = (await readJson(req)) as { text?: string; page?: number; comment?: string; tags?: unknown; request_id?: string };
      if (!body.text) throw new ToolError("Send text.");
      sendJson(res, 200, await saveReaderQuote(admin.quoteMcpUrl, book, {
        text: body.text, page: body.page, comment: body.comment || undefined, tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined, request_id: body.request_id,
      }, by));
    }
    else if (req.method === "POST" && adjustPath) {
      const by = await writer();
      if (by === null) return;
      if (!admin.quoteMcpUrl) throw new ToolError("Moving a quote's ends needs quote-mcp (CORPUS_QUOTE_MCP_URL).");
      const book = getBook(c, decodeURIComponent(adjustPath[1]));
      const body = (await readJson(req)) as Partial<ReaderAdjustRequest>;
      if (!body.text || !body.was || !body.at) throw new ToolError("Send text, was, and at.");
      sendJson(res, 200, await adjustReaderQuote(admin.quoteMcpUrl, book, Number(adjustPath[2]), { text: body.text, was: body.was, at: body.at, request_id: body.request_id ?? "" }, by, c.data));
    }
    else if (req.method === "GET" && /^\/admin\/jobs\/\d+$/.test(path)) html(JOB_HTML);
    else if (req.method === "GET" && path === "/api/duplicates") sendJson(res, 200, {
      ...duplicateGroups(c, config.shelvesLibrary, url.searchParams.get("dismissed") === "1"),
      last_scan: c.db.prepare("SELECT value FROM meta WHERE key='last_scan'").pluck().get() ?? null,
      calibre_web_url: admin.calibreWebUrl ?? null, writable_library: config.shelvesLibrary,
    });
    else if (req.method === "POST" && path === "/api/duplicates/review") {
      const by = await writer(); if (by === null) return;
      const body = await readJson(req) as {ids?:unknown;fingerprint?:unknown;reopen?:unknown};
      if (!Array.isArray(body.ids) || body.ids.length !== 2 || !body.ids.every(x=>typeof x === "string") || typeof body.fingerprint !== "string") throw new ToolError("Review a duplicate pair first.");
      sendJson(res, 200, dismissDuplicate(c, config.shelvesLibrary, body.ids, body.fingerprint, body.reopen === true, by));
    }
    else if (req.method === "POST" && path === "/api/duplicates/preview") {
      const by = await writer(); if (by === null) return;
      const body = await readJson(req) as {groups?:unknown};
      const valid = (g: any) => g && typeof g.keep === "string" && Array.isArray(g.remove) && g.remove.every((x: unknown) => typeof x === "string")
        && g.fingerprints && typeof g.fingerprints === "object" && (g.discard_conflicts === undefined || typeof g.discard_conflicts === "boolean");
      if (!body || !Array.isArray(body.groups) || !body.groups.length || !body.groups.every(valid)) throw new ToolError("Choose a keeper and the records to trash first.");
      sendJson(res,202,{id:runner.start("duplicates","preview",{duplicates:body.groups as DuplicateGroupSelection[]},by)});
    }
    else if (req.method === "GET" && path === "/api/upload") {
      sendJson(res, 200, listStagedUploads(c, config));
    }
    else if (req.method === "GET" && path === "/api/health") {
      sendJson(res, 200, healthView(c, config.shelvesLibrary));
    }
    else if (req.method === "GET" && path === "/api/intake/progress") sendJson(res, 200, intakeActivity(c));
    else if (req.method === "GET" && path === "/api/intake") {
      const p = url.searchParams;
      sendJson(res, 200, listIntake(c, config, {
        status: p.get("status") ?? undefined,
        check: p.get("check") ?? undefined,
        q: p.get("q") ?? undefined,
        limit: p.has("limit") ? Number(p.get("limit")) : undefined,
        offset: p.has("offset") ? Number(p.get("offset")) : undefined,
      }));
    }
    else if (req.method === "POST" && path === "/api/intake/rows") {
      // Reads only: POST because the paths can be too long for a URL.
      const paths = await intakePaths(req, "Name the files to show.");
      if (!paths) throw new ToolError("Name the files to show.");
      sendJson(res, 200, intakeRows(c, paths));
    }
    else if (req.method === "POST" && path === "/api/health/repair") {
      // A preview of the repairs ticked on the Library health page; worked out again from the latest report.
      const by = await writer(); if (by === null) return;
      const body = (await readJson(req)) as { backups?: unknown; folders?: unknown; records?: unknown };
      const folders = body.folders ?? [], records = body.records ?? [];
      if (!Array.isArray(folders) || folders.some(f => typeof f !== "string")) throw new ToolError("folders must be a list of folder paths.");
      if (!Array.isArray(records) || records.some(r => !r || typeof r !== "object" || typeof (r as { book_id?: unknown }).book_id !== "string"
        || ((r as { keeper?: unknown }).keeper != null && typeof (r as { keeper?: unknown }).keeper !== "string"))) throw new ToolError("records must be a list of { book_id, keeper }.");
      const repair: RepairSelection = { backups: body.backups === true, folders: folders as string[], records: records as RepairSelection["records"] };
      sendJson(res, 202, { id: runner.start("repair", "preview", { repair }, by) });
    }
    else if (req.method === "POST" && path === "/api/health/stage") {
      const by = await writer(); if (by === null) return;
      const body = (await readJson(req)) as { path?: unknown };
      if (typeof body.path !== "string" || !body.path) throw new ToolError("Name the folder to stage.");
      sendJson(res, 200, stageHealthFolder(c, config, body.path, by));
    }
    else if (req.method === "GET" && path === "/api/search/settings") sendJson(res, 200, searchSettings(c.data));
    else if (req.method === "POST" && path === "/api/search/settings") {
      const by = await writer(); if (by === null) return;
      const { per_book } = (await readJson(req)) as { per_book?: unknown };
      if (!isPerBook(per_book)) throw new ToolError(`per_book must be a whole number from 0 (no cap) to ${MAX_PER_BOOK}.`);
      sendJson(res, 200, setPerBook(c.data, per_book, by));
    }
    else if (req.method === "GET" && path === "/api/search") {
      // A trial search for /admin/search; not logged, so the journal keeps only real ones.
      const p = url.searchParams, number = (name: string) => (p.get(name) ? Number(p.get(name)) : undefined);
      const limit = number("limit");
      if (limit !== undefined && !Number.isInteger(limit)) throw new ToolError("limit must be a whole number.");
      const { result, books } = await searchWithSharesAsync(c, { query: p.get("q") ?? "", per_book: number("per_book"), limit });
      sendJson(res, 200, { ...result, books });
    }
    else if (req.method === "GET" && path === "/api/enrichment") sendJson(res, 200, enrichmentReport(c, config));
    else if (req.method === "POST" && path === "/api/enrichment/fill") {
      // A preview of one kind of fill for the books ticked; its values are worked out again on the server.
      const by = await writer(); if (by === null) return;
      const body = (await readJson(req)) as { kind?: unknown; books?: unknown };
      if (!(CALIBRE_FILLS as readonly unknown[]).includes(body.kind)) throw new ToolError(`Choose one of: ${CALIBRE_FILLS.join(", ")}.`);
      if (!Array.isArray(body.books) || !body.books.length || body.books.some(b => typeof b !== "string")) throw new ToolError("Tick the books to fill.");
      sendJson(res, 202, { id: runner.start("fill", "preview", { fill: (body.books as string[]).map(book_id => ({ book_id, fields: [body.kind as string] })) }, by) });
    }
    else if (req.method === "POST" && path === "/api/enrichment/editors") {
      const by = await writer(); if (by === null) return;
      const body = (await readJson(req)) as { books?: unknown };
      sendJson(res, 200, applyEditorFills(c, config, body.books as string[], by));
    }
    else if (req.method === "POST" && path === "/api/intake/scan") {
      const by = await writer(); if (by === null) return;
      await readJson(req);
      sendJson(res, 202, { id: runner.start("intake", "apply", {}, by) });
    }
    else if (req.method === "POST" && path === "/api/intake/check") {
      const by = await writer(); if (by === null) return;
      sendJson(res, 202, startIntakeCheck(c, config, await intakePaths(req, "Choose files to check.")));
    }
    else if (req.method === "POST" && path === "/api/intake/check/stop") {
      const by = await writer(); if (by === null) return;
      await readJson(req);
      sendJson(res, 200, stopIntakeCheck(c));
    }
    else if (req.method === "POST" && path === "/api/intake/stage") {
      const by = await writer(); if (by === null) return;
      const paths = await intakePaths(req, "Choose files to stage.");
      sendJson(res, 200, await stageIntakeBatch(c, config, by, { paths }));
    }
    else if (req.method === "POST" && path === "/api/intake/skip") {
      const by = await writer(); if (by === null) return;
      const paths = await intakePaths(req, "Choose files to leave on the NAS.");
      if (!paths) throw new ToolError("Choose files to leave on the NAS.");
      sendJson(res, 200, skipIntakeFiles(c, config, paths));
    }
    else if (req.method === "POST" && path === "/api/intake/unskip") {
      const by = await writer(); if (by === null) return;
      const paths = await intakePaths(req, "Choose files to offer again.");
      if (!paths) throw new ToolError("Choose files to offer again.");
      sendJson(res, 200, unskipIntakeFiles(c, config, paths));
    }
    else if (req.method === "GET" && path === "/api/open-books" && !web.openBooks) sendJson(res, 200, { enabled: false, requests: [] });
    else if ((path === "/api/open-books" || path.startsWith("/api/open-books/")) && !web.openBooks) throw new ToolError("Open books are off (CORPUS_OPEN_BOOKS=off).");
    else if (req.method === "GET" && path === "/api/open-books") {
      const query = url.searchParams.get("q")?.trim();
      const limit = Math.min(Math.max(Math.trunc(Number(url.searchParams.get("limit"))) || 20, 1), 50);
      const source = url.searchParams.get("source"), language = url.searchParams.get("language")?.trim().slice(0, 40);
      sendJson(res, 200, { enabled: true, requests: web.openBooks!.list(), ...(query ? { found: await web.openBooks!.find({
        query: query.slice(0, 300), limit, ...(source === "otl" || source === "oapen" ? { source } : {}), ...(language ? { language } : {}) }) } : {}) });
    }
    else if (req.method === "POST" && (path === "/api/open-books/request" || path === "/api/open-books/dismiss")) {
      const by = await writer(); if (by === null) return;
      const body = (await readJson(req)) as { book?: unknown };
      if (typeof body?.book !== "string" || !body.book) throw new ToolError("Choose a book.");
      const book = body.book;
      sendJson(res, 200, path.endsWith("/dismiss") ? web.openBooks!.dismiss(book) : await web.openBooks!.request({ book, retry: true }, by, { person: true, waitMs: 0 }));
    }
    else if (req.method === "POST" && openBookFile) {
      const auth = await accessIdentity(req, admin.access, web.options.accessKeys);
      if ("error" in auth) { sendJson(res, auth.status, { error: auth.error }); return; }
      // A type a cross-site form can't send, as for /api/upload/files.
      if (!String(req.headers["content-type"] ?? "").startsWith("application/octet-stream")) { sendJson(res, 400, { error: "Send application/octet-stream." }); return; }
      sendJson(res, 201, await web.openBooks!.attach(decodeURIComponent(openBookFile[1]), await readBytes(req), auth.identity.email ?? auth.identity.subject));
    }
    else if (req.method === "POST" && path === "/api/upload/files") {
      const auth = await accessIdentity(req, admin.access, web.options.accessKeys);
      if ("error" in auth) { sendJson(res, auth.status, { error: auth.error }); return; }
      const by = auth.identity.email ?? auth.identity.subject;
      const contentType = String(req.headers["content-type"] ?? "");
      if (contentType.startsWith("application/octet-stream")) {
        const rawHeader = req.headers["x-upload-filename"];
        if (typeof rawHeader !== "string" || !rawHeader.trim()) throw new ToolError("Send the file name in the x-upload-filename header.");
        let filename: string;
        try { filename = decodeURIComponent(rawHeader); } catch { filename = rawHeader; }
        const data = await readBytes(req);
        sendJson(res, 201, await stageUploadAsync(c, config, filename, data, by));
      } else {
        sendJson(res, 400, { error: "Send application/octet-stream with the x-upload-filename header." });
      }
    }
    else if (req.method === "GET" && uploadItemPath?.[2] === "/cover") {
      const cover = stagedCoverFile(config, decodeURIComponent(uploadItemPath[1]));
      if (cover && fs.existsSync(cover.file)) res.writeHead(200, { "content-type": cover.type, "cache-control": "private, max-age=60" }).end(fs.readFileSync(cover.file));
      else sendJson(res, 404, { error: "No cover found for that file." });
    }
    else if (req.method === "POST" && uploadItemPath && !uploadItemPath[2]) {
      const by = await writer(); if (by === null) return;
      const body = (await readJson(req)) as Record<string, unknown>;
      sendJson(res, 200, updateStagedUpload(c, config, decodeURIComponent(uploadItemPath[1]), body));
    }
    else if (req.method === "POST" && uploadItemPath?.[2] === "/remove") {
      const by = await writer(); if (by === null) return;
      await readJson(req);
      const id = decodeURIComponent(uploadItemPath[1]);
      const removed = removeStagedUpload(config, id);
      skipIntakeStaging(c.data, id);
      sendJson(res, 200, removed);
    }
    else if (req.method === "POST" && path === "/api/upload/clear") {
      const by = await writer(); if (by === null) return;
      await readJson(req);
      sendJson(res, 200, clearStaging(c, config));
    }
    else if (req.method === "POST" && path === "/api/upload/preview") {
      const by = await writer(); if (by === null) return;
      const body = (await readJson(req)) as { items?: unknown };
      if (!body || !Array.isArray(body.items) || !body.items.length) throw new ToolError("Select at least one staged file to upload.");
      sendJson(res, 202, { id: runner.start("upload", "preview", { upload: body.items as UploadSelection[] }, by) });
    }
    else if (req.method === "GET" && path === "/api/books") {
      const p = url.searchParams;
      const text = (name: string) => p.get(name)?.trim() || undefined;
      sendJson(res, 200, adminBooks(c, {
        metadata: oneOf(p.get("metadata"), ["repair"] as const), q: text("q"), library: text("library"), format: text("format"), status: text("status"), shelf: text("shelf"), tag: text("tag"),
        category: oneOf(p.get("category"), ["uncategorized", "categorized", "pending", "not_applied"] as const),
        citekey: oneOf(p.get("citekey"), ["calibre", "pinned", "ready", "blocked"] as const),
        isbn: oneOf(p.get("isbn"), ["valid", "invalid", "printed", "none"] as const),
        year: oneOf(p.get("year"), ["calibre", "printed", "none"] as const),
        author: oneOf(p.get("author"), ["calibre", "printed", "none", "merged"] as const),
        problem: oneOf(p.get("problem"), ["failed", "no_file", "no_text", "no_outline"] as const),
        sort: oneOf(p.get("sort"), ["title", "year", "id"] as const),
        limit: p.has("limit") ? Number(p.get("limit")) : undefined, offset: p.has("offset") ? Number(p.get("offset")) : undefined,
      }, config.shelvesLibrary));
    } else if (req.method === "GET" && bookPath && !bookPath[2]) sendJson(res, 200, adminBook(c, config, decodeURIComponent(bookPath[1])));
    else if (req.method === "POST" && bookPath?.[2] === "/metadata-preview") {
      const by = await writer(); if (by === null) return;
      const body = await readJson(req) as {title?:unknown;authors?:unknown;year?:unknown;before?:unknown};
      sendJson(res,200,metadataCitekeyPreview(c,config.shelvesLibrary,{book_id:decodeURIComponent(bookPath[1]),title:body?.title,authors:body?.authors,year:body?.year,before:body?.before}));
    }
    else if (req.method === "POST" && bookPath?.[2] === "/metadata") {
      const by = await writer();
      if (by === null) return;
      const body = await readJson(req) as { title?: unknown; authors?: unknown; year?: unknown; before?: unknown };
      const id = runner.start("metadata", "apply", { metadata: { book_id: decodeURIComponent(bookPath[1]), title: body?.title, authors: body?.authors, year: body?.year, before: body?.before } }, by);
      sendJson(res, 202, { id });
    }
    else if (req.method === "POST" && bookPath?.[2] === "/categories") {
      const by = await writer();
      if (by === null) return;
      const body = (await readJson(req)) as { tags?: unknown; note?: string };
      if (!Array.isArray(body.tags)) throw new ToolError("Send the book's complete set of categories as tags: [].");
      sendJson(res, 200, setBookCategories(c, { book_id: decodeURIComponent(bookPath[1]), tags: body.tags.map(String), note: body.note }, by));
    } else if (req.method === "POST" && bookPath?.[2] === "/editors") {
      const by = await writer();
      if (by === null) return;
      const body = (await readJson(req)) as { editors?: unknown };
      if (!Array.isArray(body.editors)) throw new ToolError("Send the book's editors as editors: [] (an empty list clears them).");
      sendJson(res, 200, markBookEditors(c, decodeURIComponent(bookPath[1]), body.editors.map(String), by));
    } else if (req.method === "POST" && bookPath?.[2] === "/citekey") {
      const by = await writer();
      if (by === null) return;
      const body = (await readJson(req)) as { citekey?: string | null; replace?: boolean };
      const bookId = decodeURIComponent(bookPath[1]);
      sendJson(res, 200, body.citekey ? pinCitekey(c, { book_id: bookId, citekey: body.citekey, replace: body.replace }, by, "admin") : unpinCitekey(c, bookId, by));
    } else if (req.method === "GET" && path === "/api/categories") sendJson(res, 200, adminCategories(c));
    else if (req.method === "GET" && path === "/api/vocabulary/report") sendJson(res, 200, vocabularyReport(c));
    else if (req.method === "GET" && path === "/api/citekeys") sendJson(res, 200, adminCitekeys(c));
    else if (req.method === "GET" && path === "/api/zotero") sendJson(res, 200, zoteroReport(c, config.zotero));
    else if (req.method === "POST" && path === "/api/zotero/link") {
      const by = await writer();
      if (by === null) return;
      const body = (await readJson(req)) as { book_id?: string; key?: string; action?: string };
      if (!body.book_id || !body.key) throw new ToolError("Send book_id, key, and action.");
      sendJson(res, 200, linkZotero(c, { book_id: body.book_id, key: body.key, action: oneOf(body.action ?? "", ["confirm", "reject", "clear"] as const) ?? "confirm" }, by));
    }
    else if (req.method === "GET" && path === "/api/shelves") sendJson(res, 200, listShelves(c));
    else if (req.method === "POST" && (path === "/api/verify" || path === "/api/anchors")) {
      // LAN only (see the HTTP server); JSON, which a cross-site form can't send.
      if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return sendJson(res, 400, { error: "Send JSON." });
      const body = await readJson(req);
      const answer = path === "/api/verify"
        ? verifyPassage(c, { excludeTags: config.excludeTags, zoteroLibrary: config.zotero?.library }, body)
        : storeAnchor(c, { excludeTags: config.excludeTags, zoteroLibrary: config.zotero?.library }, body);
      sendJson(res, answer.status, answer.body);
    } else if (req.method === "GET" && path === "/api/anchors/changes") {
      const answer = anchorChanges(c, url.searchParams.get("since"));
      sendJson(res, answer.status, answer.body);
    } else if (req.method === "DELETE" && anchorPath) {
      const answer = deleteAnchor(c, Number(anchorPath[1]));
      if (answer.status === 204) res.writeHead(204, { "cache-control": "no-store" }).end();
      else sendJson(res, answer.status, answer.body);
    }
    else if (req.method === "GET" && path === "/api/csl") {
      const answer = cslAnswer(c, { excludeTags: config.excludeTags, zoteroLibrary: config.zotero?.library }, url.searchParams.get("book"));
      sendJson(res, answer.status, answer.body);
    }
    else if (req.method === "GET" && path === "/api/holdings/books") {
      const { body, etag } = holdingsBooksResponse(c, { excludeTags: config.excludeTags, zoteroLibrary: config.zotero?.library });
      const headers = { "content-type": "application/json", "cache-control": "no-cache", etag };
      if (etagMatches(req.headers["if-none-match"], etag)) res.writeHead(304, headers).end();
      else res.writeHead(200, headers).end(body);
    }
    else if (req.method === "GET" && path === "/api/papers/candidates") {
      const { body, etag } = paperCandidatesResponse(c, { excludeTags: config.excludeTags, zoteroLibrary: config.zotero?.library });
      const headers = { "content-type": "application/json", "cache-control": "no-cache", etag };
      if (etagMatches(req.headers["if-none-match"], etag)) res.writeHead(304, headers).end();
      else res.writeHead(200, headers).end(body);
    }
    else if (req.method === "GET" && /^\/api\/papers\/candidates\/[^/]+\/file$/.test(path)) {
      // The PDF of a current candidate only, for zotero-mcp to attach to the item papers-mcp files.
      const uuid = decodeURIComponent(path.split("/")[4]);
      const book = holdingsBookRows(c, config.excludeTags, "uuid = ?", uuid)[0];
      const file = book && paperSignals(book) && book.file_path ? resolvePath(config.booksRoot, book.file_path) : null;
      if (!file || !file.startsWith(resolvePath(config.booksRoot) + pathSep) || !fs.existsSync(file)) sendJson(res, 404, { error: "No paper candidate with that Calibre UUID." });
      else {
        res.writeHead(200, { "content-type": "application/pdf", "content-length": fs.statSync(file).size, "content-disposition": `attachment; filename="${uuid}.pdf"`, ...(book.sha256 ? { etag: `"${book.sha256}"` } : {}) });
        fs.createReadStream(file).pipe(res);
      }
    }
    else if (req.method === "GET" && path === "/api/changes") {
      const p = url.searchParams;
      const text = (name: string) => p.get(name)?.trim() || undefined;
      sendJson(res, 200, queryChanges(c.data, {
        since: text("since"), until: text("until"), kinds: p.getAll("kind"), sources: p.getAll("source"), q: text("q"), tag: text("tag"),
        job: p.has("job") ? Number(p.get("job")) || undefined : undefined, actor: text("actor"),
        limit: p.has("limit") ? Number(p.get("limit")) : undefined, offset: p.has("offset") ? Number(p.get("offset")) : undefined,
      }));
    }
    else if (req.method === "GET" && path === "/api/about" && web.about) sendJson(res, 200, await web.about());
    else if (req.method === "GET" && path === "/api/whoami") {
      const result = await accessIdentity(req, admin.access, web.options.accessKeys);
      sendJson(res, 200, "error" in result ? { can_write: false, reason: result.error } : { can_write: true, identity: result.identity });
    } else if (req.method === "GET" && path === "/api/vocabulary") sendJson(res, 200, getTagVocabulary(c));
    else if (req.method === "GET" && path === "/api/taxonomy") sendJson(res, 200, taxonomyOverview(c));
    else if (req.method === "GET" && path === "/api/tag-proposals") {
      const number = (name: string) => (url.searchParams.has(name) ? Number(url.searchParams.get(name)) : undefined);
      sendJson(res, 200, listProposals(c, { status: url.searchParams.get("status") ?? undefined, limit: number("limit"), offset: number("offset") }));
    } else if (req.method === "POST" && path.startsWith("/api/tag-proposals/")) {
      const by = await writer();
      if (by === null) return;
      const body = (await readJson(req)) as { action?: string; tags?: unknown };
      const tags = Array.isArray(body.tags) ? body.tags.map(String) : undefined;
      sendJson(res, 200, reviewProposal(c, decodeURIComponent(path.slice("/api/tag-proposals/".length)), { action: body.action as "approve", tags }, by));
    } else if (req.method === "GET" && path === "/api/tag-plan") {
      sendJson(res, 200, tagPlan(c, url.searchParams.get("library") ?? config.shelvesLibrary));
    } else if (req.method === "GET" && path === "/api/tag-cleanup-plan") {
      // ?also=<tag> (repeatable) removes further tags the hygiene rules do not flag.
      sendJson(res, 200, tagCleanupPlan(c, url.searchParams.get("library") ?? config.shelvesLibrary, url.searchParams.getAll("also")));
    } else if (req.method === "GET" && path === "/api/admin/metrics") {
      sendJson(res, 200, await adminMetrics(c, config, VERSION));
    } else if (req.method === "GET" && path === "/api/admin/waiting") {
      // holdings-mcp's worklist items waiting for corpus-mcp; ?book=<id> keeps that book's, and ?fresh=1 skips
      // the cache (a page asking again after a change here or a dismissal on holdings' worklist).
      if (url.searchParams.get("fresh")) forgetWaiting();
      const waiting = admin.holdingsUrl ? await waitingForCorpus(c, admin.holdingsUrl) : { items: [], off: true };
      const book = url.searchParams.get("book");
      sendJson(res, 200, book ? { ...waiting, items: waiting.items.filter((i) => i.book?.id === book) } : waiting);
    } else if (req.method === "GET" && path === "/api/admin/jobs") {
      sendJson(res, 200, { kinds: JOB_KINDS, ...runner.list(Math.min(Math.max(Number(url.searchParams.get("limit")) || 30, 1), 500)) });
    } else if (req.method === "GET" && path.startsWith("/api/admin/covers/")) {
      const cover = cachedCoverFile(config, path.slice("/api/admin/covers/".length));
      if (cover) res.writeHead(200, { "content-type": cover.type, "cache-control": "private, max-age=3600" }).end(fs.readFileSync(cover.file));
      else sendJson(res, 404, { error: "No such cover." });
    } else if (req.method === "GET" && /^\/api\/admin\/jobs\/\d+$/.test(path)) {
      sendJson(res, 200, runner.get(Number(path.split("/").at(-1))));
    } else if (req.method === "POST" && path === "/api/admin/jobs") {
      const by = await writer();
      if (by === null) return;
      const body = (await readJson(req)) as { kind?: string; mode?: string; preview_of?: number; also?: unknown; books?: unknown };
      const also = Array.isArray(body.also) ? body.also.map(String).filter(Boolean) : undefined;
      const books = Array.isArray(body.books) ? body.books.map(String) : undefined;
      const id = runner.start(body.kind as JobKind, (body.mode ?? "apply") as JobMode, { previewOf: body.preview_of, also, books }, by);
      sendJson(res, 202, { id });
    } else sendJson(res, 404, { error: "Not found." });
  } catch (error) {
    if (error instanceof ToolError) sendJson(res, 400, { error: error.message });
    else if (error instanceof QuoteMcpError) sendJson(res, 502, { error: error.message });
    else {
      console.error("web request failed", error);
      sendJson(res, 500, { error: "Internal error." });
    }
  }
}

/** What tools/deploy.mjs last installed (branch, pull request, commit), written beside data.db after the restart, so read per request. */
function readDeployed(config: Config): unknown {
  try {
    return JSON.parse(fs.readFileSync(path.join(path.dirname(config.dataDbPath), "deployed.json"), "utf8"));
  } catch {
    return null;
  }
}

/**
 * A public page from the snapshot, for GET and HEAD. With no snapshot yet, a page that says how to build
 * one. Public pages may be cached, unlike the admin pages.
 */
async function servePublic(read: () => PublicStore | null, req: http.IncomingMessage, res: http.ServerResponse, url: URL, preview = false): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD" }).end();
    return;
  }
  const store = read();
  if (!store) {
    res.writeHead(503, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" })
      .end("The public catalogue hasn't been built yet. Run \"corpus-mcp publish\", or wait for the server's next rebuild.");
    return;
  }
  try {
    const out = await renderPublic(store, url.pathname, url.searchParams, { preview });
    if (!out) {
      res.writeHead(404).end();
      return;
    }
    const headers: Record<string, string> = { "content-type": out.type, "cache-control": "public, max-age=300" };
    if (out.etag) {
      headers.etag = out.etag;
      if (req.headers["if-none-match"] === out.etag) {
        res.writeHead(304, headers).end();
        return;
      }
    }
    res.writeHead(out.status, headers).end(req.method === "HEAD" ? undefined : out.body);
  } catch (error) {
    console.error("public page failed", error);
    if (!res.headersSent) res.writeHead(500).end();
  }
}

/**
 * A book's cover thumbnail on the public port, from the cache beside the snapshot: the one the snapshot
 * names, so the preview shows what goes out next.
 */
async function servePublicCover(read: () => PublicStore | null, snapshotFile: string, id: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD" }).end();
    return;
  }
  try {
    const stamp = (await read()?.first<{ cover: string | null }>("SELECT cover FROM books WHERE id = ?", id))?.cover;
    const file = stamp ? coverFile(coversDir(snapshotFile), stamp) : null;
    if (!file || !fs.existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    const etag = `"${stamp}"`;
    const headers = { "content-type": "image/jpeg", "cache-control": "public, max-age=86400", etag };
    if (req.headers["if-none-match"] === etag) res.writeHead(304, headers).end();
    else res.writeHead(200, headers).end(req.method === "HEAD" ? undefined : fs.readFileSync(file));
  } catch (error) {
    console.error("public cover failed", error);
    if (!res.headersSent) res.writeHead(500).end();
  }
}

/** The request's URL, or null after answering 400 when it can't be parsed (a target such as "//"). */
function requestUrl(req: http.IncomingMessage, res: http.ServerResponse): URL | null {
  try {
    return new URL(req.url ?? "/", "http://localhost");
  } catch {
    res.writeHead(400).end();
    return null;
  }
}

/** Answers a request for the site's icon, on either listener; false for any other path. */
function serveFavicon(req: http.IncomingMessage, res: http.ServerResponse, url: URL): boolean {
  if (!FAVICON_PATHS.has(url.pathname)) return false;
  res.writeHead(200, { "content-type": "image/png", "cache-control": "public, max-age=86400" }).end(req.method === "HEAD" ? undefined : favicon());
  return true;
}

function observeRequest(handle: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<void>): http.RequestListener {
  return (req, res) => {
    const url = requestUrl(req, res);
    if (!url || serveFavicon(req, res, url)) return;
    return timed("HTTP request", `${req.method} ${url.pathname.slice(0, 120)}`, () => handle(req, res, url));
  };
}

/**
 * The daily library health check: hourly, starts the job when the last report is over a day old and no other
 * job is running (a busy runner just means trying again next hour). The first look is ten minutes after start,
 * so a deploy's own refresh goes first.
 */
function startHealthChecks(c: Corpus, runner: JobRunner): () => void {
  const due = () => timed("background task", "library health scheduling", () => {
    const last = latestHealthReport(c.data);
    if (last && Date.now() - Date.parse(last.at) < 24 * 3600 * 1000) return;
    try { runner.start("health", "apply", {}, "corpus-mcp"); } catch { /* another job is running */ }
  });
  const first = setTimeout(due, 10 * 60_000);
  const timer = setInterval(due, 3600_000);
  first.unref(); timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
}

/** Rebuilds the public snapshot now and then on a timer; an unchanged catalogue leaves the file alone. */
function startPublishing(c: Corpus, config: Config): () => void {
  const p = config.public!;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const s = await timed("background task", "public snapshot", () => publishSnapshot(c, config, (line) => console.error(line)));
      if (s.changed) console.error(`public snapshot rebuilt: ${s.books} books, ${s.subjects} subjects, ${s.shelves} shelves, ${s.links} links`);
    } catch (error) {
      console.error("public snapshot failed", error);
    } finally {
      running = false;
    }
  };
  void run();
  const timer = setInterval(run, p.intervalMinutes * 60_000);
  timer.unref();
  return () => clearInterval(timer);
}

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type, accept, authorization, mcp-protocol-version, mcp-session-id, last-event-id",
  "access-control-expose-headers": "mcp-protocol-version, mcp-session-id",
  "access-control-max-age": "86400",
};

/** Stateless Streamable HTTP: a fresh server and transport per request, sharing the database handles. */
export async function serveHttp(config: Config, options: WebOptions = {}): Promise<http.Server & { publicServer: http.Server | null }> {
  const corpus = openCorpus(config);
  const { db } = corpus;
  // MuPDF work (covers, render_page, the duplicates page's content checks) runs in worker threads, so a
  // damaged PDF can't stop the server answering.
  usePdfWorkers();
  const searchWorkers = corpus.searchWorkers = new SearchWorkers(config.dbPath);
  const fullConfig: Config = { ...config, admin: config.admin ?? loadConfig({}).admin };
  // The mirror syncs in the background on its own timer; the dashboard's job shares the same sync.
  const zotero = fullConfig.zotero ? new ZoteroSync(corpus, fullConfig.zotero, { quoteMcpUrl: fullConfig.admin?.quoteMcpUrl }) : null;
  const commands = options.jobCommands ?? systemCommands(fullConfig.admin!);
  const openBooks = fullConfig.openBooks ? new OpenBooks(corpus, fullConfig) : null;
  openBooks?.recover();
  const web: Web = {
    c: corpus, config: fullConfig, options, openBooks,
    runner: new JobRunner(corpus, fullConfig, {
      ...commands, ...(zotero && !commands.zotero ? { zotero: async (log: (text: string) => void) => { await zotero.run(log); } } : {}),
    }),
  };
  if (zotero && options.zoteroTimer !== false) zotero.start();
  const stopHealth = options.healthTimer !== false && !options.jobCommands ? startHealthChecks(corpus, web.runner) : () => {};
  const stopStallWatch = watchStalls();
  if (corpus.terminology && options.terminologyTimer !== false) corpus.terminology.start();
  const publicOn = fullConfig.public && fullConfig.public.level !== "none";
  const readPublic = publicOn ? snapshotReader(fullConfig.public!.file) : () => null;
  const stopPublishing = publicOn && options.publishTimer !== false ? startPublishing(corpus, fullConfig) : () => {};
  // Ships the snapshot's changes to its replica in D1, when the proxy (or the REST API) is configured.
  const replica = publicOn && options.publishTimer !== false ? startDrain(fullConfig.public!.file, replicaStateFile(fullConfig.public!.file), process.env, "worker/wrangler.jsonc") : null;
  const about = aboutSource(fullConfig, VERSION);
  web.about = () => about({
    books: db.prepare("SELECT COUNT(*) FROM books WHERE status = 'indexed'").pluck().get() as number,
    last_scan: (db.prepare("SELECT value FROM meta WHERE key = 'last_scan'").pluck().get() as string | undefined) ?? null,
    deployed: readDeployed(fullConfig) as Deployed | null, replica: replica ? replica() : null,
  });
  // The public catalogue has its own listener, which serves its pages and nothing else, whatever a proxy
  // in front of it sends. With D1 configured, the public site is the Worker, and this port is a preview
  // of what goes out next, and says so.
  const preview = () => !!replica && replica().phase !== "off";
  const publicServer = publicOn && fullConfig.public!.port !== undefined
    ? http.createServer(observeRequest(async (req, res, url) => {
      const cover = coverBook(url.pathname);
      if (cover !== null) await servePublicCover(readPublic, fullConfig.public!.file, cover, req, res);
      else if (isPublicPath(url.pathname)) await servePublic(readPublic, req, res, url, preview());
      else res.writeHead(404).end();
    }))
    : null;
  const requestAccess = options.requestAccess ?? {
    ...requestAccessConfig(process.env, ["corpus-mcp", "corpus-mcp.localdomain", ...(fullConfig.admin!.access.lanHosts ?? [])]),
    // The config's (loadConfig reads ACCESS_TEAM_DOMAIN into it), so a server given its own config ignores the shell's.
    teamDomain: fullConfig.admin!.access.teamDomain || process.env.ACCESS_TEAM_DOMAIN,
  };
  const httpServer = http.createServer(observeRequest(async (req, res, url) => {
    let via: "lan" | "access" | undefined;
    try { via = (await authorizeRequest(req, url.pathname, requestAccess, options.accessKeys)).via; }
    catch (error) {
      const status = error instanceof AccessError ? error.status : 500;
      res.writeHead(status, {"content-type":"application/json", "cache-control":"no-store"}).end(JSON.stringify({error:error instanceof AccessError ? error.message : "Authentication failed."}));
      return;
    }
    // This port is for working on the corpus: / is the dashboard. The public catalogue is on its own port
    // (CORPUS_PUBLIC_PORT) and, published, on its own hostname, never here.
    if (url.pathname === "/") {
      res.writeHead(302, { location: "/admin" }).end();
      return;
    }
    if (url.pathname === "/health") {
      const books = db.prepare("SELECT COUNT(*) FROM books WHERE status = 'indexed'").pluck().get();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, version: VERSION, books, deployed: readDeployed(fullConfig), ...(replica ? { replica: replica() } : {}) }));
      return;
    }
    // Feeds for the other LAN services: never through the tunnel, whoever signs in.
    if (/^\/api\/(?:holdings\/|papers\/|verify$|csl$|anchors(?:\/|$))/.test(url.pathname) && via !== "lan") {
      res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ error: "This feed is served on the LAN only." }));
      return;
    }
    if (url.pathname === "/review" || url.pathname === "/admin" || url.pathname.startsWith("/admin/") || url.pathname.startsWith("/api/")) {
      await serveWeb(web, req, res, url);
      return;
    }
    if (url.pathname !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    // Same CORS policy as zotero-mcp's `mcp-proxy --cors`, for browser-based clients and portals.
    for (const [name, value] of Object.entries(CORS_HEADERS)) res.setHeader(name, value);
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    // Stateless: there is no server-initiated stream to GET and no session to DELETE.
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST, OPTIONS", "content-type": "application/json" }).end(JSON.stringify({
        jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. This stateless server accepts POST only." }, id: null,
      }));
      return;
    }
    const server = createServer(corpus, { zotero, openBooks });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      console.error("request failed", error);
      if (!res.headersSent) res.writeHead(500).end();
    }
  }));
  httpServer.on("close", () => {
    stopPublishing();
    stopHealth();
    stopStallWatch();
    searchWorkers.close();
    openBooks?.stop();
    zotero?.stop();
    corpus.terminology?.stop();
    publicServer?.close();
  });
  if (publicServer) {
    await new Promise<void>((resolve) => publicServer.listen(fullConfig.public!.port, config.host, resolve));
    const at = publicServer.address();
    console.error(`public catalogue listening on ${typeof at === "object" && at ? `${at.address}:${at.port}` : fullConfig.public!.port}`);
  }
  await new Promise<void>((resolve) => httpServer.listen(config.port, config.host, resolve));
  const address = httpServer.address();
  console.error(`corpus-mcp ${VERSION} listening on ${typeof address === "object" && address ? `${address.address}:${address.port}` : config.port}/mcp`);
  return Object.assign(httpServer, { publicServer });
}
