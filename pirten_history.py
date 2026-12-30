"""Project-local handoff journal. Only the project lock holder may mutate it."""
import errno
import hashlib
import json
import os
import re
import sys
import tempfile
import time

if sys.platform == 'win32':
    import msvcrt
else:
    import fcntl


LEGACY = ('starting', 'failed', 'uncertain', 'completed', 'draft')
UNRESOLVED = ('starting', 'running', 'uncertain')
EXECUTION = LEGACY + ('running', 'reviewed')
DESKTOP = ('notRequested', 'pending', 'requested', 'failed', 'unavailable', 'unknown', 'unverified')
LIMIT = 65536


def valid_id(value):
    """Accept only canonical UUID-shaped CLI thread IDs."""
    return isinstance(value, str) and bool(re.fullmatch(r'[\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12}', value, re.ASCII))


def paths(home, project):
    """Locate the existing v1 lock and journal without changing the key."""
    state = home / 'magpie-turn-guard'
    if state.is_symlink():
        raise ValueError('invalid state directory')
    key = hashlib.sha256(os.fsencode(project)).hexdigest()
    lock, journal = state / key, state / (key + '.json')
    if lock.is_symlink() or journal.is_symlink():
        raise ValueError('invalid state path')
    return lock, journal


def lock_file(stream):
    """Retain the existing platform-specific nonblocking lock."""
    if sys.platform != 'win32':
        fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return
    stream.seek(0)
    try:
        msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError as exc:
        if exc.errno != errno.EACCES:
            raise
        raise BlockingIOError(errno.EAGAIN, 'project locked') from exc


def _unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('duplicate journal key')
    return result


def _validate(history):
    if not isinstance(history, dict) or len(history) > 128:
        raise ValueError('invalid history')
    for digest, row in history.items():
        if not re.fullmatch('[a-f0-9]{64}', digest) or not isinstance(row, dict):
            raise ValueError('invalid digest or record')
        if set(row) != {'execution', 'desktop', 'threadId', 'provider', 'updatedAt'}:
            raise ValueError('invalid record fields')
        if row['execution'] not in EXECUTION or row['desktop'] not in DESKTOP:
            raise ValueError('invalid status')
        if type(row['updatedAt']) is not int or not 0 <= row['updatedAt'] < 2**53:
            raise ValueError('invalid timestamp')
        if row['provider'] not in (None, 'pirten', 'magpie'):
            raise ValueError('invalid provider')
        if row['threadId'] is not None and (not valid_id(row['threadId']) or not row['provider']):
            raise ValueError('invalid target')
    return history


def load_history(path, lock):
    """Import pre-1.4.4 lock digests and v1 status maps without rewriting them."""
    if path.is_symlink():
        raise ValueError('invalid state path')
    if not path.exists():
        lock.seek(0)
        digest = lock.read(66).strip()
        saved = {digest: 'completed'} if digest else {}
    else:
        if not path.is_file() or path.stat().st_size > LIMIT:
            raise ValueError('invalid state file')
        try:
            saved = json.loads(path.read_text(encoding='utf-8'), object_pairs_hook=_unique)
        except (ValueError, RecursionError) as error:
            raise ValueError('invalid journal data') from error
    if not isinstance(saved, dict):
        raise ValueError('invalid journal')
    if set(saved) == {'version', 'entries'} and saved['version'] == 2:
        return _validate(saved['entries'])
    if any(value not in LEGACY for value in saved.values()):
        raise ValueError('invalid legacy record')
    return _validate({key: {'execution': value, 'desktop': 'unknown', 'threadId': None,
                            'provider': None, 'updatedAt': 0} for key, value in saved.items()})


def _atomic_write(path, payload):
    data = json.dumps(payload, separators=(',', ':')).encode('utf-8')
    if len(data) > LIMIT or path.is_symlink():
        raise ValueError('unsafe journal write')
    temp = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
            temp = stream.name
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
        temp = None
        if sys.platform.startswith('linux'):
            directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
    finally:
        if temp:
            os.unlink(temp)


def record_status(path, history, digest, status, **changes):
    """Merge independent execution and desktop progress after successful persistence."""
    updated = history.copy()
    row = updated.pop(digest, {'desktop': 'notRequested', 'threadId': None, 'provider': None}).copy()
    row.update(changes, execution=status, updatedAt=time.time_ns() // 1_000_000)
    if len(updated) >= 128:
        oldest = next((key for key, value in updated.items() if value['execution'] not in UNRESOLVED), None)
        if not oldest:
            raise ValueError('unresolved journal full')
        del updated[oldest]
    updated[digest] = row
    _atomic_write(path, {'version': 2, 'entries': _validate(updated)})
    history.clear()
    history.update(updated)
    return row


def export_v1(history):
    """Produce a non-replayable legacy mapping for an offline downgrade."""
    return {key: 'uncertain' if row['execution'] in UNRESOLVED else
            'draft' if row['execution'] == 'draft' else 'completed' for key, row in history.items()}
