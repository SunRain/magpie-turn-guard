import assert from 'node:assert/strict'
import { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

function settings() {
  const fields = {
    'pirten-project': {}, 'pirten-auto': { checked: false }, 'pirten-auto-status': {},
    'providers-input': { value: 'pirten' }, 'enabled-toggle': { checked: true },
    'pirten-guard-toggle': { checked: true },
  }
  const document = { getElementById: id => fields[id] }
  const source = readFileSync(new URL('./page/app.js', import.meta.url), 'utf8')
  const sync = runInNewContext(source.replace(/\ninit\(\)\s*$/, '\nsyncAutoUI'), { document })
  return path => {
    fields['pirten-project'].value = path
    sync()
    return !fields['pirten-auto'].disabled
  }
}

test('settings allow absolute project paths and reject roots and relative entries', () => {
  const enabled = settings()
  for (const path of ['C:\\开发 项目\\demo', 'D:/work/demo', '\\\\server\\share\\demo', '/tmp/demo', 'C:/a\r\nD:/b']) {
    assert.equal(enabled(path), true, path)
  }
  for (const path of ['', '/', 'C:\\', 'D:/', 'C:demo', '\\\\server\\share', 'a/b', '/a\nrelative']) {
    assert.equal(enabled(path), false, path)
  }
})

async function waitUntil(condition, message, logs) {
  for (let i = 0; i < 150; i++) {
    if (condition()) return
    await delay(100)
  }
  assert.fail([message, ...logs].join('\n'))
}

test('plugin starts one managed watcher, resumes once and stops on disable', t => exerciseWatcher(t, false))

test('an unexpected watcher exit recovers the handoff written during the outage once', t => exerciseWatcher(t, true))

async function exerciseWatcher(t, interrupt) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pirten-')))
  mkdirSync(join(root, 'page'))
  for (const file of ['server.js', 'snapshot.js', 'pirten-auto.py', 'ctl.sh', 'package.json']) {
    copyFileSync(new URL(file, import.meta.url), join(root, file))
  }
  const { default: turnGuard } = await import(pathToFileURL(join(root, 'server.js')).href)
  const project = join(root, '项目 demo')
  const sessions = join(root, 'sessions', '2026', '01', '01')
  mkdirSync(join(project, '.git'), { recursive: true })
  mkdirSync(sessions, { recursive: true })
  assert.ok(settings()(project))
  const win = process.platform === 'win32'
  const script = win ? '@echo off\r\necho ran>>"%CODEX_HOME%\\calls"\r\necho {"type":"turn.completed"}\r\n'
    : '#!/bin/sh\necho ran >> "$CODEX_HOME/calls"\necho \'{"type":"turn.completed"}\'\n'
  writeFileSync(join(root, win ? 'codex.cmd' : 'codex'), script, { mode: 0o755 })
  const original = { PATH: process.env.PATH, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CODEX_HOME: process.env.CODEX_HOME }
  Object.assign(process.env, { PATH: root + delimiter + original.PATH, HOME: root, USERPROFILE: root, CODEX_HOME: root })
  const logs = []
  const exits = []
  const children = []
  const spawn = ChildProcess.prototype.spawn
  t.mock.method(ChildProcess.prototype, 'spawn', function (options) {
    const result = spawn.call(this, options)
    children.push(this)
    exits.push(once(this, 'close'))
    return result
  })
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')))
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')))
  const options = { pirtenAutoEnabled: true, providers: ['pirten'], pirtenAutoProject: [project, project].join('\n') }
  try {
    await turnGuard({}, options)
    await turnGuard({}, options)
    await waitUntil(() => logs.join('').includes('已开始监听'), 'watcher failed to start', logs)
    if (!logs.join('').includes('未找到 bash')) {
      assert.match(readFileSync(join(project, 'AGENTS.md'), 'utf8'), /magpie-turn-guard:pirten-handoff:start/)
    }
    if (interrupt) {
      children[0].stdin.end()
      await exits[0]
      const css = readFileSync(join(root, 'page', 'listener.css'), 'utf8')
      assert.match(css, /--guard-ready:0;/)
      assert.match(css, /--guard-total:1;/)
      assert.match(css, /--guard-result:8;/)
    }
    const started = new Date(Date.now() - 1000).toISOString()
    writeFileSync(join(project, 'HANDOFF.md'), '目标 已完成 验证 下一步 约束')
    const records = [
      { type: 'session_meta', payload: { cwd: project, source: 'cli', model_provider: 'pirten' } },
      { type: 'event_msg', timestamp: started, payload: { type: 'task_started', turn_id: 'one' } },
      { type: 'turn_context', payload: { cwd: project, model: 'model', turn_id: 'one' } },
      { type: 'event_msg', timestamp: new Date(Date.now() + 1000).toISOString(), payload: {
        type: 'task_complete', turn_id: 'one', last_agent_message: '交接点 新开 HANDOFF.md 继续执行',
      } },
    ]
    writeFileSync(join(sessions, 'rollout-test.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n')
    const calls = join(root, 'calls')
    await waitUntil(() => existsSync(calls), 'expected mock Codex invocation', logs)
    await delay(2200)
    assert.equal(readFileSync(calls, 'utf8').trim(), 'ran')
    assert.equal(logs.filter(line => line.includes('已开始监听')).length, interrupt ? 2 : 1)
    assert.equal(logs.filter(line => line.includes('监听退出')).length, interrupt ? 1 : 0)
    const css = readFileSync(join(root, 'page', 'listener.css'), 'utf8')
    assert.match(css, /--guard-ready:1;/)
    assert.match(css, /--guard-result:1;/)
    if (interrupt) {
      children[1].stdin.end()
      await exits[1]
    }
  } finally {
    await turnGuard({}, {})
    if (interrupt) await delay(2200)
    const results = await Promise.all(exits)
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
    assert.deepEqual(results, interrupt ? [[0, null], [0, null]] : [[0, null]], logs.join('\n'))
  }
}


test('settings round-trip explicit aliases and group them with Pirten only', () => {
  const html = readFileSync(new URL('./page/index.html', import.meta.url), 'utf8')
  const fields = {}
  for (const [, id] of html.matchAll(/id="([\w-]+)"/g)) {
    fields[id] = { children: [], replaceChildren() { this.children = [] }, appendChild(child) { this.children.push(child) } }
  }
  const document = {
    getElementById: id => fields[id], querySelector: () => null, querySelectorAll: () => [],
    createElement: () => ({ setAttribute() {}, addEventListener() {} }),
  }
  const source = readFileSync(new URL('./page/app.js', import.meta.url), 'utf8')
  const ui = runInNewContext(source.replace(/\ninit\(\)\s*$/, '\n({ fillForm, collectForm })'), { document })
  ui.fillForm({ providers: ['mirror'], pirtenAliases: ['Mirror', 'mirror', '*', 'invalid/id'] })
  assert.deepEqual(Array.from(ui.collectForm().pirtenAliases), ['mirror'])
  assert.equal(fields['pirten-count'].textContent, '已选 1 家')
  assert.equal(fields['pirten-provider-chips'].children.length, 2)
  assert.equal(fields['provider-chips'].children.length, 0)
  ui.fillForm({ providers: ['mirror'] })
  assert.equal(fields['pirten-aliases'].value, '')
  assert.equal(fields['provider-chips'].children.length, 1)
})


test('local hook separates sessions and publishes numeric counters only', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'health-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'page'))
  for (const file of ['health.hooks.js', 'snapshot.js', 'turn-guard.middleware.js', 'package.json']) {
    copyFileSync(new URL(file, import.meta.url), join(dir, file))
  }
  const hook = await import(pathToFileURL(join(dir, 'health.hooks.js')).href)
  const request = { model: 'pirten/demo', input: [{ role: 'user', content: 'private text' }] }
  for (const [session, calls] of [['private-id', 1], ['other', 1], ['private-id', 2], [undefined, -1]]) {
    assert.equal(await hook.onRequest(request, { session, options: { providers: ['pirten'] } }), undefined)
    const result = readFileSync(join(dir, 'page', 'session.css'), 'utf8')
    assert.ok(result.includes('--guard-calls:' + calls + ';'))
    assert.match(result, /^:root\{(?:--guard-[a-z]+:-?\d+;)+\}$/)
    assert.doesNotMatch(result, /private/)
  }
})

