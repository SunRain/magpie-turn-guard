import errno
import json
import os
import runpy
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from pirten_desktop import show_thread
from pirten_execution import launch
from pirten_history import record_status
from pirten_source import Candidate, completed_session


SOURCE = Candidate('magpie', 'pirten/model', 'persistent', 'workspace-write', 'source', 'turn', Path('test.jsonl'))
runner = runpy.run_path(str(Path(__file__).with_name("pirten-auto.py")))


def setUpModule():
    runner["use_utf8_stdio"]()


class DesktopTests(unittest.TestCase):
    def test_handoff_effort_is_per_turn(self):
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            path = project / "rollout.jsonl"
            for level in ("persistent", "medium", None, "unknown"):
                records = []

                def add(kind, **payload):
                    records.append(json.dumps(dict(type=kind, payload=payload,
                                                   timestamp=f"1970-01-01T00:00:0{len(records)}Z")))

                add("session_meta", cwd=directory, source="vscode", model_provider="magpie")
                add("event_msg", type="task_started", turn_id="old")
                add("turn_context", cwd=directory, model="pirten/model", effort="ultra", turn_id="old")
                add("event_msg", type="turn_aborted", turn_id="old")
                add("event_msg", type="task_started", turn_id="new")
                add("turn_context", cwd=directory, model="pirten/model", effort=level, turn_id="new")
                add("event_msg", type="task_complete", turn_id="new",
                    last_agent_message="已到交接点，请新开会话，阅读 HANDOFF.md 继续执行")
                path.write_text("\n".join(records) + "\n")
                result = completed_session(path, project, 5.5)
                if level == 'unknown':
                    self.assertIsNone(result)
                else:
                    assert result is not None
                    self.assertEqual((result.provider, result.model, result.effort), ('magpie', 'pirten/model', level))

    def test_open_same_thread_once_without_resubmitting(self):
        thread_id = "12345678-1234-1234-1234-123456789abc"
        for show, outcome in ((False, None), (True, 'requested'), (True, 'failed')):
            with patch('sys.platform', 'linux'), patch('subprocess.Popen') as spawn, \
                    patch('pirten_execution.open_verified', return_value=outcome) as opener:
                process = spawn.return_value.__enter__.return_value
                process.wait.return_value = 0
                process.stdout = [json.dumps({"type": kind, "thread_id": thread_id}) for kind in
                                  ("thread.started", "turn.started", "item.started", "turn.completed")]
                update = Mock()
                launch('codex', Path.cwd(), SOURCE, True, show, update)
                command = spawn.call_args.args[0]
                self.assertEqual(command[command.index("--effort") + 1], "persistent")
                spawn.assert_called_once()
                if show:
                    opener.assert_called_once_with(Path.cwd(), 'magpie', thread_id)
                    update.assert_called_with('completed', desktop=outcome)
                else:
                    opener.assert_not_called()

    def test_invalid_thread_id_never_opens_url(self):
        with patch("subprocess.run") as opener:
            show_thread("new?prompt=unexpected")
            opener.assert_not_called()


