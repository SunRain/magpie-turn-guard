import { realpathSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, parse } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { publish } from './snapshot.js'

const watchers = new Map()
const restartDelays = [2000, 5000, 15000, 30000, 60000]
let lastResult = 0
let resultTime = 0
let heartbeat
let lastLine = 0

function listenerStatus(result, entry) {
  if (entry) lastLine = entry.index
  if (result) {
    lastResult = result
    resultTime = Date.now()
  }
  const ready = Array.from(watchers.values()).filter(entry => entry.ready).length
  let latest
  for (const watcher of watchers.values()) {
    if (watcher.metrics && (!latest || watcher.metrics.recorded > latest.recorded)) latest = watcher.metrics
  }
  publish('listener', { ...latest, ready, total: watchers.size, result: lastResult, resultTime, lastLine, heartbeat: Date.now() })
}

function watcherMessage(entry, line) {
  if (/^PIRTEN_COUNT \d+ \d+ \d+ \d+$/.test(line)) {
    const [, recorded, counted, inputTokens, outstanding] = line.split(' ').map(Number)
    entry.metrics = { recorded, counted, inputTokens, outstanding, projectLine: entry.index }
    listenerStatus()
    return
  }
  if (/^PIRTEN_RESULT (9|1[0-6])$/.test(line)) {
    const code = Number(line.split(' ')[1])
    const notice = code === 9 ? 'Pirten 已达调用上限，正在应急续接'
      : code === 14 ? 'Pirten 触发 429 限流，正在退避自动重试'
      : code === 15 ? 'Pirten 持续 429 限流未恢复，已停止自动重试'
      : code === 16 ? '上次 Pirten 续接有工具未返回，请核对原会话'
      : 'Pirten 已达调用上限，请在会话健康面板核对原因'
    console.log(entry.label, notice)
    listenerStatus(code, entry)
    return
  }
  console.log(entry.label, line)
  if (line.includes('已开始监听')) {
    entry.ready = true
    entry.since = entry.runSince
    if (lastLine === entry.index && lastResult === 8) {
      lastResult = resultTime = lastLine = 0
    }
  }
  if (line.includes('续跑结束')) listenerStatus(1, entry)
  else if (line.includes('已请求打开 Codex')) listenerStatus(2, entry)
  else if (line.includes('启动失败')) listenerStatus(3, entry)
  else if (line.includes('待核对')) listenerStatus(4, entry)
  else if (line.includes('交接记录损坏')) listenerStatus(5, entry)
  else if (line.includes('正在创建新的') || line.includes('正在重试续接')) listenerStatus(6, entry)
  else if (line.includes('未匹配到有效')) listenerStatus(7, entry)
  else if (line.includes('已开始监听')) listenerStatus()
}

function selectedProjects(options) {
  const selected = new Map()
  if (options?.pirtenAutoEnabled !== true || options.enabled === false || options.mode === 'paused' ||
      options.pirtenGuardEnabled === false || !options.providers?.some(id => ['pirten', '*'].includes(id.trim().toLowerCase()))) return selected
  const paths = typeof options.pirtenAutoProject === 'string' ? options.pirtenAutoProject.split(/\r?\n/) : []
  paths.forEach((line, index) => {
    const path = line.trim()
    if (!path) return
    const label = '[magpie-turn-guard] 项目行 ' + (index + 1)
    try {
      const project = isAbsolute(path) && realpathSync(path)
      if (!project || project === parse(project).root) throw new Error('invalid path')
      if (!selected.has(project)) selected.set(project, label)
    } catch {
      console.error(label, '目录无效，请填写可访问的绝对路径')
    }
  })
  return selected
}

function startWatcher(project, entry) {
  const extra = process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', join(homedir(), '.local/bin'),
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS', '/Applications/Codex.app/Contents/Resources']
  const script = fileURLToPath(new URL('./pirten-auto.py', import.meta.url))
  const args = ['-I', '-u', script, '--managed', '--watch-since-ms', String(entry.since)]
  if (entry.desktop) args.push(entry.desktop)
  // Windows 安装的 Python 通常是 python.exe，而不是 python3。
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const started = Date.now()
  entry.runSince = started
  let child
  try {
    child = spawn(python, [...args, project], {
      cwd: homedir(), env: { ...process.env, PATH: [process.env.PATH, ...extra].filter(Boolean).join(delimiter) },
      stdio: ['pipe', 'pipe', 'ignore'],
    })
  } catch {
    restartWatcher(project, entry)
    return
  }
  entry.child = child
  child.stdout.setEncoding('utf8')
  createInterface({ input: child.stdout }).on('line', line => {
    if (watchers.get(project) === entry) watcherMessage(entry, line)
  })
  child.once('error', () => console.error(entry.label, '启动失败，请检查 Python 3 和 Codex CLI'))
  child.once('close', () => {
    if (watchers.get(project) !== entry) return
    if (entry.ready) {
      // Keep the previous process start so a restart can find handoffs written during its outage.
      if (Date.now() - started >= 60000) entry.failures = 0
    }
    restartWatcher(project, entry)
  })
}

function restartWatcher(project, entry) {
  entry.child = null
  entry.ready = false
  const delay = restartDelays[Math.min(entry.failures++, restartDelays.length - 1)]
  listenerStatus(lastResult === 5 && lastLine === entry.index ? 5 : 8, entry)
  console.error(entry.label, '自动续跑监听退出，' + delay / 1000 + ' 秒后自动重启')
  entry.restart = setTimeout(() => {
    if (watchers.get(project) === entry) startWatcher(project, entry)
  }, delay)
  entry.restart.unref()
}

export default async function turnGuard(input, options = {}) {
  const selected = selectedProjects(options)
  const desktop = options?.pirtenDesktop !== true ? null : options.pirtenDesktopAuto === true ? '--show-thread' : '--desktop'
  for (const [project, entry] of watchers) {
    if (selected.has(project) && entry.desktop === desktop) {
      entry.label = selected.get(project)
      entry.index = Number(entry.label.split(" ").pop())
    } else {
      watchers.delete(project)
      clearTimeout(entry.restart)
      entry.child?.stdin.end()
    }
  }
  for (const [project, label] of selected) {
    if (watchers.has(project)) continue
    const entry = { label, desktop, ready: false, index: Number(label.split(" ").pop()), since: Date.now(), failures: 0 }
    watchers.set(project, entry)
    startWatcher(project, entry)
  }
  clearInterval(heartbeat)
  if (selected.size) {
    heartbeat = setInterval(listenerStatus, 30000)
    heartbeat.unref()
  }
  listenerStatus()
  return {}
}
