#!/usr/bin/env python3
"""Apply the repairs a corpus-mcp Library health preview listed. Run with
calibre-debug -e SCRIPT -- LIBRARY APP_DB --apply.

Reads the plan on stdin:
  {"library": "main",
   "backups": true, "backup_items": [{"name", "bytes", "mtime"}, ...],
   "folders": [{"path": "Author/Title (41)", "id": 41, "kind": "leftover", "files": [{"file", "bytes"}, ...]}, ...],
   "records": [{"calibre_id", "uuid", "title"}, ...]}

Nothing is deleted:
  backups  corpus-mcp's metadata.db.before-* backups at the top of the library move to CORPUS_BACKUP_DIR,
           the backup folder beside the library, whose pruning then applies to them; only those the check
           listed, with the same size and time (a backup with its .files folder moves as one, or not at all).
  folders  a folder no record points to moves to .corpus-holding/<library>/<stamp>/ beside the library, if
           no record points to it now (asked of metadata.db under its write lock, held through the move), its book files are the ones the check listed, and a folder the check
           found leftover still has every book file matching a record's file (by size, then SHA-256).
  records  a record whose folder is missing goes from metadata.db (Calibre's remove_books; with no folder
           there is nothing to trash), if its folder is still missing and Calibre-Web links nothing to it.
           metadata.db is backed up first. corpus-mcp then moves the record's saved references (quote
           anchors, citekey, Zotero filing) to the other copy the preview named, if it named one.

Prints an "@@change" line per item: backups_moved, folder_moved or folder_skipped, record_removed or
record_skipped.
"""
import argparse
import datetime
import importlib.util
import json
import os
import pathlib
import re
import shutil
import sqlite3
import sys

MAX_FOLDERS = 500
MAX_RECORDS = 100


class RepairPlanError(Exception):
    """A plan that can't be applied as sent."""


