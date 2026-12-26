# @jmajerus/reader

A web reader for a document's stored text, shared by [corpus-mcp](https://github.com/jmajerus/corpus-mcp)
(books) and [papers-mcp](https://github.com/jmajerus/papers-mcp) (papers). It shows a few pages at a time,
each with its printed page number and section, offers jumps by page and by section, highlights saved
quotes, and, if the host allows it, saves a selection as a quote. No dependencies; the page's code is
plain browser JavaScript, with no build step for the host.

The host keeps its own routes, sign-in, and storage. The package gives it the page, and the JSON the page
expects from two URLs the host serves.

## Install

From a GitHub release (npm can't install a git subdirectory):

```bash
npm install https://github.com/jmajerus/corpus-mcp/releases/download/reader-v1.2.1/jmajerus-reader-1.2.1.tgz
```

## Use

```ts
import { readerHtml, readerParts, readerRange, type ReaderPagesResponse } from "@jmajerus/reader";

const options = {
  path: "^/papers/([^/]+)/read$",          // the page's URL; group 1 is the document's id (opaque)
  pagesUrl: "/api/papers/{id}/pages",       // GET, answering ReaderPagesResponse
  backUrl: "/papers/{id}",                  // optional link back
  // saveUrl: "/api/papers/{id}/quotes",    // optional: POST ReaderSaveRequest → ReaderSaveResponse
  // adjustUrl: "/api/papers/{id}/quotes/{quote}", // optional: POST ReaderAdjustRequest → ReaderSaveResponse
  // quoteUrl: "/quotes/{quote}",           // optional: where a highlight goes, if the quote has no href
  // whoamiUrl: "/api/whoami",              // optional: { can_write } decides whether saving is offered
  labels: { sections: "Sections…" },        // any words on the page
};

// A whole page, for a host without a frame of its own:
const html = readerHtml(options);
// Or its parts, inside the host's own layout (title, css, body, script):
const { title, css, body, script } = readerParts(options);

// The pages handler: clamp ?start=&count=, then answer.
const { start, end } = readerRange(pageCount, url.searchParams.get("start"), url.searchParams.get("count"));
const answer: ReaderPagesResponse = {
  title, authors, page_count: pageCount, page_kind: "page",   // "location" for reflowable text
  outline: [{ level: 0, title: "Results", page: 3 }],
  start, end,
  pages: [{ page: 3, label: "349", section: "Results", text: "…" }],
  quotes: [{ id: 7, start_page: 3, start_offset: 10, end_page: 3, end_offset: 42, comment: null, tags: [] }],
  quote_tags: [],                                              // suggestions for a new quote's tags
};
```

Pages and quote offsets are 1-based pages and offsets into the page text the response gives, so a quote's
offsets must refer to the same text the page shows.

Without `saveUrl` the Reader is read-only and has no save bar. With it, selecting text opens a bar with a
note and tags. The page posts `{ text, page, comment, tags, request_id }`, where `request_id` is the same
for repeated saves of one selection, so a retry saves once. `text` is the pages' own words: across pages they are
joined by `separator_before`, without the headings between (since 1.2.1). The host checks the text against the document,
as it would for an agent, and answers `{ saved: true, quote: { id }, warnings? }`, or
`{ saved: false, already: true, quote }`, or `{ saved: false, reason, closest?: [{ page }] }`.

## Moving a quote's ends

With `saveUrl` and `adjustUrl`, clicking a highlight opens a bar with **Open** (the quote's `href` or
`quoteUrl`) and **Adjust**, for someone who may save; anyone else goes straight to the quote. **Adjust**
puts a handle at each end of the quote, dragged by mouse or touch, or moved by the arrow keys, to the
start or end of a word. Nothing is saved until **Save**, which posts `{ text, was, at, request_id }`: the
words between the new ends, the words that were highlighted, and the new ends' place
(`{ start_page, start_offset, end_page, end_offset }`, with pages and offsets counted as in the response's
`quotes`). The host should check that the quote belongs to the document, then check the words, and answer
as it does a save: `already: true` when the quote has those words, a retry's included. A quote whose `not_adjustable` gives a reason shows that instead of
**Adjust**. (Since 1.2.0.)

A page's `separator_before` is what joins its text to the page before, for a quote that crosses them; a
newline when absent.

## Public or private

A quote can carry `public: { shown, held, promoted? }` from quote-mcp, and the response `public_site`
(`"quotes"`, `"catalogue"` or `"none"`, how much quote-mcp's public site shows). When either is present,
each highlight's title says whether its quote is public, and a public quote is outlined, so the words, not
colour alone, carry it. A quote without `public` reads "public? not known"; with neither present, nothing
is said.

`publicLabel(public, site)` gives those words, `{ text, isPublic }`, for any page that lists quotes, so
every page of the suite says it the same way:

| State | Label |
|---|---|
| `site` other than `"quotes"` | private · the public site shows no quotes' words |
| no `public` | public? not known |
| shown, `held` null | public (· promoted, when `promoted`) |
| shown, `held` set | public · leaves at the next build: *reason* |
| not shown, `held` set | private · *reason* |
| not shown, `held` null | private · joins at the next build, or private · promoted: joins at the next build when `promoted` |

The reasons are `HELD_LABELS` (`tagged` "tagged private", `agent` "saved by an agent", `fragment` "part of
a sentence", `unchecked` "not yet checked", `note` "a note: the site doesn't share notes", `unparsed`
"couldn't be read"); any other value prints as it is. `PUBLIC_WORDS` holds the fixed words. (Since 1.1.0.)

The package styles only the Reader's highlights. Hosts that list quotes style their own rows; the suite's
convention is a faint tint on public rows as well as the words, `--public-bg`: `#f1f6fb` light, `#1f2a36`
dark.

Colours follow the host's CSS variables (`--surface`, `--border`, `--bar`, `--muted`, `--text`, `--bg`)
when it has them; `readerHtml` sets its own, light and dark. Every element id starts with `rd-` (a saved
quote's highlight is `rd-quote-<id>`, so `…/read?page=3#rd-quote-7` opens at it), and the code runs in its
own scope, so neither clashes with the host's page.

## License

[PolyForm Noncommercial 1.0.0](LICENSE.md), as the rest of the repository.