class WindowsCompatTests(unittest.TestCase):
    def test_stdin_pipe_detects_host_shutdown(self):
        read_fd, write_fd = os.pipe()
        with os.fdopen(read_fd, "rb") as reader, patch("sys.stdin", reader):
            with os.fdopen(write_fd, "wb"):
                disconnected = runner["watch_stdin"]()
                self.assertFalse(disconnected(0))
            self.assertTrue(disconnected(5))
            self.assertTrue(disconnected(0))

    def test_invalid_project_exits_with_stdin_open(self):
        with tempfile.TemporaryDirectory() as directory:
            script = Path(__file__).with_name("pirten-auto.py")
            env = dict(os.environ, CODEX_HOME=directory)
            fake = Path(directory) / ("codex.exe" if os.name == "nt" else "codex")
            fake.touch(mode=0o755)
            env["PATH"] = directory
            with subprocess.Popen([sys.executable, "-I", "-u", str(script), "--managed", directory],
                                  env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE) as proc:
                try:
                    self.assertEqual(proc.wait(timeout=10), 1)
                    assert proc.stdout is not None and proc.stderr is not None
                    self.assertIn("Git 项目", proc.stdout.read().decode("utf-8"))
                    self.assertNotIn(b"Fatal Python error", proc.stderr.read())
                finally:
                    if proc.poll() is None:
                        proc.kill()

    def test_lock_contention_and_release(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "lock"
            with path.open("a+") as second:
                with path.open("a+") as first:
                    runner["lock_file"](first)
                    with self.assertRaises(BlockingIOError):
                        runner["lock_file"](second)
                runner["lock_file"](second)

    def test_io_error_is_not_lock_contention(self):
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            (project / "sessions").mkdir()
            error = OSError(errno.EIO, "disk error")
            with patch.dict(runner["watch"].__globals__, lock_file=Mock(side_effect=error)):
                with self.assertRaises(OSError) as raised:
                    runner["watch"](project, project, "codex")
                self.assertEqual(raised.exception.errno, errno.EIO)

    def test_launch_decodes_child_stdout_as_utf8(self):
        with patch("subprocess.Popen") as spawn:
            process = spawn.return_value.__enter__.return_value
            process.wait.return_value = 0
            process.stdout = [json.dumps({"type": "turn.completed"})]
            launch('codex', Path.cwd(), SOURCE, True, False, Mock())
            self.assertEqual(spawn.call_args.kwargs.get("encoding"), "utf-8")


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.project = Path(folder.name)
        self.path = self.project / 'state.json'
        self.lock = self.project / 'lock'
        self.lock.touch()
        self.target = self.project / 'HANDOFF.md'
        self.target.write_text('目标 已完成 验证 下一步 约束', encoding='utf-8')
        self.current = runner['handoff'](self.target)
        self.digest = self.current[1]

    def history(self):
        with self.lock.open() as lock:
            return runner['load_history'](self.path, lock)

    def resume(self, wait=lambda seconds: False):
        runner['resume_once'](self.path, self.history(), self.current, self.project, 'codex',
                              SOURCE, True, False, False, wait, lambda: True)

    def test_start_failure_retries_once_and_records_success(self):
        with patch('subprocess.Popen') as spawn:
            child = spawn.return_value
            proc = child.__enter__.return_value
            proc.stdout = [json.dumps({'type': 'turn.completed'})]
            proc.wait.return_value = 0
            spawn.side_effect = [OSError(), child]
            self.resume()
            self.resume()
            self.assertEqual(spawn.call_count, 2)
            self.assertEqual(self.history()[self.digest]['execution'], 'completed')

    def test_bounded_retry_and_changed_file(self):
        with patch('subprocess.Popen', side_effect=OSError()) as spawn:
            self.resume()
            self.assertEqual(spawn.call_count, 2)
            self.assertEqual(self.history()[self.digest]['execution'], 'failed')
            self.resume(lambda seconds: self.target.unlink())
            self.assertEqual(spawn.call_count, 2)

    def test_no_replay_after_uncertain_execution_or_old_digest(self):
        with patch('subprocess.Popen') as spawn:
            self.lock.write_text(self.digest)
            self.resume()
            spawn.assert_not_called()
            self.lock.write_text('')
            proc = spawn.return_value.__enter__.return_value
            proc.stdout = [json.dumps({'type': 'thread.started', 'thread_id': 'demo'})]
            proc.wait.return_value = 1
            with self.assertRaises(SystemExit):
                self.resume()
            self.resume()
            self.assertEqual(self.history()[self.digest]['execution'], 'uncertain')
            spawn.assert_called_once()

    def test_atomic_failure_preserves_last_record(self):
        history = {}
        record_status(self.path, history, self.digest, 'starting')
        with patch('os.replace', side_effect=OSError()), self.assertRaises(OSError):
            record_status(self.path, history, self.digest, 'completed')
        self.assertEqual(history, self.history())
        self.assertEqual(history[self.digest]['execution'], 'starting')
        with patch('subprocess.Popen') as spawn:
            self.resume()
            spawn.assert_not_called()
        self.assertEqual(set(self.project.iterdir()), {self.path, self.lock, self.target})

    def test_corrupt_record_is_not_overwritten(self):
        for data in ('{', '[]', '{"bad": "completed"}'):
            self.path.write_text(data)
            with self.assertRaises(ValueError):
                self.resume()
            self.assertEqual(self.path.read_text(), data)