def health_module():
    # The check's own helpers, so a folder is judged here exactly as the report judged it.
    spec = importlib.util.spec_from_file_location('calibre_health', pathlib.Path(__file__).with_name('calibre-health.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def event(calibre_id, title, uuid=None, **fields):
    print('@@change ' + json.dumps({'calibre_id': calibre_id, **({'uuid': uuid} if uuid else {}), 'title': title, **fields}), flush=True)


def read_plan(stream, id_suffix):
    try:
        plan = json.load(stream)
    except ValueError as error:
        raise RepairPlanError(f'The repair plan is not JSON: {error}') from error
    if not isinstance(plan, dict):
        raise RepairPlanError('The repair plan is not an object.')
    folders, records = plan.get('folders') or [], plan.get('records') or []
    if not isinstance(folders, list) or not isinstance(records, list) or len(folders) > MAX_FOLDERS or len(records) > MAX_RECORDS:
        raise RepairPlanError(f'At most {MAX_FOLDERS} folders and {MAX_RECORDS} records in one repair.')
    if not plan.get('backups') and not folders and not records:
        raise RepairPlanError('The repair plan has nothing to do.')
    if plan.get('backups'):
        items = plan.get('backup_items')
        if not isinstance(items, list) or not items or any(
                not isinstance(x, dict) or not isinstance(x.get('name'), str) or not x['name'].startswith('metadata.db.before-')
                or '/' in x['name'] or '\\' in x['name'] or not isinstance(x.get('bytes'), int) or not isinstance(x.get('mtime'), int) for x in items):
            raise RepairPlanError('The backups need listing as the check saw them.')
    for f in folders:
        path = f.get('path') if isinstance(f, dict) else None
        parts = path.split('/') if isinstance(path, str) else []
        # A book folder as the check lists it: <author>/<title> (<id>), nothing above or below.
        if len(parts) != 2 or any(not p or p in ('.', '..') or p.startswith('.') or '\\' in p for p in parts):
            raise RepairPlanError(f'Not a book folder: {path!r}.')
        m = id_suffix.search(parts[1])
        if not m or int(m.group(1)) != f.get('id') or f.get('kind') not in ('leftover', 'lost', 'empty'):
            raise RepairPlanError(f'The folder {path!r} is not as the check listed it.')
        files = f.get('files')
        if not isinstance(files, list) or any(not isinstance(x, dict) or not isinstance(x.get('file'), str) or not isinstance(x.get('bytes'), int)
                                              or not re.fullmatch(r'[0-9a-f]{64}', str(x.get('sha256'))) for x in files):
            raise RepairPlanError(f'The folder {path!r} needs its files as the check listed them.')
    for r in records:
        if not isinstance(r, dict) or not isinstance(r.get('calibre_id'), int) or not isinstance(r.get('uuid'), str) or not isinstance(r.get('title'), str):
            raise RepairPlanError('Each record needs its calibre_id, uuid and title.')
    return plan, folders, records


def move(source, destination):
    destination.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.rename(source, destination)
    except OSError:
        shutil.move(str(source), str(destination))


def move_backups(health, library, backup_dir, items):
    if not backup_dir or backup_dir.resolve() == library:
        event(0, 'corpus-mcp backups', backups_skipped='There is no backup folder beside the library to move them to.')
        return
    # A backup is its metadata.db.before-* file and, if it has one, the .files folder beside it: moved or left together.
    backups = {}
    for item in sorted(library.glob('metadata.db.before-*')):
        backups.setdefault(item.name.removesuffix('.files'), []).append(item)
    seen = {x['name']: (x['bytes'], x['mtime']) for x in items}
    moved, size, skipped, changed = 0, 0, 0, 0
    for parts in backups.values():
        # One the check didn't list, or that has changed since, stays: the preview didn't show it.
        if any(seen.get(p.name) != (health.size_of(p), int(p.lstat().st_mtime)) for p in parts):
            changed += 1
            continue
        if any((backup_dir / p.name).exists() or (backup_dir / p.name).is_symlink() for p in parts):
            skipped += 1
            continue
        for item in parts:
            size += health.size_of(item)
            move(item, backup_dir / item.name)
        moved += 1
    event(0, 'corpus-mcp backups', backups_moved={'count': moved, 'bytes': size, 'to': str(backup_dir), 'skipped': skipped, 'changed': changed})


def move_folders(health, library, folders, stamp):
    records = health.load_records(library)
    by_size = health.record_files_by_size(records, library)
    holding = library.parent / '.corpus-holding' / library.name / stamp
    # metadata.db's write lock, taken per folder from the last look at its records through the move: Calibre and
    # Calibre-Web wait, so no record can come to point at a folder as it leaves.
    catalogue = sqlite3.connect(str(library / 'metadata.db'), timeout=30, isolation_level=None)
    try:
        for f in folders:
            move_folder(health, library, f, by_size, holding, catalogue)
    finally:
        catalogue.close()


def in_place(library, path):
    """Whether the book folder is a real folder at that path, with no link at it or at its author folder: a linked
    author folder could lead to a folder a record points to under another path."""
    folder = library / path
    return folder.is_dir() and folder.resolve() == folder  # library is already resolved


def snapshot(folder):
    """Every entry under a folder with what changes when it is written to, to see cheaply whether anything did."""
    def fail(error):
        raise error
    entries = {}
    for parent, folders, files in os.walk(folder, onerror=fail):
        for p in [parent, *(os.path.join(parent, n) for n in folders + files)]:
            st = os.lstat(p)
            entries[p] = (st.st_ino, st.st_mode, st.st_size, st.st_mtime_ns, st.st_ctime_ns)
    return entries


def move_folder(health, library, f, by_size, holding, catalogue):
    path, name = f['path'], f['path'].split('/')[1]

    def skip(reason):
        event(f['id'], name, folder_skipped={'path': path, 'reason': reason})

    folder = library / path
    if not in_place(library, path):
        skip('The folder is no longer there, or is reached through a link.')
        return
    before = snapshot(folder)
    book_files = health.orphan_book_files(folder, by_size)
    # Names, sizes and contents: a file replaced by another of the same size is a change too.
    if sorted((x['file'], x['bytes'], x['sha256']) for x in book_files) != sorted((x['file'], x['bytes'], x['sha256']) for x in f['files']):
        skip('Its files changed since the check. Check again.')
        return
    if f['kind'] == 'leftover' and health.orphan_kind(book_files) != 'leftover':
        skip('Not every book file in it matches a book in the library any more. Check again.')
        return
    size = health.size_of(folder)
    target = holding / path
    catalogue.execute('BEGIN IMMEDIATE')
    try:
        # Hashing, and waiting for the lock, take time: look again right before the move. Nothing can lock out a
        # program writing to the folder itself, but the move is a single rename, so whatever such a program writes
        # after this look is in the holding folder with the rest.
        if not in_place(library, path) or snapshot(folder) != before:
            skip('Its files changed while it was being checked. Check again.')
            return
        if catalogue.execute('SELECT 1 FROM books WHERE path = ?', (path,)).fetchone():
            skip('A record points to this folder now.')
            return
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.rename(folder, target)  # never copied and deleted, which could lose a file added meanwhile
        except OSError as error:
            skip(f'It could not be moved to {target}: {error.strerror}.')
            return
        try:
            folder.parent.rmdir()  # the author folder, if this was its last book
        except OSError:
            pass
    finally:
        catalogue.execute('ROLLBACK')
    event(f['id'], name, folder_moved={'path': path, 'to': str(target), 'bytes': size, 'kind': f['kind']})


def app_db_links(web, book_id):
    tables = [t for (t,) in web.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
              if 'book_id' in {c[1] for c in web.execute(f'PRAGMA table_info("{t}")')}]
    return {t: n for t in tables for (n,) in web.execute(f'SELECT count(*) FROM "{t}" WHERE book_id = ?', (book_id,)) if n}


def remove_records(library, app_db, records, stamp):
    from calibre.db.legacy import LibraryDatabase
    backup = pathlib.Path(os.environ.get('CORPUS_BACKUP_DIR') or library) / ('metadata.db.before-repair-' + stamp)
    backup.parent.mkdir(parents=True, exist_ok=True)
    db = LibraryDatabase(str(library))
    try:
        api = db.new_api
        with api.write_lock:
            with sqlite3.connect(f'file:{library}/metadata.db?mode=ro', uri=True) as src, sqlite3.connect(backup) as dst:
                src.backup(dst)
            print(f'Backed up metadata.db to {backup}', flush=True)
            # Calibre-Web's write lock, held from the link check through the removal, so nothing links to a
            # record in between.
            web = sqlite3.connect(str(app_db), timeout=30, isolation_level=None) if app_db.is_file() else None
            try:
                if web:
                    web.execute('BEGIN IMMEDIATE')
                for r in records:
                    book_id, uuid, title = r['calibre_id'], r['uuid'], r['title']

                    def skip(reason):
                        event(book_id, title, uuid, record_skipped=reason)

                    if not api.has_id(book_id) or str(api.field_for('uuid', book_id)).lower() != uuid.lower():
                        skip('The record is no longer in Calibre under this id.')
                        continue
                    if (library / api.field_for('path', book_id)).exists():
                        skip('Its folder is back on disk. Check again.')
                        continue
                    if web is None:
                        skip("Calibre-Web's app.db could not be read, so its links could not be checked.")
                        continue
                    links = app_db_links(web, book_id)
                    if links:
                        skip('Calibre-Web still links to it: ' + ', '.join(f'{t} ({n})' for t, n in sorted(links.items())) + '.')
                        continue
                    api.remove_books([book_id], permanent=False)
                    event(book_id, title, uuid, record_removed={'removed_id': book_id, 'removed_uuid': uuid, 'backup': str(backup)})
            finally:
                if web:
                    web.execute('ROLLBACK')
                    web.close()
    finally:
        db.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('library', type=pathlib.Path)
    parser.add_argument('app_db', type=pathlib.Path)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    if not args.apply:
        raise RepairPlanError('The repair preview runs in corpus-mcp; this script only applies it (--apply).')
    health = health_module()
    plan, folders, records = read_plan(sys.stdin, health.ID_SUFFIX)
    library = args.library.resolve()
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%d-%H%M%S-%f')
    if plan.get('backups'):
        backup_dir = os.environ.get('CORPUS_BACKUP_DIR')
        move_backups(health, library, pathlib.Path(backup_dir) if backup_dir else None, plan['backup_items'])
    if folders:
        move_folders(health, library, folders, stamp)
    if records:
        remove_records(library, args.app_db, records, stamp)


if __name__ == '__main__':
    try:
        main()
    except RepairPlanError as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
