globalThis.savedRevision = 0

function confirmation() {
  const mode = document.getElementById('pirten-desktop-auto').checked ? 'auto' : 'draft'
  return JSON.stringify([mode, document.getElementById('pirten-project').value.trim()])
}

function isProjectPath(path) {
  if (path.startsWith("/") && !path.startsWith("//")) return path.length > 1
  const windowsPath = path.replaceAll("\\", "/")
  if (/^[a-z]:\//i.test(windowsPath)) return /[^/]/.test(windowsPath.slice(3))
  return /^\/\/[^/?.][^/]*\/[^/]+\/[^/]/.test(windowsPath)
}

function syncAutoUI() {
  const field = document.getElementById("pirten-project")
  const toggle = document.getElementById("pirten-auto")
  const confirm = document.getElementById("pirten-confirm-row")
  if (confirm) confirm.hidden = !document.getElementById("pirten-desktop").checked
  const selected = globalThis.parseList(document.getElementById("providers-input").value).some(id => ["pirten", "*"].includes(id.toLowerCase()))
  const active = selected && document.getElementById("pirten-guard-toggle").checked && document.getElementById("enabled-toggle").checked
  const paths = new Set(field.value.split(/\r?\n/).map(path => path.trim()).filter(Boolean))
  const valid = paths.size > 0 && Array.from(paths).every(isProjectPath)
  toggle.disabled = !toggle.checked && (!valid || !active)
  field.disabled = toggle.checked
  document.getElementById("pirten-auto-status").textContent = !active ? "请开启总开关和 Pirten 保护并选中 pirten。"
    : !valid ? "请每行填写一个项目绝对路径，支持 Windows 盘符、UNC 路径及 macOS、Linux 路径。"
    : toggle.checked ? `已配置 ${paths.size} 个目录，实际启动结果见 magpie log。` : "需要 Python 3.9+ 和 Codex CLI。"
}

function healthLevel(turns, tokens, calls) {
  const count = Math.max(turns, calls)
  if (count >= 90 || tokens >= 220000) return 3
  if (count >= 78 || tokens >= 180000) return 2
  if (count >= 70 || tokens >= 160000) return 1
  return 0
}

function renderHealth() {
  const styles = getComputedStyle(document.documentElement)
  const read = key => {
    const value = styles.getPropertyValue("--guard-" + key).trim()
    return /^\d+$/.test(value) ? Number(value) : -1
  }
  const field = id => document.getElementById("health-" + id)
  const observed = read("observed")
  const turns = read("turns")
  const tokens = read("tokens")
  const calls = read("calls")
  const level = healthLevel(turns, tokens, calls)
  const available = observed > 0 && turns >= 0 && tokens >= 0
  field("heading").closest("section").dataset.level = available ? level : 0
  field("time").textContent = available ? "最近请求 · " + new Date(observed).toLocaleString() : "等待本机请求"
  field("turns").textContent = available ? turns + " / 100" : "—"
  field("tokens").textContent = available ? (tokens / 1000).toFixed(1) + "K / 250K" : "—"
  field("calls").textContent = available && calls >= 0 ? calls : "—"
  field("pending").textContent = available && read("pending") >= 0 ? read("pending") : "—"
  document.getElementById("turn-meter").value = Math.max(turns, 0)
  document.getElementById("token-meter").value = Math.max(tokens, 0)
  const advice = ["正常 · 本机请求按会话统计，宿主重载后重新计数。", "提前提醒 · 请整理目标、进度和验证结果。",
    "建议交接 · 请写好 HANDOFF.md，核对待返回工具后再续接。", "接近上限 · 请尽快保存进度，核对已有会话后交接。"]
  field("advice").textContent = available ? advice[level] : "显示最近一次显式 Pirten Responses 请求。暂无数据时可查看 Magpie 日志。"
  renderHandoff(read, field)
}

function renderHandoff(read, field) {
  const fresh = read('heartbeat') > 0 && Math.abs(Date.now() - read('heartbeat')) < 75000 &&
    read('revision') === globalThis.savedRevision && globalThis.isSaved()
  const draining = read('draining') > 0 ? ' · 正等待已接任务结束' : ''
  field('listener').textContent = !listenerEnabled() ? '监听未启用' + (fresh ? draining : '') : !fresh ? '等待当前配置的监听心跳' :
    '监听就绪 ' + read('ready') + ' / ' + read('total') + draining
  const result = field('result')
  result.replaceChildren()
  if (!fresh) {
    if (listenerEnabled()) result.textContent = '状态未知，请检查 magpie log 或本地交接记录。'
    return
  }
  const states = ['正在启动', '监听中', '请核对已有任务', '记录损坏', '检查运行环境', '多个会话交接', '监听退出',
    '交接已跳过', '无法继承原权限', '读写失败', '请确认 Linux 桌面模式']
  const execution = ['', '准备交接', 'CLI 执行中，请勿重复发送', 'CLI 已结束', '草稿需手动发送', '启动失败', '结果待核对']
  const desktop = ['', '等待打开', '已请求打开，请核对', '桌面打开失败', '桌面不可用', '打开结果待核对', '未核实线程']
  const paths = document.getElementById('pirten-project').value.trim().split(/\r?\n/)
  paths.forEach((path, index) => {
    const n = index + 1
    const state = read('state' + n)
    if (state < 0 || !path.trim() || (!listenerEnabled() && read('exec' + n) <= 0)) return
    const at = read('time' + n)
    const line = document.createElement('div')
    line.textContent = ['项目行 ' + n, states[state], read('available' + n) === 0 && '桌面预检未通过',
      execution[read('exec' + n)], desktop[read('desk' + n)], at > 0 && new Date(at).toLocaleTimeString()]
      .filter(Boolean).join(' · ')
    result.appendChild(line)
  })
}

function listenerEnabled() {
  return globalThis.parseList(document.getElementById("providers-input").value).some(id => ["pirten", "*"].includes(id.toLowerCase())) &&
    document.getElementById("pirten-auto").checked && document.getElementById("enabled-toggle").checked &&
    document.getElementById("pirten-guard-toggle").checked
}

function refreshHealth() {
  if (document.hidden) return
  for (const name of ["session", "listener"]) {
    const link = document.createElement("link")
    link.rel = "stylesheet"
    link.href = name + ".css?t=" + Date.now()
    link.onload = () => {
      document.getElementById("snapshot-" + name)?.remove()
      link.id = "snapshot-" + name
      renderHealth()
    }
    link.onerror = () => {
      link.remove()
      document.getElementById("snapshot-" + name)?.remove()
      renderHealth()
    }
    document.head.appendChild(link)
  }
  renderHealth()
}

Object.assign(globalThis, { confirmation, syncAutoUI, refreshHealth, healthLevel })
