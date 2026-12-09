#!/usr/bin/env python3
"""Which Kindle books are missing from the Calibre libraries? Read-only; standard library only.

    python3 tools/kindle-missing.py KINDLE.csv LIBRARY [LIBRARY ...] [--out DIR] [--skip-origin VALUE ...] [--skip-type VALUE ...]

KINDLE.csv is a list of Kindle books with a header row. The columns are found by name, so either of
these works: the Cloud Reader export (asin, title, authors, origin, type) or a CSV from Amazon's
"Request your data" archive (any column whose name contains "asin", a "title" or "product name"
column, and an "author" column if there is one). Rows with the same ASIN count once.

Each LIBRARY is a Calibre metadata.db, a library folder holding one, or a folder of library folders
(for example /srv/corpus/books on corpus-mcp.localdomain, or /mnt/Calibre on calibre-web.localdomain).
Each database is opened read-only.

Each Kindle book goes into one of three lists, written as CSV into --out (default: the current folder):
  kindle-matched.csv    the ASIN is one of a Calibre book's identifiers (mobi-asin, amazon,
                        bookid urn:asin:…), or the main title and an author's name both match
  kindle-uncertain.csv  only the title matches, or one main title holds the other (same author); check by eye
  kindle-missing.csv    no match
Matched and uncertain rows name the Calibre book (library:id), its formats, and a note when the corpus
won't search it: tagged private, or no file it indexes (EPUB, PDF, MOBI).
"""
import argparse
import collections
import csv
import pathlib
import re
import sqlite3
import sys
import unicodedata

INDEXED_FORMATS = {"EPUB", "PDF", "MOBI"}
EXCLUDED_TAG = "private"
NAME_SUFFIXES = {"jr", "sr", "ii", "iii", "iv", "phd", "md", "dr", "prof", "the", "and"}


def normal(s):
    """Lower case, accents dropped, everything but letters and digits made single spaces (as src/duplicates.ts)."""
    s = unicodedata.normalize("NFKD", s or "")
    s = "".join(c for c in s if not unicodedata.combining(c)).lower()
    return re.sub(r"[^\w]+|_", " ", s).strip()


def main_title(title):
    """The title without a subtitle or a bracketed series/edition note: 'Soft Power: The Means… (Kindle Edition)' → 'soft power'."""
    t = re.sub(r"\s*[\(\[][^\)\]]*[\)\]]", " ", title or "")
    t = re.split(r"\s*[:;]\s+|\s+[-–—]\s+", t, maxsplit=1)[0]
    return re.sub(r"^(the|a|an) ", "", normal(t))


def name_tokens(names):
    """Every name word of three or more letters, from 'Nye Jr., Joseph S.' or 'Joseph S. Nye' alike."""
    tokens = set()
    for name in names:
        tokens.update(w for w in normal(name).split() if len(w) >= 3 and w not in NAME_SUFFIXES)
    return tokens


def split_authors(value):
    """Cloud Reader writes 'Nye Jr., Joseph S.:' and joins several with ':' or ';'; others use '&' or ' and '."""
    return [a.strip() for a in re.split(r"\s*(?:[:;&]|\band\b)\s*", value or "") if a.strip()]


def asin_of(type_, value):
    """The ASIN a Calibre identifier holds, upper case, or None (as identifierKey in src/duplicates.ts)."""
    t, v = type_.lower(), value.strip()
    urn = re.match(r"^urn:(asin|isbn):(.+)$", v, re.I)
    if urn:
        return urn.group(2).replace(" ", "").upper() if urn.group(1).lower() == "asin" else None
    if "asin" in t or t.startswith("amazon"):
        return re.sub(r"[\s-]", "", v).upper() or None
    return None


def find_databases(paths):
    found = []
    for p in map(pathlib.Path, paths):
        if p.is_file():
            found.append(p)
        elif (p / "metadata.db").is_file():
            found.append(p / "metadata.db")
        elif p.is_dir():
            subs = sorted(d / "metadata.db" for d in p.iterdir() if (d / "metadata.db").is_file())
            if not subs:
                sys.exit(f"No metadata.db in {p} or the folders inside it")
            found.extend(subs)
        else:
            sys.exit(f"Not found: {p}")
    return found


def read_library(db_path):
    library = db_path.parent.name
    con = sqlite3.connect(f"{db_path.resolve().as_uri()}?mode=ro", uri=True)
    try:
        books = {bid: {"ref": f"{library}:{bid}", "title": title, "authors": [], "asins": set(),
                       "formats": set(), "tags": set()}
                 for bid, title in con.execute("SELECT id, title FROM books")}
        queries = {
            "authors": "SELECT l.book, a.name FROM books_authors_link l JOIN authors a ON a.id = l.author",
            "formats": "SELECT book, format FROM data",
            "tags": "SELECT l.book, t.name FROM books_tags_link l JOIN tags t ON t.id = l.tag",
        }
        for field, sql in queries.items():
            for bid, value in con.execute(sql):
                if bid in books:
                    target = books[bid][field]
                    target.append(value) if isinstance(target, list) else target.add(value.upper() if field == "formats" else value.lower())
        for bid, type_, value in con.execute("SELECT book, type, val FROM identifiers"):
            asin = asin_of(type_, value)
            if asin and bid in books:
                books[bid]["asins"].add(asin)
    finally:
        con.close()
    for b in books.values():
        b["main"] = main_title(b["title"])
        b["names"] = name_tokens(b["authors"])
    return list(books.values())


def column(header, *wants):
    lowered = [h.strip().lower() for h in header]
    for want in wants:
        for i, h in enumerate(lowered):
            if want in h:
                return header[i]
    return None


