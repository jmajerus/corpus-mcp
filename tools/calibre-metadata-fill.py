#!/usr/bin/env python3
"""Fill empty metadata fields that a corpus-mcp fill preview listed. Run with calibre-debug -e SCRIPT -- LIBRARY --apply.

Reads the plan on stdin:
{"library": "main", "books": [{"calibre_id", "uuid", "title",
  "before": {"isbn", "year", "authors", "publisher"},
  "set": {"isbn"?, "year"?, "authors"?, "publisher"?}, ...}, ...]}.

Each book is filled only if it is still the one previewed (same uuid) and its four fields are still the
values the preview saw: a field filled or edited in Calibre since then means a person's value, which this
never overwrites. Only fields that were empty are set (an ISBN with none, a year with none, authors where
Calibre has only "Unknown", a publisher with none). metadata.db is backed up first; the folders of books
whose authors change (Calibre renames them) are copied beside the backup. Prints an "@@change" line per
book: metadata_filled with the fields set, or metadata_fill_skipped with the reason.
"""
import argparse
import datetime
import json
import os
import pathlib
import re
import shutil
import sqlite3
import sys

MAX_BOOKS = 2000
FIELDS = ('isbn', 'year', 'authors', 'publisher')


class FillPlanError(Exception):
    """A plan that can't be applied as sent."""


def valid_isbn13(raw):
    if not isinstance(raw, str) or not re.fullmatch(r'97[89]\d{10}', raw):
        return False
    return sum(int(c) * (3 if i % 2 else 1) for i, c in enumerate(raw)) % 10 == 0


def plain_text(value, limit):
    return isinstance(value, str) and value.strip() and len(value) <= limit and not any(ord(c) < 32 for c in value)


def check_author_list(names, where):
    if not isinstance(names, list) or not names or len(names) > 100:
        raise FillPlanError(f'Invalid authors for book {where}.')
    for n in names:
        if not plain_text(n, 300) or '&' in n or '|' in n:
            raise FillPlanError(f'Invalid author for book {where}.')
    if len({n.lower() for n in names}) != len(names):
        raise FillPlanError(f'An author is listed twice for book {where}.')


def read_plan(stream):
    try:
        plan = json.load(stream)
    except json.JSONDecodeError as error:
        raise FillPlanError('Send a valid JSON fill plan.') from error
    books = plan.get('books') if isinstance(plan, dict) else None
    if not isinstance(books, list) or not books:
        raise FillPlanError('The plan names no books.')
    if len(books) > MAX_BOOKS:
        raise FillPlanError(f'Fill at most {MAX_BOOKS} books at a time.')
    seen = set()
    for b in books:
        if not isinstance(b, dict) or type(b.get('calibre_id')) is not int or b['calibre_id'] < 1:
            raise FillPlanError('Invalid book in the plan.')
        where = b['calibre_id']
        if where in seen:
            raise FillPlanError(f'Book {where} appears twice.')
        seen.add(where)
        if not isinstance(b.get('uuid'), str) or not re.fullmatch(r'[0-9a-fA-F-]{36}', b['uuid']) or not isinstance(b.get('title'), str):
            raise FillPlanError('Invalid book identity in the plan.')
        before, values = b.get('before'), b.get('set')
        if not isinstance(before, dict) or set(before) != set(FIELDS):
            raise FillPlanError(f'Book {where} needs its isbn, year, authors and publisher as previewed.')
        if not isinstance(before['authors'], list) or any(not isinstance(a, str) for a in before['authors']):
            raise FillPlanError(f'Invalid previewed authors for book {where}.')
        if not isinstance(values, dict) or not values or not set(values) <= set(FIELDS):
            raise FillPlanError(f'Book {where} sets nothing, or a field other than isbn, year, authors and publisher.')
        if 'isbn' in values and (before['isbn'] or not valid_isbn13(values['isbn'])):
            raise FillPlanError(f'Book {where}: an ISBN fills only an empty ISBN, and must be a valid ISBN-13.')
        if 'year' in values and (before['year'] is not None or type(values['year']) is not int or not 1001 <= values['year'] <= 9999):
            raise FillPlanError(f'Book {where}: a year fills only an empty year, from 1001 to 9999.')
        if 'publisher' in values and ((before['publisher'] or '').strip() or not plain_text(values['publisher'], 300)):
            raise FillPlanError(f'Book {where}: a publisher fills only an empty publisher.')
        if 'authors' in values:
            if [a for a in before['authors'] if a != 'Unknown']:
                raise FillPlanError(f'Book {where}: authors fill only a book whose author is unknown.')
            check_author_list(values['authors'], where)
    return books


def event(calibre_id, uuid, title, **fields):
    print('@@change ' + json.dumps({'calibre_id': calibre_id, 'uuid': uuid, 'title': title, **fields}, ensure_ascii=False, default=str), flush=True)


def year_of(value):
    try:
        year = value.year
    except AttributeError:
        return None
    return year if year > 1000 else None


