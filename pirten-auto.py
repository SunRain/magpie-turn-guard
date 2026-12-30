import argparse
import io
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

if sys.platform == 'win32':
    import threading
else:
    import select

# The managed entry runs with -I. Load helpers from the installed plugin only.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from pirten_desktop import BUNDLED, available
from pirten_execution import recover, report, resume_once
from pirten_history import UNRESOLVED, load_history, lock_file, paths
from pirten_source import candidates, handoff


def use_utf8_stdio():
    for stream in (sys.stdout, sys.stderr):
        if isinstance(stream, io.TextIOWrapper) and not stream.closed:
            stream.reconfigure(encoding="utf-8", errors="replace")


def watch_stdin():
    fd = sys.stdin.fileno()
    if sys.platform != "win32":
        return lambda timeout: bool(select.select([fd], [], [], timeout)[0])

    closed = threading.Event()

    def probe():
        # The host only closes this pipe. Avoid holding a buffered reader lock at shutdown.
        try:
            os.read(fd, 1)
        except OSError:
            pass
        finally:
            closed.set()

    threading.Thread(target=probe, daemon=True).start()
    return closed.wait


def _rules(project):
    bash = shutil.which('bash')
    if not bash:
        report(True, 'notice', '未找到 bash，请手动配置 Pirten 交接规则。')
        return
    env = {**os.environ, 'MAGPIE_PIRTEN_PROJECT_ONLY': '1',
           'MAGPIE_PIRTEN_PYTHON': Path(sys.executable).as_posix(), 'PYTHONIOENCODING': 'utf-8'}
    script = Path(__file__).with_name('ctl.sh').as_posix()
    try:
        subprocess.run([bash, script, 'pirten-handoff', '--project', str(project)], env=env,
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, timeout=15, check=True)
    except (OSError, subprocess.SubprocessError) as exc:
        raise OSError('项目交接规则配置失败') from exc


def _listen(project, sessions, state_path, history, binary, managed, desktop, show, disconnected):
    target = project / 'HANDOFF.md'
    previous = handoff(target)
    can_open = (not (show or desktop) or (available() and
                (not show or sys.platform == 'darwin' or Path(BUNDLED).is_file())))
    since = time.time()
    message = '已开始监听 Pirten 交接。' if managed else '等待本项目下一次 Pirten 交接，Ctrl+C 取消。'
    report(managed, 'ready', message + ('' if can_open else '桌面不可用。'), available=can_open)
    while not disconnected(2):
        current = handoff(target)
        if not current or current[0] < since or (previous and previous[1] == current[1]):
            continue
        if current[1] in history:
            previous = current
            report(managed, 'skipped', '重复交接，已跳过。')
            continue
        matches = candidates(sessions, project, current[0])
        if len(matches) > 1:
            report(managed, 'ambiguous', '多个会话同时交接，请人工核对。')
            raise SystemExit(1)
        if not matches:
            if time.time() - current[0] > 300:
                previous = current
                report(managed, 'skipped', '未匹配到有效的 Pirten 完成事件，继续等待下一份交接。')
            continue
        previous = current
        candidate = matches[0]
        if not desktop and not candidate.sandbox:
            report(managed, 'policy', '无法安全继承原权限，请人工核对。')
            continue

        def eligible(modified=current[0], expected=matches):
            return (project.resolve() == project and (project / '.git').exists()
                    and candidates(sessions, project, modified) == expected)

        resume_once(state_path, history, current, project, binary, candidate,
                    managed, desktop, show, disconnected, eligible)
        if not managed:
            return


def watch(project, home, binary, managed=False, desktop=False, show=False):
    """Hold the project lock until the last accepted task has finished."""
    disconnected = watch_stdin() if managed else time.sleep
    sessions = home / 'sessions'
    if not managed and not sessions.is_dir():
        report(False, 'invalid', '请核对 CODEX_HOME。')
        raise SystemExit('找不到本地 Codex 会话目录。')
    lock_path, state_path = paths(home, project)
    lock_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with lock_path.open('a+') as lock:
        while True:
            try:
                lock_file(lock)
                break
            except BlockingIOError:
                if not managed:
                    raise SystemExit('此项目已有交接监听或续跑任务。') from None
                if disconnected(1):
                    return
        history = load_history(state_path, lock)
        if any(row['execution'] in UNRESOLVED for row in history.values()):
            report(managed, 'blocked', '存在结果待核对的交接，请先检查已有会话。')
            raise SystemExit(1)
        if project == project.parent or not (project / '.git').exists():
            report(managed, 'invalid', '请选择已信任的 Git 项目根目录。')
            raise SystemExit(1)
        if managed:
            if disconnected(0):
                return
            _rules(project)
        _listen(project, sessions, state_path, history, binary, managed, desktop, show, disconnected)


def main():
    """Run one listener or one explicitly selected local recovery action."""
    use_utf8_stdio()
    parser = argparse.ArgumentParser(description='Pirten 交接监听与本地恢复')
    parser.add_argument('project', nargs='?', default='.')
    parser.add_argument('--prompt-project', action='store_true')
    parser.add_argument('--managed', action='store_true', help=argparse.SUPPRESS)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--desktop', action='store_true', help='仅预填桌面草稿，核对后手动发送')
    mode.add_argument('--show-thread', action='store_true', help='CLI 自动执行一次，桌面不可用时仍执行')
    for action, help_text in [('inspect', '查看本地记录'), ('reopen', '仅打开已有线程'),
                              ('reconcile', '核对未决任务'), ('export', '向标准输出导出 v1 防重记录')]:
        mode.add_argument('--' + action, action='store_const', const=action, dest='action', help=help_text)
    args = parser.parse_args()
    directory = input('请输入项目根目录：').strip() if args.prompt_project else args.project
    project = Path(directory).expanduser().resolve()
    if not directory or not project.is_dir():
        parser.error('项目目录无效')
    if args.managed and args.action:
        parser.error('恢复操作仅限本地手动执行')
    home = Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex').expanduser().resolve()
    os.environ['CODEX_HOME'] = str(home)
    desktop = args.desktop or args.show_thread or args.action == 'reopen'
    if desktop and sys.platform != 'darwin' and not sys.platform.startswith('linux'):
        report(args.managed, 'invalid', '桌面交接需要 macOS 或 Linux。')
        raise SystemExit(1)
    try:
        if args.action:
            return recover(project, home, args.action)
        binary = shutil.which('codex')
        if not binary and not args.desktop:
            report(args.managed, 'invalid', '请先安装 Codex CLI 并加入 PATH。')
            raise SystemExit(1)
        watch(project, home, binary, args.managed, args.desktop, args.show_thread)
    except ValueError:
        report(args.managed, 'corrupt', '交接记录损坏或无效，请保留原件并核对。')
        raise SystemExit(1) from None
    except OSError:
        report(args.managed, 'io', '无法读写交接记录、规则或项目，请先核对已有任务。')
        raise SystemExit(1) from None
    except KeyboardInterrupt:
        raise SystemExit(130) from None


if __name__ == '__main__':
    main()
