/** OAPEN catalogue rows for tests (tests/oapen.test.ts, tests/open-books.test.ts). */

/** A catalogue row, by column; `handle` is the number its handle ends in. */
export type OapenRow = { handle: number } & Record<string, string | number>;
const COLUMNS = ["id", "dc.type", "dc.identifier.uri", "dc.title", "dc.title.alternative", "dc.contributor.author", "dc.contributor.editor", "dc.date.issued", "dc.language",
  "BITSTREAM Download URL", "BITSTREAM License", "oapen.relation.isbn", "dc.description.abstract", "dc.subject.classification", "dc.subject.other",
  "oapen.relation.isPublishedBy_publisher.name", "oapen.identifier.doi"];
const quote = (v: unknown) => `"${String(v ?? "").replaceAll('"', '""')}"`;
export const oapenCsv = (rows: OapenRow[]) => [COLUMNS.join(","), ...rows.map(r => COLUMNS.map(c => quote(c === "dc.identifier.uri" ? `https://library.oapen.org/handle/20.500.12657/${r.handle}` : c === "dc.type" ? r[c] ?? "book" : r[c])).join(","))].join("\n");
export const bitstream = (handle: number, name: string) => `https://library.oapen.org/bitstream/20.500.12657/${handle}/1/${name}`;

export const OAPEN_ROWS: OapenRow[] = [
  { handle: 87674, "dc.title": "Spaces", "dc.title.alternative": "Exploring Spatial Experiences", "dc.contributor.editor": "Christie, Ian", "dc.date.issued": "2024",
    "dc.language": "English[eng]", "BITSTREAM Download URL": bitstream(87674, "spaces.pdf.jpg"), "BITSTREAM License": "All rights reserved",
    "dc.description.abstract": "Film as a spatial art, and the dehumanization of the screen.", "oapen.relation.isPublishedBy_publisher.name": "Amsterdam University Press",
    "dc.subject.classification": "thema EDItEUR::A The Arts::AF The Arts: art forms::AFKV Digital, video and new media arts", "oapen.relation.isbn": "9789048563265" },
  { handle: 103682, "dc.title": "Moral Injury in Soldiers", "dc.contributor.author": "Kovács, Anna||Smith, John", "dc.date.issued": "2023-05-01", "dc.language": "English[eng]",
    "BITSTREAM Download URL": bitstream(103682, "moral.pdf"), "BITSTREAM License": "https://creativecommons.org/licenses/by-nc-nd/4.0/",
    "dc.description.abstract": "Guilt, shame and dehumanization after war.||Schuld und Scham.", "dc.subject.other": "veterans||trauma", "oapen.identifier.doi": "10.1234/moral" },
  { handle: 41, "dc.title": "Entmenschlichung", "dc.contributor.author": "Müller, Jörg", "dc.date.issued": "2019", "dc.language": "German[ger]",
    "BITSTREAM Download URL": bitstream(41, "cover.jpg"), "dc.description.abstract": "Über Entmenschlichung (dehumanization) im Krieg." },
  { handle: 42, "dc.type": "chapter", "dc.title": "A chapter on dehumanization", "dc.contributor.author": "Roe, Ann", "dc.language": "English[eng]" },
  { handle: 103682, "dc.type": "book||book", "dc.title": "Moral Injury in Soldiers (again)", "dc.language": "English[eng]" },
];
