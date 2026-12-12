/** Reading attributes out of HTML and XML tags found with a regular expression, for pages read as text. */

/** The entities an attribute value is likely to hold: ampersands and quotes. */
export const entities = (s: string) => s.replace(/&#0*38;|&#x0*26;|&amp;/gi, "&").replace(/&quot;/g, '"').replace(/&#0*39;/g, "'");

/** The value of a tag's attribute, quoted either way, or null. */
export function attribute(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag);
  return m ? entities(m[1] ?? m[2]) : null;
}