def current_fields(api, book_id):
    return {
        'isbn': (api.field_for('identifiers', book_id) or {}).get('isbn') or None,
        'year': year_of(api.field_for('pubdate', book_id)),
        'authors': list(api.field_for('authors', book_id) or ()),
        'publisher': api.field_for('publisher', book_id) or None,
    }


def comparable(fields):
    # The index keeps Calibre's stored author names, which write a comma as "|"; the API gives commas. A book
    # with no author is "Unknown" in one and may be no name at all in the other.
    return {**fields, 'authors': [a.replace('|', ',') for a in fields['authors'] if a != 'Unknown']}


def link_or_copy(source, destination):
    """copytree's copy step: hard-link a book file into the backup, so the backup takes no space of its own.

    Calibre renames or removes book files here, which leaves a link intact. It rewrites metadata.opf and
    cover.jpg in place, which would change a link too, so those and small files are really copied, as is
    anything that can't be linked (another disk, or a file this login may not link to).
    """
    if os.path.basename(source) not in ('metadata.opf', 'cover.jpg') and os.path.getsize(source) >= 1024 * 1024:
        try:
            os.link(source, destination)
            return destination
        except OSError:
            pass
    return shutil.copy2(source, destination)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('library', type=pathlib.Path)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    if not args.apply:
        raise FillPlanError('The fill preview runs in corpus-mcp; this script only applies it (--apply).')
    books = read_plan(sys.stdin)

    from calibre.db.legacy import LibraryDatabase
    db = LibraryDatabase(str(args.library))
    try:
        api = db.new_api
        with api.write_lock:
            ready = []
            for b in books:
                book_id, uuid, title = b['calibre_id'], b['uuid'], b['title']
                if not api.has_id(book_id) or str(api.field_for('uuid', book_id)).lower() != uuid.lower():
                    event(book_id, uuid, title, metadata_fill_skipped='The book is no longer in Calibre under this id. Preview again.')
                    continue
                now = current_fields(api, book_id)
                if comparable(now) != comparable(b['before']):
                    event(book_id, uuid, title, metadata_fill_skipped='Its ISBN, year, authors or publisher changed in Calibre since the preview. Preview again.')
                    continue
                ready.append((b, now))
            if not ready:
                return
            stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%d-%H%M%S-%f')
            # corpus-source.sh sets CORPUS_BACKUP_DIR beside the library; run by hand, the library itself.
            backup = pathlib.Path(os.environ.get('CORPUS_BACKUP_DIR') or args.library) / ('metadata.db.before-fill-' + stamp)
            with sqlite3.connect(f'file:{args.library}/metadata.db?mode=ro', uri=True) as src, sqlite3.connect(backup) as dst:
                src.backup(dst)
            renamed = [(b, now) for b, now in ready if 'authors' in b['set']]
            message = f'Backed up metadata.db to {backup}'
            if renamed:
                # Calibre moves a book's folder when its authors change; a database alone can't recover that.
                saved = backup.with_name(backup.name + '.files')
                saved.mkdir(mode=0o700)
                for b, _ in renamed:
                    folder = (args.library / api.field_for('path', b['calibre_id'])).resolve()
                    if not folder.is_relative_to(args.library.resolve()):
                        raise FillPlanError(f'The folder of book {b["calibre_id"]} is outside the library; nothing was filled.')
                    if folder.exists():
                        shutil.copytree(folder, saved / str(b['calibre_id']), symlinks=True, copy_function=link_or_copy)
                message += f', and the folders of the {len(renamed)} books whose authors change to {saved}'
            print(message, flush=True)
            for b, now in ready:
                book_id, values = b['calibre_id'], b['set']
                try:
                    if 'isbn' in values:
                        ids = dict(api.field_for('identifiers', book_id) or {})
                        ids['isbn'] = values['isbn']
                        api.set_field('identifiers', {book_id: ids})
                    if 'year' in values:
                        api.set_field('pubdate', {book_id: datetime.datetime(values['year'], 1, 1, 12, tzinfo=datetime.timezone.utc)})
                    if 'publisher' in values:
                        api.set_field('publisher', {book_id: values['publisher'].strip()})
                    if 'authors' in values:
                        api.set_field('authors', {book_id: values['authors']})
                        api.set_field('author_sort', {book_id: api.author_sort_from_authors(values['authors'])})
                except Exception as error:  # carry on with the other books; this one is reported as it stands
                    print(f'Book {book_id}: {error}', file=sys.stderr, flush=True)
                after = current_fields(api, book_id)
                changed = [f for f in FIELDS if comparable(after)[f] != comparable(now)[f]]
                if changed:
                    event(book_id, b['uuid'], b['title'], metadata_filled={'before': {f: now[f] for f in changed}, 'after': {f: after[f] for f in changed}})
                else:
                    event(book_id, b['uuid'], b['title'], metadata_fill_skipped='Calibre did not store the values.')
    finally:
        db.close()


if __name__ == '__main__':
    try:
        main()
    except FillPlanError as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
