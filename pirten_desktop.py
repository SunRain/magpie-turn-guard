"""Dispatch a draft or a verified existing local Codex thread."""
import json
import os
import selectors
import shutil
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import quote, urlencode

from pirten_history import valid_id

BUNDLED = '/usr/lib/chatgpt/resources/codex'
PROMPT = ('请先阅读项目根目录的 HANDOFF.md，核对当前代码与进度后，直接从「下一步」继续完成剩余任务。'
          '仅执行原任务授权范围内的工作，遇到需要用户确认的操作请停下说明。')


def available():
    """Check the current host session and the registered Linux handler before dispatch."""
    if sys.platform == 'darwin':
        return True
    if not sys.platform.startswith('linux') or not shutil.which('xdg-open'):
        return False
    env = os.environ
    if not (env.get('WAYLAND_DISPLAY') or env.get('DISPLAY')):
        return False
    if not env.get('DBUS_SESSION_BUS_ADDRESS') and not (Path(env.get('XDG_RUNTIME_DIR') or '/') / 'bus').is_socket():
        return False
    try:
        result = subprocess.run(['xdg-mime', 'query', 'default', 'x-scheme-handler/codex'],
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=3, check=True)
        return result.stdout.strip() == b'chatgpt.desktop'
    except (OSError, subprocess.SubprocessError):
        return False


def _dispatch(url):
    if not available():
        return 'unavailable'
    command = ['/usr/bin/open', '-b', 'com.openai.codex'] if sys.platform == 'darwin' else ['xdg-open']
    try:
        subprocess.run([*command, url], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=10, check=True)
        return 'requested'
    except subprocess.TimeoutExpired:
        return 'unknown'
    except (OSError, subprocess.CalledProcessError):
        return 'failed'


def open_desktop(project, model):
    """Prefill a new conversation, leaving submission entirely to the user."""
    prompt = f'本次交接使用 Pirten 的 {model}。请先核对当前项目。' + PROMPT
    query = urlencode({'path': str(project), 'prompt': prompt}, quote_via=quote)
    return _dispatch('codex://threads/new?' + query)


def show_thread(thread_id):
    """Open a validated thread ID without a prompt or any submission action."""
    if not valid_id(thread_id):
        return 'unverified'
    return _dispatch('codex://threads/' + thread_id)


def _read_thread(thread_id, timeout):
    messages = [
        {'id': 1, 'method': 'initialize', 'params': {'clientInfo': {'name': 'turn_guard', 'version': '1'}}},
        {'method': 'initialized'},
        {'id': 2, 'method': 'thread/read', 'params': {'threadId': thread_id, 'includeTurns': False}},
    ]
    data = ''.join(json.dumps(message) + '\n' for message in messages)
    binary = BUNDLED if sys.platform.startswith('linux') else shutil.which('codex')
    if not binary:
        raise FileNotFoundError('codex')
    # EOF before the response makes app-server cancel outstanding RPCs.
    with subprocess.Popen([binary, 'app-server', '--stdio'], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd=Path.home()) as proc:
        assert proc.stdin is not None and proc.stdout is not None
        try:
            proc.stdin.write(data.encode())
            proc.stdin.flush()
            return _response(proc.stdout, time.monotonic() + timeout)
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=0.2)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


def _response(stream, deadline):
    buffer = b''
    with selectors.DefaultSelector() as selector:
        selector.register(stream, selectors.EVENT_READ)
        while time.monotonic() < deadline and selector.select(deadline - time.monotonic()):
            chunk = os.read(stream.fileno(), 65536)
            if not chunk or len(buffer) > 1048576:
                break
            *lines, buffer = (buffer + chunk).split(b'\n')
            for line in lines:
                try:
                    response = json.loads(line)
                except ValueError as error:
                    raise ValueError('invalid metadata response') from error
                if response.get('id') == 2 and 'method' not in response:
                    return response.get('result', {}).get('thread')
    return None


def open_verified(project, provider, thread_id):
    """Check identity against the desktop's local store, never against the latest thread."""
    if not valid_id(thread_id) or provider not in ('pirten', 'magpie'):
        return 'unverified'
    if not available():
        return 'unavailable'
    end = time.monotonic() + 3
    for delay in (0, 0.25, 0.5, 1):
        if time.monotonic() + delay >= end:
            break
        time.sleep(delay)
        try:
            row = _read_thread(thread_id, max(0.01, end - time.monotonic()))
            if row is None:
                continue
            if (row.get('id') != thread_id or row.get('source') != 'exec'
                    or row.get('modelProvider') != provider or not row.get('cwd')
                    or Path(row['cwd']).resolve() != project):
                return 'unverified'
        except (OSError, ValueError, TypeError, AttributeError, RuntimeError, subprocess.SubprocessError):
            return 'unverified'
        return show_thread(thread_id)
    return 'unverified'
