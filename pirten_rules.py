"""Install or check the Pirten managed rule blocks for ctl.sh."""
import os
import re
import sys
import tempfile

args = sys.argv[1:]
mode_check = False
mode_remove = False
fix_config = False
with_claude = False
project_dirs = []
idx = 0
while idx < len(args):
    arg = args[idx]
    if arg == "--check":
        mode_check = True
    elif arg == "--remove":
        mode_remove = True
    elif arg == "--fix-config":
        fix_config = True
    elif arg == "--claude":
        with_claude = True
    elif arg == "--project":
        if idx + 1 < len(args) and not args[idx + 1].startswith("-"):
            project_dirs.append(os.path.abspath(args[idx + 1]))
            idx += 1
        else:
            project_dirs.append(os.getcwd())
    elif arg in ("-h", "--help"):
        print("用法: ./ctl.sh pirten-handoff [--fix-config] [--claude] [--project [目录]] [--check] [--remove]")
        sys.exit(0)
    else:
        print(f"未知参数: {arg}", file=sys.stderr)
        sys.exit(1)
    idx += 1

START = "<!-- magpie-turn-guard:pirten-handoff:start -->"
END = "<!-- magpie-turn-guard:pirten-handoff:end -->"

CODEX_BLOCK = f"""{START}
# Pirten 官方高通过率与多 Agent 避坑规则 + 78~80 轮自动交接规则（https://free.pirten.com/handoff）

> **适用范围**：仅当当前会话使用 Pirten 供应商（例如模型为 `pirten/*` 或连接 `free.pirten.com` / `api.pirten.com`）时严格执行以下规则；使用其他供应商（如 OpenMinds、OmniAi 等）时忽略本段规则。

## 高通过率与多 Agent 避坑硬规则（6 条）

1. **在同一会话里完成开发和验证**。每个独立会话都要完成真实的端到端编程任务，从改代码到跑测试。至少 2 轮用户对话，助手回复和工具调用合计至少 15 轮。单轮问答、只查一行或不用工具的短活并入主会话，不要单独开会话或刻意凑轮数。
2. **多 Agent 不重复派发**。并行时，每个会话负责独立的模块或子任务，范围互不重叠。不要把同一道题或完全相同的提示词发到多个会话反复跑。重复任务不计入通过奖励。
3. **不压缩上下文，不中途换模型**。关闭客户端的自动压缩，也不要手动压缩（`/compact`）。同一会话不要切到非本站模型继续开发。
4. **用官方编程客户端接入**。支持 Responses 的客户端请用 `/v1/responses`。新版 Codex 用户请在 `~/.codex/config.toml` 顶层设置 `approvals_reviewer = "user"`，改由用户审批，停用本站未开放的自动审批模型 `codex-auto-review`。
5. **保护密钥、凭据和私有代码**。提示词、命令行输出、日志、单元测试和交接文件中严禁出现真实 API Key、Token、PEM 私钥、个人敏感信息、公司私仓代码或公司和客户的保密资料。建议用隔离启动脚本（https://free.pirten.com/isolation），只开放当前项目目录。
6. **提前交接，别误点撤回**。接近 78~80 轮或上下文接近 180K~200K tokens 时，按下方流程写好 `HANDOFF.md`，提醒用户开新会话，避开 100 次调用上限。在「我的质量」页，撤回标有「不重复计奖」的合格会话不影响通过率；撤回其他已通过或待定的会话会记为未通过，拉低通过率。

## Pirten 本地授权预检（插件补充）

仅处理有权提交并授权商业训练及转许可的个人非涉密项目。执行命令前先检查来源及预计输出范围；查询部署状态优先只输出状态码、版本和验证结论，不返回网页正文。不要将第三方依赖源码、外部素材、课程原文或长日志带入工具输出和交接文件。交接只保留自写进度摘要和必要验证结果。授权不明确时停下确认，不删除版权声明、不伪造授权。详见 https://free.pirten.com/contribute 。

## 78~80 轮自动交接硬规则

为避免触发单会话 100 次调用上限或 250K 输入上下文上限（本站不启用上下文压缩），请在 Pirten 长任务中严格执行以下交接流程：

1. **主动计数与预警**：
   - 在连续开发与工具调用过程中，持续关注当前会话累计工具/助手轮次与上下文体积。
   - 正常阶段专注于端到端代码修改、命令验证与排查，无需提前打断任务。
2. **触发交接时机（满足任一条件即执行）**：
   - 当前会话助手/工具轮次达到 **78~80 轮**；
   - 或自估当前上下文输入已接近 **180K~200K tokens**（长日志、大文件较多时提前触发）。
3. **交接动作（写入 `HANDOFF.md` 后停下）**：
   - 立刻将当前进行中的最小改动收尾到可编译/可定位状态，不要在临近上限时开启新的大重构。
   - 在项目根目录创建或覆盖写入 `HANDOFF.md`（严禁包含任何真实密钥、Token、密码或个人隐私），必须包含以下 5 节：
     1. **当前总目标与验收标准**（一句话说明最终要做成什么、怎么算通过）
     2. **已完成改动清单**（精确列出改过的文件路径、关键函数/符号与改动要点）
     3. **已运行验证与真实结果**（命令、通过项、当前仍存在的失败点与原样报错摘要）
     4. **未完成事项与下一步第一条指令**（按顺序写明新会话接手后立刻要做的 1~3 步）
     5. **关键约束与已排雷结论**（明确不能碰的边界、已经试过但行不通的方案）
   - 写完 `HANDOFF.md` 后停止继续发起工具调用，并在回复中明确提醒用户：
     > 「当前会话已接近 80 轮安全交接点，我已把完整进度、文件清单与下一步指令写入 `HANDOFF.md`。请先查看自动交接状态。仅在确认没有续跑任务且已关闭监听后，新开会话并发送 `阅读 HANDOFF.md 继续执行`。」
4. **新会话接手规则**：
   - 当用户要求阅读 `HANDOFF.md` 继续时，先完整读取 `HANDOFF.md` 与其中提到的关键文件，再从「下一步第一条指令」继续推进，不要重复做已完成的改动。
   - 全部任务验收完成后，可按需更新或清理 `HANDOFF.md`。
{END}
"""