test('health thresholds use the most urgent signal', () => {
  const source = readFileSync(new URL('./page/app.js', import.meta.url), 'utf8')
  const level = runInNewContext(source.replace(/\ninit\(\)\s*$/, '\nhealthLevel'))
  assert.equal(level(69, 159999, -1), 0)
  for (const [turns, tokens, expected] of [[70, 160000, 1], [78, 180000, 2], [90, 220000, 3]]) {
    assert.equal(level(turns, 0, 0), expected)
    assert.equal(level(0, tokens, 0), expected)
    assert.equal(level(0, 0, turns), expected)
  }
})

test('health panel reports 429 retries, exhaustion and pending tools independently of listener readiness', () => {
  const fields = {}
  for (const id of ['health-local', 'health-heading', 'health-time', 'health-turns', 'health-tokens',
    'health-calls', 'health-pending', 'health-advice', 'health-listener', 'health-result', 'health-resume',
    'turn-meter', 'token-meter', 'pirten-auto', 'enabled-toggle', 'pirten-guard-toggle']) {
    fields[id] = { dataset: {}, checked: true, closest: () => ({ dataset: {} }) }
  }
  const values = {
    '--guard-heartbeat': String(Date.now()), '--guard-ready': '1', '--guard-total': '1',
    '--guard-lastLine': '1', '--guard-resultTime': String(Date.now()), '--guard-result': '14',
  }
  const document = { documentElement: {}, getElementById: id => fields[id] }
  const getComputedStyle = () => ({ getPropertyValue: key => values[key] || '' })
  const source = readFileSync(new URL('./page/app.js', import.meta.url), 'utf8')
  const render = runInNewContext(source.replace(/\ninit\(\)\s*$/, '\nrenderHealth'), { document, getComputedStyle })
  render()
  assert.match(fields['health-result'].textContent, /429 限流，正在退避自动重试/)
  assert.equal(fields['health-resume'].dataset.review, 'true')
  values['--guard-result'] = '15'
  render()
  assert.match(fields['health-result'].textContent, /持续 429 限流超限/)
  values['--guard-result'] = '16'
  render()
  assert.match(fields['health-result'].textContent, /上次续接有工具未返回/)
  assert.equal(fields['health-listener'].textContent, '监听就绪 1 / 1')
  assert.equal(fields['health-resume'].dataset.review, 'true')
})

