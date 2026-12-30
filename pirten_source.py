"""Correlate a changed handoff document with one completed local Codex turn."""
from __future__ import annotations

import hashlib
import json
import os
import re
import stat
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path


@dataclass(frozen=True)
class Candidate:
    provider: str
    model: str
    effort: str | None
    sandbox: str
    thread: str
    turn: str
    path: Path
    approval: str = "on-request"


def timestamp(record):
    return datetime.fromisoformat(record["timestamp"].replace("Z", "+00:00")).timestamp()


def route(provider, model):
    if not isinstance(model, str) or not re.fullmatch(r"(?:pirten/)?[A-Za-z0-9_][A-Za-z0-9_.-]*", model):
        return False
    return provider == "pirten" or (provider == "magpie" and model.startswith("pirten/"))


def same_project(cwd, project):
    if not isinstance(cwd, str):
        return False
    path = Path(cwd)
    return path == project or (path.is_absolute() and path.resolve() == project)


def _sandbox(context, project):
    policy = context.get('sandbox_policy') or {}
    mode = policy.get('type')
    if mode not in ('read-only', 'workspace-write'):
        return None
    if context.get('approval_policy') not in ('on-request', 'never', 'untrusted'):
        return None
    if context.get('approvals_reviewer', 'user') != 'user':
        return None
    profile = context.get('permission_profile')
    if profile is not None:
        fs = profile.get('file_system', {})
        if profile.get('type') != 'managed' or fs.get('type') != 'restricted':
            return None
        if not _standard_access(fs.get('entries', []), project, mode):
            return None
    if policy.get('exclude_tmpdir_env_var') or policy.get('exclude_slash_tmp'):
        return None
    return mode


def _standard_access(entries, project, mode):
    # Reproduce only the built-in profiles. Custom restrictions require human review.
    grants = set()
    for entry in entries:
        path = entry.get('path', {})
        access = entry.get('access')
        if path.get('type') == 'special':
            grants.add((path.get('value', {}).get('kind'), access))
        elif path.get('type') == 'path':
            target = Path(path['path'])
            if target == project:
                grants.add(('project', access))
            elif not (target.parent == project and access == 'read'
                      and target.name in ('.git', '.agents', '.codex', '.aws')):
                return False
        else:
            return False
    expected = {('root', 'read')}
    if mode == 'workspace-write':
        expected.update({('tmpdir', 'write'), ('slash_tmp', 'write'), ('project', 'write')})
    return grants == expected


def _valid_prompt(message):
    return isinstance(message, str) and all(key in message for key in ('HANDOFF.md', '新开', '交接点', '继续执行'))


def _completed(stream, project, modified, provider):
    active = context = result = None
    started = 0
    for line in stream:
        if not line.endswith(b'\n'):
            return None
        try:
            record = json.loads(line)
        except ValueError:
            return None
        data = record.get('payload') or {}
        if record.get('type') == 'turn_context':
            if not active or data.get('turn_id') != active:
                continue
            if (data.get('model_provider', provider) != provider or not same_project(data.get('cwd'), project)
                    or not route(provider, data.get('model'))
                    or (context and context['model'] != data['model'])):
                active = context = None
            else:
                context = data
        elif record.get('type') == 'event_msg':
            kind = data.get('type')
            if kind == 'task_started':
                context = result = None
                active = data.get('turn_id')
                started = timestamp(record)
            elif kind in ('turn_aborted', 'error'):
                active = result = None
            elif kind == 'task_complete' and active and data.get('turn_id') == active:
                if context and started <= modified <= timestamp(record) and _valid_prompt(data.get('last_agent_message')):
                    result = context
                active = None
    return result


def completed_session(path, project, modified):
    """Return only a completed matching turn, including its execution policy."""
    with path.open('rb') as stream:
        try:
            first = json.loads(stream.readline())
        except ValueError:
            return None
        meta = first['payload']
        if first.get('type') != 'session_meta' or not same_project(meta.get('cwd'), project):
            return None
        if meta.get('source') not in ('cli', 'vscode', 'exec', 'appServer'):
            return None
        provider = meta.get('model_provider')
        if provider not in ('pirten', 'magpie'):
            return None
        context = _completed(stream, project, modified, provider)
    if not context:
        return None
    level = context.get('effort')
    if level not in (None, 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'):
        return None
    return Candidate(provider, context['model'], level, _sandbox(context, project) or '',
                     meta.get('id', ''), context['turn_id'], path, context.get('approval_policy', ''))


def candidates(sessions, project, modified):
    """Collect all matching sources before deciding whether the handoff is ambiguous."""
    found = []
    for path in sessions.glob('*/*/*/rollout-*.jsonl'):
        try:
            if path.is_symlink() or not path.is_file() or path.stat().st_mtime < modified:
                continue
            candidate = completed_session(path, project, modified)
            if candidate:
                found.append(candidate)
        except (ValueError, KeyError, TypeError, AttributeError, OverflowError):
            continue  # Incomplete rollout records may become readable on the next poll.
    return found


def handoff(path):
    """Read one stable, bounded regular file and retain its identity for rechecks."""
    try:
        before = path.lstat()
        if not stat.S_ISREG(before.st_mode) or before.st_size > 131072:
            return None
        flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_BINARY', 0)
        with os.fdopen(os.open(path, flags), 'rb') as stream:
            content = stream.read(131073)
            after = os.fstat(stream.fileno())
        if not os.path.samestat(before, after) or before.st_mtime_ns != after.st_mtime_ns or len(content) != before.st_size:
            return None
        text = content.decode('utf-8')
    except (FileNotFoundError, UnicodeError):
        return None
    if not all(word in text for word in ('目标', '已完成', '验证', '下一步', '约束')):
        return None
    return before.st_mtime, hashlib.sha256(content).hexdigest(), before.st_ino, before.st_mtime_ns