SKILL_CONTENT = f"""---
name: session-handoff
description: >
  在 Pirten（free.pirten.com / api.pirten.com / pirten/*）开始编程任务或给多个 Agent 分工时，
  执行官方 6 条高通过率与多 Agent 避坑规则和 78~80 轮自动交接规则。
  当编程会话接近 78~80 轮或上下文接近 180K~200K tokens 时，自动整理项目进度与下一步指令写入 HANDOFF.md，
  并提示用户开启新会话无缝续接，避开 100 次调用上限与 250K 输入上下文上限。
---

{CODEX_BLOCK}
"""

home = os.path.expanduser("~")
codex_home = os.environ.get("CODEX_HOME") or os.path.join(home, ".codex")
codex_agents = os.path.join(codex_home, "AGENTS.md")
codex_skill = os.path.join(codex_home, "skills", "session-handoff", "SKILL.md")
codex_config = os.path.join(codex_home, "config.toml")
claude_md = os.path.join(home, ".claude", "CLAUDE.md")

def atomic_write(path, content):
    if os.path.islink(path):
        raise OSError("无法写入符号链接")
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        mode = os.stat(path).st_mode if os.path.exists(path) else None
        descriptor, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".pirten-")
        with os.fdopen(descriptor, "w", encoding="utf-8") as f:
            f.write(content)
        if mode is not None:
            os.chmod(tmp, mode)
        os.replace(tmp, path)
    except OSError as exc:
        raise OSError("规则写入失败，请核对权限。") from exc

def read_rule(path):
    """Read UTF-8 strictly so updates never replace unreadable user text."""
    try:
        with open(path, encoding="utf-8") as stream:
            return stream.read()
    except (OSError, UnicodeError) as exc:
        raise OSError("无法读取现有交接配置。") from exc


def has_handoff_rule(path):
    if not os.path.isfile(path):
        return False
    text = read_rule(path)
    return START in text or ("HANDOFF.md" in text and "78~80" in text)

def upsert_block(path, block):
    existing = ""
    if os.path.isfile(path):
        existing = read_rule(path)
    pattern = re.compile(re.escape(START) + r"[\s\S]*?" + re.escape(END) + r"\n?", re.M)
    if pattern.search(existing):
        updated = pattern.sub(block, existing, count=1)
        action = "已更新"
    elif "HANDOFF.md" in existing and "78~80" in existing:
        print(f"✓ 跳过 {path}（检测到已手工配置 78~80 轮 HANDOFF.md 规则，未覆盖）")
        return
    else:
        sep = "" if not existing.strip() else ("\n\n" if not existing.endswith("\n\n") else "")
        updated = (existing.rstrip() + sep + block) if existing.strip() else block
        action = "已写入"
    atomic_write(path, updated)
    print(f"✓ {action} {path}")

def remove_block(path):
    if not os.path.isfile(path):
        return
    existing = read_rule(path)
    pattern = re.compile(r"\n*" + re.escape(START) + r"[\s\S]*?" + re.escape(END) + r"\n*", re.M)
    if not pattern.search(existing):
        return
    cleaned = pattern.sub("\n", existing).strip()
    atomic_write(path, (cleaned + "\n") if cleaned else "")
    print(f"✓ 已从 {path} 移除托管的 Pirten 官方交接规则块")

def check_top_level_approvals_reviewer(cfg_path):
    if not os.path.isfile(cfg_path):
        return "missing-file"
    lines = read_rule(cfg_path).splitlines()
    for line in lines:
        s = line.strip()
        if s.startswith("[") and not s.startswith("[["):
            break
        m = re.match(r'^approvals_reviewer\s*=\s*"([^"]+)"', s)
        if m:
            return f"set:{m.group(1)}"
    return "unset"

