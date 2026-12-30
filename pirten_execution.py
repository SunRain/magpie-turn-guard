"""Single-submission Codex runner and local handoff recovery commands."""
import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

from pirten_desktop import PROMPT, open_desktop, open_verified, show_thread
from pirten_history import (
    UNRESOLVED,
    export_v1,
    load_history,
    lock_file,
    paths,
    record_status,
    valid_id,
)
from pirten_source import handoff

DESKTOP_TEXT = {
    'requested': '已请求打开 Codex 桌面，请核对项目和会话。',
    'failed': '桌面打开失败。',
    'unknown': '桌面响应超时，请核对是否已打开。',
    'unavailable': '桌面不可用，请检查图形会话、用户总线与 codex:// 默认应用。',
    'unverified': '未能核对新线程，请检查桌面安装和 CODEX_HOME。',
}


def report(managed, event, message, **details):
    """Emit only fixed status descriptions and non-sensitive enum values to the host."""
    if managed:
        try:
            print(json.dumps({'event': event, 'message': message, **details}, ensure_ascii=False), flush=True)
        except BrokenPipeError:
            # The host exited. Finish the accepted task and its journal under the lock.
            return
    else:
        print(message, flush=True)


class LaunchFailed(OSError):
    """The OS failed to start Codex, so no task was accepted."""


def _events(process, source, managed, update, show_mac, pool):
    thread = None
    completed = failed = invalid = started = False
    opening = None
    assert process.stdout is not None
    for line in process.stdout:
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if not isinstance(event, dict):
            continue
        kind = event.get('type')
        if kind == 'thread.started':
            value = event.get('thread_id')
            if not valid_id(value) or value == source or (thread and thread != value):
                invalid = True
                update('running', threadId=None)
            elif not invalid and not thread:
                thread = value
                update('running', threadId=value)
                if not managed:
                    print('新会话', value, flush=True)
        elif kind == 'turn.started':
            started = True
        elif kind == 'turn.completed':
            completed = True
        elif kind in ('turn.failed', 'error'):
            failed = True
        elif kind == 'item.completed' and not managed:
            item = event.get('item') or {}
            if item.get('type') == 'agent_message':
                print(item.get('text', ''), flush=True)
        if show_mac and started and thread and not (invalid or failed or opening):
            opening = pool.submit(show_thread, thread)
    success = process.wait() == 0 and completed and not failed
    return success, None if invalid else thread, opening.result() if opening else None


def launch(binary, project, candidate, managed, show, update):
    """Start exactly one CLI task. Linux opens only after the CLI releases the writer."""
    if (candidate.sandbox not in ('read-only', 'workspace-write')
            or candidate.approval not in ('untrusted', 'on-request', 'never')):
        raise ValueError('unverified execution permissions')
    command = [binary, 'exec', '--cd', str(project), '--sandbox', candidate.sandbox,
               '--approvals-reviewer', 'user', '-c', f'model_provider="{candidate.provider}"',
               '-c', f'approval_policy="{candidate.approval}"', '-c', 'sandbox_workspace_write.network_access=false',
               '-c', 'sandbox_workspace_write.writable_roots=[]', '--model', candidate.model, '--json']
    if candidate.effort:
        command.extend(['--effort', candidate.effort])
    command.append(PROMPT)
    try:
        child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, text=True,
                                 encoding='utf-8', errors='replace', stderr=subprocess.DEVNULL if managed else None)
    except OSError as exc:
        raise LaunchFailed('Codex 进程未能启动。') from exc
    mac = show and sys.platform == 'darwin'
    with child as process, ThreadPoolExecutor(max_workers=1) as pool:
        try:
            update('running')
            success, thread, opened = _events(process, candidate.thread, managed, update, mac, pool)
        except (OSError, ValueError):
            # Even if journal persistence fails, keep draining stdout until CLI exit.
            process.communicate()
            raise
    if not success:
        update('uncertain', desktop=opened or 'notRequested')
        return False
    update('completed')
    if show:
        if not opened:
            opened = show_thread(thread) if mac else open_verified(project, candidate.provider, thread)
        update('completed', desktop=opened)
    return True


def resume_once(path, history, current, project, binary, candidate, managed, desktop, show, disconnected, eligible):
    """Journal intent before launch and retry only an unambiguously failed process creation."""
    digest = current[1]
    if digest in history or any(row['execution'] in UNRESOLVED for row in history.values()):
        return

    def update(status, **changes):
        row = record_status(path, history, digest, status, **changes)
        messages = {'starting': '准备交接。', 'running': 'CLI 执行中，请勿重复发送。',
                    'completed': 'CLI 已结束。', 'uncertain': '交接结果待核对，请先检查已有会话。',
                    'failed': 'CLI 启动失败。', 'draft': '草稿需手动发送。'}
        message = messages[status] + DESKTOP_TEXT.get(row['desktop'], '')
        report(managed, 'progress', message, execution=status, desktop=row['desktop'])

    for attempt in range(2):
        if not eligible() or handoff(project / 'HANDOFF.md') != current or (managed and disconnected(0)):
            report(managed, 'skipped', '交接文件或原会话已变化，已取消本次尝试。')
            return
        update('starting', provider=candidate.provider, desktop='pending' if desktop or show else 'notRequested')
        if desktop:
            result = open_desktop(project, candidate.model)
            update('draft', desktop=result)
            if not managed and result != 'requested':
                raise SystemExit(1)
            return
        try:
            success = launch(binary, project, candidate, managed, show, update)
        except LaunchFailed:
            update('failed', desktop='notRequested')
            if not attempt and not disconnected(2):
                continue
            if not managed:
                raise SystemExit(1) from None
            return
        if not success:
            raise SystemExit(1)
        return


def recover(project, home, action):
    """Inspect or open one existing record. Reconciliation requires an exclusive lock."""
    lock_path, path = paths(home, project)
    if not lock_path.exists():
        raise SystemExit('没有该项目的交接记录。')
    with lock_path.open('r+' if action in ('reconcile', 'export') else 'r') as lock:
        if action in ('reconcile', 'export'):
            try:
                lock_file(lock)
            except BlockingIOError:
                raise SystemExit('请先关闭该项目监听并等待在途任务结束。') from None
        history = load_history(path, lock)
        if action == 'export':
            print(json.dumps(export_v1(history)))
            return
        rows = list(reversed(history.items()))
        for i, (_, row) in enumerate(rows, 1):
            stamp = datetime.fromtimestamp(row['updatedAt'] / 1000) if row['updatedAt'] else '旧记录'
            print(i, stamp, row['execution'], row['desktop'], row['threadId'] or '没有线程 ID')
        if action == 'inspect':
            return
        index = input('选择上面记录的序号，回车取消：').strip()
        if not index.isdecimal() or not 1 <= int(index) <= len(rows):
            raise SystemExit('未选择有效记录。')
        digest, row = rows[int(index) - 1]
        if action == 'reopen':
            if row['execution'] in ('starting', 'running'):
                raise SystemExit('执行尚未结束或状态待核对。')
            result = open_verified(project, row['provider'], row['threadId'])
            print(DESKTOP_TEXT[result])
            if result != 'requested':
                raise SystemExit(1)
            return
        if row['execution'] not in UNRESOLVED:
            raise SystemExit('此记录无需核对。')
        if input('核对过已有线程并确认任务已停止或处理完毕后，输入 REVIEWED：') == 'REVIEWED':
            record_status(path, history, digest, 'reviewed')
            print('已标记核对完成。此交接不会重发。')