def read_kindle(path, skip_origins, skip_types):
    with open(path, newline="", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f)
        header = reader.fieldnames or []
        asin_col = column(header, "asin")
        title_col = column(header, "title", "product name")
        author_col = column(header, "author")
        origin_col = column(header, "origin")
        type_col = column(header, "type")
        if not asin_col or not title_col:
            sys.exit(f"{path}: needs an ASIN column and a title column; the header is {header}")
        rows, origins, skipped = {}, collections.Counter(), 0
        for row in reader:
            asin = (row.get(asin_col) or "").strip().upper()
            title = (row.get(title_col) or "").strip()
            if not asin and not title:
                continue
            origin = (row.get(origin_col) or "").strip() if origin_col else ""
            kind = (row.get(type_col) or "").strip() if type_col else ""
            if origin in skip_origins or kind in skip_types:
                skipped += 1
                continue
            key = asin or f"title:{normal(title)}"
            if key in rows:
                continue
            origins[origin or "(none)"] += 1
            rows[key] = {"asin": asin, "title": title,
                         "authors": "; ".join(split_authors(row.get(author_col, "") if author_col else "")),
                         "origin": origin}
    return list(rows.values()), origins, skipped


def note(book):
    notes = []
    if EXCLUDED_TAG in book["tags"]:
        notes.append(f"tagged {EXCLUDED_TAG}: not searchable")
    if not book["formats"] & INDEXED_FORMATS:
        notes.append("no EPUB/PDF/MOBI: not searchable" if book["formats"] else "no file")
    return "; ".join(notes)


def classify(item, by_asin, by_main, books):
    """('matched' | 'uncertain' | 'missing', how, [Calibre books])."""
    if item["asin"] and item["asin"] in by_asin:
        return "matched", "asin", by_asin[item["asin"]]
    main = main_title(item["title"])
    names = name_tokens(split_authors(item["authors"]))
    if main:
        same = by_main.get(main, [])
        both = [b for b in same if names & b["names"]]
        if both:
            return "matched", "title+author", both
        if same:
            return "uncertain", "title only", same
        # One main title holds the other as whole words ("Extraordinary Popular Delusions" /
        # "Memoirs of Extraordinary Popular Delusions"), with an author in common.
        inside = [b for b in books if b["main"] and names & b["names"] and len(min(main, b["main"], key=len)) >= 8
                  and (f" {main} " in f" {b['main']} " or f" {b['main']} " in f" {main} ")]
        if inside:
            return "uncertain", "title within title+author", inside
    return "missing", "", []


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("kindle_csv")
    ap.add_argument("libraries", nargs="+", help="metadata.db files, library folders, or folders of libraries")
    ap.add_argument("--out", default=".", help="folder for the three result CSVs (default: here)")
    ap.add_argument("--skip-origin", action="append", default=[], metavar="VALUE",
                    help="leave out Kindle rows with this origin (e.g. KINDLE_UNLIMITED); repeatable")
    ap.add_argument("--skip-type", action="append", default=[], metavar="VALUE",
                    help="leave out Kindle rows with this type (e.g. EBOOK_SAMPLE); repeatable")
    args = ap.parse_args()

    kindle, origins, skipped = read_kindle(args.kindle_csv, set(args.skip_origin), set(args.skip_type))
    books = []
    for db in find_databases(args.libraries):
        lib = read_library(db)
        print(f"{db}: {len(lib)} books", file=sys.stderr)
        books.extend(lib)
    by_asin, by_main = collections.defaultdict(list), collections.defaultdict(list)
    for b in books:
        for a in b["asins"]:
            by_asin[a].append(b)
        if b["main"]:
            by_main[b["main"]].append(b)

    out = pathlib.Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    fields = ["asin", "title", "authors", "origin", "match", "calibre", "calibre_title", "calibre_authors", "formats", "note"]
    results = {k: [] for k in ("matched", "uncertain", "missing")}
    for item in kindle:
        status, how, hits = classify(item, by_asin, by_main, books)
        results[status].append({**item, "match": how,
                                "calibre": " | ".join(b["ref"] for b in hits),
                                "calibre_title": " | ".join(b["title"] for b in hits),
                                "calibre_authors": " | ".join(" & ".join(b["authors"]) for b in hits),
                                "formats": " | ".join(",".join(sorted(b["formats"])) or "-" for b in hits),
                                "note": " | ".join(filter(None, map(note, hits)))})
    for status, rows in results.items():
        rows.sort(key=lambda r: (normal(r["authors"]), normal(r["title"])))
        with open(out / f"kindle-{status}.csv", "w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=fields)
            w.writeheader()
            w.writerows(rows)

    print(f"Kindle books: {len(kindle)}" + (f" ({skipped} rows skipped by origin or type)" if skipped else ""))
    print("  by origin: " + ", ".join(f"{o} {n}" for o, n in origins.most_common()))
    hows = collections.Counter(r["match"] for r in results["matched"])
    print(f"  matched:   {len(results['matched'])} (" + ", ".join(f"{h} {n}" for h, n in hows.most_common()) + ")")
    unsearchable = sum(1 for r in results["matched"] if r["note"])
    if unsearchable:
        print(f"             of which {unsearchable} have a note (not searchable in the corpus)")
    print(f"  uncertain: {len(results['uncertain'])}")
    print(f"  missing:   {len(results['missing'])}")
    print(f"Lists written to {out.resolve()}/kindle-{{matched,uncertain,missing}}.csv")


if __name__ == "__main__":
    main()