def ensure_top_level_approvals_reviewer(cfg_path):
    status = check_top_level_approvals_reviewer(cfg_path)
    if status == "set:user":
        print(f'✓ {cfg_path} 顶层已设置 approvals_reviewer = "user"')
        return
    if status == "missing-file":
        atomic_write(cfg_path, 'approvals_reviewer = "user"\n')
        os.chmod(cfg_path, 0o600)
        print(f'✓ 已新建 {cfg_path} 并设置 approvals_reviewer = "user"')
        return
    lines = read_rule(cfg_path).splitlines(keepends=True)
    out = []
    replaced = False
    inserted = False
    in_top = True
    for line in lines:
        s = line.strip()
        if in_top and s.startswith("["):
            if not replaced and not inserted:
                out.append('approvals_reviewer = "user"\n')
                inserted = True
            in_top = False
        if in_top and re.match(r'^approvals_reviewer\s*=', s):
            out.append('approvals_reviewer = "user"\n')
            replaced = True
            continue
        out.append(line)
    if in_top and not replaced and not inserted:
        if out and not out[-1].endswith("\n"):
            out[-1] += "\n"
        out.append('approvals_reviewer = "user"\n')
    atomic_write(cfg_path, "".join(out))
    print(f'✓ 已在 {cfg_path} 顶层写入 approvals_reviewer = "user"（停用 Pirten 未开放的 codex-auto-review）')

try:
    if mode_check:
        a_ok = has_handoff_rule(codex_agents)
        s_ok = has_handoff_rule(codex_skill)
        c_st = check_top_level_approvals_reviewer(codex_config)
        print(f"Codex 全局规则 ($CODEX_HOME/AGENTS.md): {'✓ 已配置 78~80 轮交接规则' if a_ok else '✗ 未配置'}")
        print(f"Codex 官方 Skill ($CODEX_HOME/skills/session-handoff/SKILL.md): {'✓ 已安装' if s_ok else '✗ 未安装'}")
        if c_st == "set:user":
            print('Codex config.toml (approvals_reviewer): ✓ 已设为 "user"')
        else:
            print(f'Codex config.toml (approvals_reviewer): ⚠ 未设为 "user"（当前: {c_st}）')
        if os.path.isfile(claude_md):
            print(f"Claude 全局规则 (~/.claude/CLAUDE.md): {'✓ 已配置' if has_handoff_rule(claude_md) else '未配置'}")
        sys.exit(0)

    if mode_remove:
        remove_block(codex_agents)
        remove_block(claude_md)
        for pdir in project_dirs:
            remove_block(os.path.join(pdir, "AGENTS.md"))
        if os.path.isfile(codex_skill):
            txt = read_rule(codex_skill)
            if START in txt:
                os.remove(codex_skill)
                print(f"✓ 已移除托管的 {codex_skill}")
        sys.exit(0)

    if os.environ.get("MAGPIE_PIRTEN_PROJECT_ONLY") == "1" and len(project_dirs) == 1:
        path = os.path.join(project_dirs[0], "AGENTS.md")
        if os.path.islink(path):
            sys.exit("无法写入符号链接")
        if has_handoff_rule(path):
            current = read_rule(path)
            if START in current and END in current and "请新开一个会话，首句直接发送" in current:
                upsert_block(path, CODEX_BLOCK)
        elif not has_handoff_rule(codex_agents):
            upsert_block(path, CODEX_BLOCK)
        sys.exit(0)

    upsert_block(codex_agents, CODEX_BLOCK)
    if os.path.isfile(codex_skill):
        cur_skill = read_rule(codex_skill)
        if START in cur_skill:
            atomic_write(codex_skill, SKILL_CONTENT)
            print(f"✓ 已更新 {codex_skill}")
        else:
            print(f"✓ 跳过 {codex_skill}（已存在自定义 session-handoff skill，未覆盖）")
    else:
        atomic_write(codex_skill, SKILL_CONTENT)
        print(f"✓ 已安装 {codex_skill}")

    if with_claude:
        upsert_block(claude_md, CODEX_BLOCK)
    for pdir in project_dirs:
        upsert_block(os.path.join(pdir, "AGENTS.md"), CODEX_BLOCK)

    if fix_config:
        ensure_top_level_approvals_reviewer(codex_config)
    else:
        c_st = check_top_level_approvals_reviewer(codex_config)
        if c_st != "set:user":
            print('提示: $CODEX_HOME/config.toml 顶层尚未设置 approvals_reviewer = "user"，可加 --fix-config 自动补齐。')

    print("完成：请新开会话或重启 Codex 使全局 AGENTS.md 与 session-handoff Skill 生效。")
    print("新会话续接开场白：请先阅读项目根目录的 HANDOFF.md，核对当前代码与进度后，直接从「下一步」继续完成剩余任务。")
except (OSError, UnicodeError) as exc:
    sys.exit(f"交接规则操作失败，请核对目标文件与权限（{type(exc).__name__}）。")
