/**
 * Which of a book's Calibre authors are its editors. Calibre keeps one author list, so an edited volume's
 * editors go into it (for sorting, citekeys and filing) and their role is kept here, in data.db.
 */
import { type DataStore, recordChanges } from "./data.js";
import { type Corpus, ToolError, getBook } from "./tools.js";

const fold = (name: string) => name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim().toLowerCase();

/** Whether two spellings of a name are the same name ("Hiram H. Maxim", "Hiram H Maxim"). */
export function sameName(a: string, b: string): boolean {
  return fold(a) === fold(b);
}

/** The names in `authors` that are among `editors`, as `authors` spells them. */
export function editorsAmong(authors: string[], editors: string[]): string[] {
  return authors.filter(a => editors.some(e => sameName(a, e)));
}

/** A book's editors, as recorded: only those still among its authors, in its author order. */
export function bookEditors(data: DataStore, uuid: string | null, authors: string[]): string[] {
  if (!uuid) return [];
  const names = data.prepare("SELECT name FROM creator_roles WHERE calibre_uuid = ? AND role = 'editor'").pluck().all(uuid) as string[];
  return names.length ? editorsAmong(authors, names) : [];
}

/** Replaces a book's recorded editors. */
export function setBookEditors(data: DataStore, uuid: string, editors: string[], source: string, actor: string | null): void {
  const now = new Date().toISOString();
  data.transaction(() => {
    data.prepare("DELETE FROM creator_roles WHERE calibre_uuid = ? AND role = 'editor'").run(uuid);
    const insert = data.prepare("INSERT OR REPLACE INTO creator_roles (calibre_uuid, name, role, source, recorded_by, recorded_at) VALUES (?, ?, 'editor', ?, ?, ?)");
    for (const name of new Set(editors)) insert.run(uuid, name, source, actor, now);
  })();
}

/**
 * Marks which of a book's authors are its editors, from the admin book page: the book's whole set, so an
 * empty list clears them. Changes only data.db; Calibre's author list stays as it is.
 */
export function markBookEditors(c: Corpus, bookId: string, editors: string[], actor: string | null) {
  const book = getBook(c, bookId);
  if (!book.uuid) throw new ToolError("This book has no Calibre UUID to record editors against.");
  const authors = JSON.parse(book.authors) as string[];
  const unknown = editors.filter(e => !authors.some(a => sameName(a, e)));
  if (unknown.length) throw new ToolError(`Not among this book's authors in Calibre: ${unknown.join(", ")}. Add them there first.`);
  const marked = editorsAmong(authors, editors);
  const before = bookEditors(c.data, book.uuid, authors);
  setBookEditors(c.data, book.uuid, marked, "admin", actor);
  if (JSON.stringify(before) !== JSON.stringify(marked)) {
    recordChanges(c.data, [{ kind: "editors_set", source: "admin", book_id: book.id, calibre_uuid: book.uuid, title: book.title,
      detail: marked.length ? marked.join("; ") : "none", actor }]);
  }
  return { book_id: book.id, editors: marked };
}

/** Moves recorded roles from a trashed duplicate to the record kept, where the keeper has none. */
export function moveBookEditors(data: DataStore, fromUuid: string, toUuid: string): void {
  if (data.prepare("SELECT 1 FROM creator_roles WHERE calibre_uuid = ?").get(toUuid)) {
    data.prepare("DELETE FROM creator_roles WHERE calibre_uuid = ?").run(fromUuid);
    return;
  }
  data.prepare("UPDATE creator_roles SET calibre_uuid = ? WHERE calibre_uuid = ?").run(toUuid, fromUuid);
}
