"""Exercise desktop dispatch and durable recovery without touching a real account."""
from __future__ import annotations

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit

from pirten_desktop import open_desktop, open_verified
from pirten_execution import recover, resume_once
from pirten_history import export_v1, load_history, paths, record_status
from pirten_source import Candidate, completed_session, handoff

THREAD = '12345678-1234-1234-1234-123456789abc'


class HandoffTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.project = self.home / '项目 A & B #100%'
        self.project.mkdir()
        self.lock, self.path = paths(self.home, self.project)
        self.lock.parent.mkdir()
        self.lock.touch()
        self.target = self.project / 'HANDOFF.md'
        self.target.write_text('目标 已完成 验证 下一步 约束', encoding='utf-8')
        self.source = Candidate('magpie', 'pirten/demo', 'high', 'read-only', 'old', 'one', self.target)

    def saved(self):
        with self.lock.open() as lock:
            return load_history(self.path, lock)

    def submit(self, draft=False, eligible=lambda: True):
        resume_once(self.path, self.saved(), handoff(self.target), self.project, 'codex', self.source,
                    True, draft, not draft, lambda _: False, eligible)

    @patch('sys.platform', 'linux')
    @patch('pirten_desktop.available', return_value=True)
    @patch('subprocess.run')
    @patch('subprocess.Popen')
    def test_draft_encoded_once_and_no_auto_submission(self, child, run, available):
        self.submit(draft=True)
        self.submit(draft=True)
        child.assert_not_called()
        run.assert_called_once()
        opener, url = run.call_args.args[0]
        self.assertEqual(opener, 'xdg-open')
        query = parse_qs(urlsplit(url).query)
        self.assertEqual(query['path'], [str(self.project)])
        self.assertEqual(set(query), {'path', 'prompt'})
        self.assertNotIn('目标 已完成', query['prompt'][0])
        self.assertEqual(next(iter(self.saved().values()))['execution'], 'draft')

    @patch('sys.platform', 'linux')
    @patch('shutil.which', return_value='xdg-open')
    @patch('subprocess.run')
    def test_no_graphical_session_or_wrong_handler(self, run, which):
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(open_desktop(self.project, 'model'), 'unavailable')
            run.assert_not_called()
        with patch.dict(os.environ, WAYLAND_DISPLAY='test', DBUS_SESSION_BUS_ADDRESS='test'):
            run.return_value.stdout = b'other.desktop\n'
            self.assertEqual(open_desktop(self.project, 'model'), 'unavailable')
            self.assertEqual(run.call_args.args[0][0], 'xdg-mime')
            run.assert_called_once()

    @patch('sys.platform', 'linux')
    @patch('pirten_desktop.available', return_value=True)
    @patch('pirten_desktop._read_thread')
    @patch('subprocess.run')
    def test_identity_checks_and_timeout(self, run, read, available):
        valid = {'id': THREAD, 'source': 'exec', 'cwd': str(self.project), 'modelProvider': 'magpie'}
        for wrong in ({'id': 'other'}, {'source': 'cli'}, {'cwd': str(self.home)}, {'modelProvider': 'pirten'}):
            read.return_value = {**valid, **wrong}
            self.assertEqual(open_verified(self.project, 'magpie', THREAD), 'unverified')
        run.assert_not_called()
        read.return_value = valid
        run.side_effect = subprocess.TimeoutExpired('xdg-open', 10)
        self.assertEqual(open_verified(self.project, 'magpie', THREAD), 'unknown')
        run.assert_called_once()
        self.assertEqual(run.call_args.args[0], ['xdg-open', 'codex://threads/' + THREAD])

    @patch('sys.platform', 'linux')
    @patch('pirten_execution.open_verified', return_value='failed')
    @patch('subprocess.Popen')
    def test_cli_done_before_dispatch_and_reopen_never_submits(self, spawn, show):
        child = spawn.return_value.__enter__.return_value
        child.stdout = [json.dumps({'type': 'thread.started', 'thread_id': THREAD}),
                        '{"type":"item.completed","item":{"type":"error"}}',
                        '{"type":"turn.started"}', '{"type":"turn.completed"}']
        child.wait.return_value = 0
        show.side_effect = lambda *_: 'failed' if child.wait.called else self.fail('opened too early')
        self.submit()
        self.submit()
        show.assert_called_once_with(self.project, 'magpie', THREAD)
        row = next(iter(self.saved().values()))
        self.assertEqual((row['execution'], row['desktop'], row['threadId']), ('completed', 'failed', THREAD))
        show.side_effect = None
        show.return_value = 'requested'
        with patch('builtins.input', return_value='1'):
            recover(self.project, self.home, 'reopen')
        self.assertEqual(show.call_count, 2)
        spawn.assert_called_once()
        command = spawn.call_args.args[0]
        self.assertEqual(command[command.index('--sandbox') + 1], 'read-only')

    @patch('subprocess.Popen', side_effect=OSError())
    def test_retry_rechecks_the_session(self, spawn):
        self.submit(eligible=Mock(side_effect=[True, False]))
        spawn.assert_called_once()
        self.assertEqual(next(iter(self.saved().values()))['execution'], 'failed')

    @patch('subprocess.Popen')
    def test_reconcile_does_not_replay_uncertain_or_new_work(self, spawn):
        current = handoff(self.target)
        assert current is not None
        record_status(self.path, {}, current[1], 'running', provider='magpie', threadId=THREAD)
        self.submit()
        with patch('builtins.input', side_effect=['1', 'REVIEWED']):
            recover(self.project, self.home, 'reconcile')
        self.submit()
        spawn.assert_not_called()
        self.assertEqual(self.saved()[current[1]]['execution'], 'reviewed')

    def test_migration_capacity_and_downgrade(self):
        legacy = {f'{i:064x}': 'completed' for i in range(128)}
        legacy['0' * 64] = 'uncertain'
        self.path.write_text(json.dumps(legacy))
        history = self.saved()
        for i in range(128, 256):
            record_status(self.path, history, f'{i:064x}', 'completed', desktop='requested',
                          provider='magpie', threadId=THREAD)
        self.assertEqual(len(history), 128)
        self.assertEqual(history, self.saved())
        self.assertEqual(export_v1(history)['0' * 64], 'uncertain')
        self.assertNotIn(f'{1:064x}', history)
        self.assertNotIn(str(self.project), self.path.read_text())

    def test_source_policy_route_and_completion(self):
        def candidate(source='cli', mode: str | None = 'read-only', model='pirten/demo', end='task_complete', message=None):
            path = self.home / 'sample.jsonl'
            records = [
                ('session_meta', {'source': source, 'cwd': str(self.project), 'model_provider': 'magpie'}),
                ('event_msg', {'type': 'task_started', 'turn_id': 'one'}),
                ('turn_context', {'turn_id': 'one', 'cwd': str(self.project), 'model': model,
                                  'approval_policy': 'on-request', 'sandbox_policy': {'type': mode}}),
                ('event_msg', {'type': end, 'turn_id': 'one', 'last_agent_message':
                               message or '交接点 新开 HANDOFF.md 继续执行'}),
            ]
            path.write_text(''.join(json.dumps({'type': kind, 'payload': value,
                                                'timestamp': f'1970-01-01T00:00:0{i}Z'}) + '\n'
                                    for i, (kind, value) in enumerate(records)), encoding='utf-8')
            return completed_session(path, self.project, 2.5)

        for source in ('cli', 'exec', 'vscode', 'appServer'):
            result = candidate(source=source)
            assert result is not None
            self.assertEqual(result.sandbox, 'read-only')
        for mode in ('custom', 'danger-full-access', None):
            result = candidate(mode=mode)
            assert result is not None
            self.assertFalse(result.sandbox)
        for bad in ({'source': 'unknown'}, {'model': 'group/demo'}, {'model': 'alias/demo'},
                    {'message': 'finished'}, {'end': 'turn_aborted'}):
            self.assertIsNone(candidate(**bad))
