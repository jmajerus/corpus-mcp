/**
 * Whether a quote is on quote-mcp's public site, in the words every page of the suite uses (the Reader,
 * papers-mcp's and quote-mcp's quote lists). publicLabel is also sent to the browser as its source, so it
 * must stand alone: no imports, nothing from outside the function.
 */

/** Why quote-mcp keeps a quote off the public site; null when the next build shows it. Other values may come. */
export type PublicHeld = "tagged" | "agent" | "fragment" | "unchecked" | "note" | "unparsed" | null;

/** A quote's place on the public site, as quote-mcp reports it. */
export interface QuotePublic {
  /** Whether the public site, as last built, shows the quote. */
  shown: boolean;
  /** Why quote-mcp keeps it off the site now, or null. */
  held: PublicHeld | (string & {});
  /** A person put it on the site over the rules (quote-mcp's admin can take that back). */
  promoted?: boolean;
}

/** How much the public site shows: only "quotes" shows quotes' words. */
export type PublicSite = "quotes" | "catalogue" | "none";

/** What each held value means, as the label prints it; another value prints as it is. */
export const HELD_LABELS: Readonly<Record<Exclude<PublicHeld, null>, string>> = {
  tagged: "tagged private",
  agent: "saved by an agent",
  fragment: "part of a sentence",
  unchecked: "not yet checked",
  note: "a note: the site doesn't share notes",
  unparsed: "couldn't be read",
};

/** The label's fixed words. */
export const PUBLIC_WORDS = {
  public: "public",
  private: "private",
  leaves: "leaves at the next build",
  promoted: "promoted",
  joins: "joins at the next build",
  unknown: "public? not known",
  noQuotes: "the public site shows no quotes' words",
} as const;

/**
 * The label for a quote's place on the public site, and whether it is public now (for a tint as well as the
 * words, so colour is never the only sign). No answer from quote-mcp gives "public? not known". A site level
 * other than "quotes" shows no quote's words, whatever the quote's own state; with no level given, the
 * quote's own state is taken as it is.
 */
export function publicLabel(pub: QuotePublic | null | undefined, site?: PublicSite | null): { text: string; isPublic: boolean } {
  // The same words as HELD_LABELS and PUBLIC_WORDS, here because this function's source goes to the page alone.
  const held: Record<string, string> = {
    tagged: "tagged private", agent: "saved by an agent", fragment: "part of a sentence", unchecked: "not yet checked",
    note: "a note: the site doesn't share notes", unparsed: "couldn't be read",
  };
  if (site && site !== "quotes") return { text: "private · the public site shows no quotes' words", isPublic: false };
  if (!pub || typeof pub.shown !== "boolean") return { text: "public? not known", isPublic: false };
  const why = pub.held == null ? null : (Object.prototype.hasOwnProperty.call(held, pub.held) ? held[pub.held] : String(pub.held));
  // shown is the site as last built; held is quote-mcp's reason now. When they differ, the next build settles it.
  if (pub.shown) return { text: why ? "public · leaves at the next build: " + why : pub.promoted ? "public · promoted" : "public", isPublic: true };
  return { text: "private · " + (why ?? (pub.promoted ? "promoted: " : "") + "joins at the next build"), isPublic: false };
}
