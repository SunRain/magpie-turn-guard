import { realpathSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, parse } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { publish } from './snapshot.js'

const watchers = new Map()
const draining = new Set()
const results = new Map()
const execution = ['none', 'starting', 'running', 'completed', 'draft', 'failed', 'uncertain']
const desktopStates = ['notRequested', 'pending', 'requested', 'failed', 'unavailable', 'unknown', 'unverified']
const listenerStates = ['waiting', 'ready', 'blocked', 'corrupt', 'invalid', 'ambiguous', 'stopped', 'skipped', 'policy', 'io', 'confirm']
let revision = 0
let heartbeat
let rows = new Map()
let monitoring = false

function listenerStatus() {
  const counters = { heartbeat: Date.now(), revision, ready: 0, total: rows.size, draining: draining.size }
  for (const [project, line] of rows) {
    const entry = watchers.get(project)
    const last = results.get(project)
    const state = entry?.state || last?.state || 'stopped'
    if (entry?.ready) counters.ready++
    counters['state' + line] = listenerStates.indexOf(state)
    counters['exec' + line] = execution.indexOf(last?.execution || 'none')
    counters['desk' + line] = desktopStates.indexOf(last?.desktop || 'notRequested')
    counters['time' + line] = last?.time || 0
    counters['available' + line] = entry?.available === false ? 0 : 1
  }
  publish('listener', counters)
  if (!monitoring && !draining.size) clearInterval(heartbeat)
}

function watcherMessage(project, entry, line) {
  let data
  try { data = JSON.parse(line) } catch { return }
  if (!data || typeof data !== 'object') return
  const current = watchers.get(project) === entry
  if (!current && (!draining.has(entry) || data.event !== 'progress')) return
  const last = results.get(project) || {}
  if (data.event === 'progress') {
    if (!execution.includes(data.execution) || !desktopStates.includes(data.desktop)) return
    if (!current && (watchers.get(project)?.ready || !rows.has(project))) return
    if (current) entry.state = 'ready'
    last.execution = data.execution
    last.desktop = data.desktop
    last.time = Date.now()
  } else if (listenerStates.includes(data.event)) {
    entry.state = data.event
    if (data.event === 'ready') {
      entry.ready = true
      entry.available = data.available
    }
  } else if (data.event !== 'notice') return
  if (current) last.state = entry.state
  results.set(project, last)
  console.log(entry.label, data.message)
  listenerStatus()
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
      if (!selected.has(project)) selected.set(project, index + 1)
    } catch {
      console.error(label, '目录无效，请填写可访问的绝对路径')
    }
  })
  return selected
}

function startWatcher(project, label, desktop) {
  const extra = process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', join(homedir(), '.local/bin'),
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS', '/Applications/Codex.app/Contents/Resources']
  const script = fileURLToPath(new URL('./pirten-auto.py', import.meta.url))
  const args = ['-I', '-u', script, '--managed']
  if (desktop) args.push(desktop)
  // Windows 安装的 Python 通常是 python.exe，而不是 python3。
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const child = spawn(python, [...args, project], {
    cwd: homedir(), env: { ...process.env, PATH: [process.env.PATH, ...extra].filter(Boolean).join(delimiter) },
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const entry = { child, label, desktop, ready: false, state: 'waiting' }
  watchers.set(project, entry)
  child.stdout.setEncoding('utf8')
  createInterface({ input: child.stdout }).on('line', line => {
    watcherMessage(project, entry, line)
  })
  child.once('error', () => console.error(entry.label, '启动失败，请检查 Python 3 和 Codex CLI'))
  child.once('close', code => {
    if (watchers.get(project) === entry) {
      watchers.delete(project)
      const last = results.get(project) || {}
      last.state = ['waiting', 'ready'].includes(entry.state) ? 'stopped' : entry.state
      results.set(project, last)
    }
    draining.delete(entry)
    listenerStatus()
    if (code) console.error(entry.label, '自动续跑监听退出，请检查项目、交接规则和本机环境')
  })
}

/** Start only confirmed Linux desktop configurations and drain accepted tasks on shutdown. */
export default async function turnGuard(input, options = {}) {
  const selected = selectedProjects(options)
  const desktop = options.pirtenDesktop !== true ? null : options.pirtenDesktopAuto === true ? '--show-thread' : '--desktop'
  const mode = options.pirtenDesktopAuto === true ? 'auto' : 'draft'
  const expected = JSON.stringify([mode, options.pirtenAutoProject?.trim?.()])
  const blocked = process.platform === 'linux' && desktop && options.pirtenLinuxDesktopConfirmed !== expected
  revision = options.pirtenRevision || 0
  monitoring = selected.size > 0
  rows = selected
  if (!monitoring && options.pirtenAutoProject) {
    rows = selectedProjects({ pirtenAutoEnabled: true, providers: ['pirten'], pirtenAutoProject: options.pirtenAutoProject })
  }
  for (const [project, entry] of watchers) {
    if (!blocked && selected.has(project) && entry.desktop === desktop) {
      entry.label = '[magpie-turn-guard] 项目行 ' + selected.get(project)
    } else {
      watchers.delete(project)
      draining.add(entry)
      entry.child.stdin.end()
    }
  }
  for (const [project, line] of selected) {
    if (blocked) {
      results.set(project, { ...results.get(project), state: 'confirm' })
    } else if (!watchers.has(project)) {
      startWatcher(project, '[magpie-turn-guard] 项目行 ' + line, desktop)
    }
  }
  for (const key of results.keys()) {
    if (!rows.has(key)) results.delete(key)
    else if (!monitoring) results.get(key).state = 'stopped'
  }
  clearInterval(heartbeat)
  if (selected.size || draining.size) {
    heartbeat = setInterval(listenerStatus, 30000)
    heartbeat.unref()
  }
  listenerStatus()
  return {}
}