test('server publishes 429 retry and retrying-resume states into listener.css', async t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'server-429-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const project = join(dir, 'proj')
  mkdirSync(join(project, '.git'), { recursive: true })
  mkdirSync(join(dir, 'page'))
  copyFileSync(new URL('server.js', import.meta.url), join(dir, 'server.js'))
  copyFileSync(new URL('snapshot.js', import.meta.url), join(dir, 'snapshot.js'))
  copyFileSync(new URL('package.json', import.meta.url), join(dir, 'package.json'))
  writeFileSync(join(dir, 'pirten-auto.py'), [
    'import sys, time',
    'print("已开始监听 Pirten 交接。", flush=True)',
    'print("PIRTEN_RESULT 14", flush=True)',
    'time.sleep(0.15)',
    'print("触发限流后正在重试续接，继续使用原 Codex CLI 会话。", flush=True)',
    'time.sleep(0.15)',
    'print("PIRTEN_RESULT 15", flush=True)',
    'sys.stdin.read()',
  ].join('\n'), 'utf8')
  const logs = []
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')))
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')))
  const { default: isolatedGuard } = await import(pathToFileURL(join(dir, 'server.js')).href)
  try {
    await isolatedGuard({}, { pirtenAutoEnabled: true, providers: ['pirten'], pirtenAutoProject: project })
    await waitUntil(() => logs.some(l => l.includes('持续 429 限流未恢复')), 'expected 429 status logs', logs)
    const css = readFileSync(join(dir, 'page', 'listener.css'), 'utf8')
    assert.match(css, /--guard-result:15;/)
    assert.ok(logs.some(l => l.includes('触发 429 限流，正在退避自动重试')), logs.join('\n'))
    assert.ok(logs.some(l => l.includes('正在重试续接')), logs.join('\n'))
  } finally {
    await isolatedGuard({}, {})
  }
})
