import type { DataStore } from "./data.js";

/**
 * How many passages of one book search_corpus ranks at full strength; the book's further matches follow
 * every other book's. Kept in data.db and read for each search, so a change on /admin/search applies at once.
 */
export const INITIAL_PER_BOOK = 3;
export const MAX_PER_BOOK = 50;
const KEY = "search_per_book";

export interface SearchSettings { per_book: number; changed_at: string | null; changed_by: string | null }

export const isPerBook = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= MAX_PER_BOOK;

export function searchSettings(data: DataStore): SearchSettings {
  const stored = data.prepare("SELECT value FROM meta WHERE key = ?").pluck().get(KEY) as string | undefined;
  return stored ? JSON.parse(stored) as SearchSettings : { per_book: INITIAL_PER_BOOK, changed_at: null, changed_by: null };
}

export function setPerBook(data: DataStore, per_book: number, by: string): SearchSettings {
  const settings: SearchSettings = { per_book, changed_at: new Date().toISOString(), changed_by: by };
  data.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(KEY, JSON.stringify(settings));
  return settings;
}
