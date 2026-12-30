const DEFAULTS = {
  enabled: true,
  turnGuardEnabled: true,
  openMindsEnabled: true,
  pirtenGuardEnabled: true,
  pirtenAliases: [],
  pirtenAutoEnabled: false,
  pirtenDesktop: false,
  pirtenDesktopAuto: false,
  pirtenAutoProject: "",
  pirtenLinuxDesktopConfirmed: "",
  pirtenRevision: 0,
  tokenProviders: ["openminds"],
  mode: "checkpoint",
  maxTurns: 85,
  keepRecentTurns: 30,
  handoffKeepTurns: 12,
  openMindsTokenBudget: 260000,
  openMindsFoldStep: 50000,
  pirtenRedactionEnabled: true,
  pirtenOutputLimitEnabled: true,
  providers: [],
  hostPatterns: [],
  rotateCacheKey: true,
  maxDigestChars: 18000,
  logCompactions: true,
}

const LEGACY_OPTION_KEYS = [
  "callGuardEnabled",
  "callProviders",
  "callPolicyVersion",
  "callRotateMinutes",
  "callRotateTurns",
  "pirtenComplianceMode",
  "pirtenQualityAssistEnabled",
  "callFoldEnabled",
  "callFoldMaxTurns",
  "callFoldKeepTurns",
  "callFoldTokenBudget",
]

let badgeTimer = null
let knownProviders = []
let tokenProviders = new Set()
let currentMaxDigestChars = DEFAULTS.maxDigestChars
function parseList(str, fallback = null) {
  const seen = new Set()
  const arr = []
  String(str || "")
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .forEach((item) => {
      const key = item.toLowerCase()
      if (!seen.has(key)) {
        seen.add(key)
        arr.push(item)
      }
    })
  return arr.length || fallback === null ? arr : fallback
}

function normalizeHostPattern(raw) {
  let s = String(raw || "").trim().toLowerCase()
  if (!s) return ""
  s = s.replace(/^https?:\/\//, "")
  s = s.replace(/[/?#].*$/, "")
  s = s.replace(/^\*\./, "")
  return s.trim()
}

function isDomainLike(str) {
  const s = normalizeHostPattern(str)
  if (!s || /\s/.test(s)) return false
  const host = s.split(":")[0]
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(host)
}

function extractProviderHosts(provider) {
  if (!provider || typeof provider !== "object") return []
  const hosts = []
  const push = (val) => {
    const h = normalizeHostPattern(val)
    if (h && !hosts.includes(h)) hosts.push(h)
  }

  const candidates = [
    provider.origin,
    provider.host,
    provider.hostname,
    provider.url,
    provider.baseUrl,
    provider.baseURL,
    provider.responses,
    provider.chat,
    provider.anthropic,
    provider.gemini,
    provider.website,
  ]
  for (let i = 0; i < candidates.length; i++) {
    if (typeof candidates[i] === "string" && candidates[i].trim()) {
      push(candidates[i])
    }
  }

  if (typeof provider.name === "string" && isDomainLike(provider.name)) {
    push(provider.name)
  }

  const pid = typeof provider.id === "string" ? provider.id.trim().toLowerCase() : ""
  if (pid && isDomainLike(pid)) {
    push(pid)
  }

  return hosts
}

function syncHostsForProviderToggle(provider, selectedNow, activeProviderIds) {
  const hosts = extractProviderHosts(provider)
  if (!hosts.length) return
  const hostsInput = document.getElementById("hosts-input")
  const currentHosts = parseList(hostsInput.value)
  const currentNorm = new Set(currentHosts.map(normalizeHostPattern).filter(Boolean))

  if (selectedNow) {
    hosts.forEach((h) => {
      if (!currentNorm.has(h)) {
        currentHosts.push(h)
        currentNorm.add(h)
      }
    })
    hostsInput.value = currentHosts.join(", ")
    return
  }

  const stillCovered = new Set()
  knownProviders.forEach((item) => {
    if (!item || !item.id) return
    const idLower = item.id.trim().toLowerCase()
    if (!activeProviderIds.has("*") && !activeProviderIds.has(idLower)) return
    extractProviderHosts(item).forEach((h) => stillCovered.add(h))
  })

  const toRemove = new Set(hosts.filter((h) => !stillCovered.has(h)))
  if (!toRemove.size) return
  const nextHosts = currentHosts.filter((item) => !toRemove.has(normalizeHostPattern(item)))
  hostsInput.value = nextHosts.join(", ")
}

function setBadgeState(kind, text, autoResetMs = 0) {
  const badge = document.getElementById("autosave-badge")
  if (!badge) return
  if (badgeTimer) {
    clearTimeout(badgeTimer)
    badgeTimer = null
  }
  badge.textContent = text
  badge.className = kind ? `autosave-badge is-${kind}` : "autosave-badge"
  if (autoResetMs > 0) {
    badgeTimer = setTimeout(() => {
      badge.textContent = "更改自动保存"
      badge.className = "autosave-badge"
      badgeTimer = null
    }, autoResetMs)
  }
}

function syncModeUI() {
  const enabled = document.getElementById("enabled-toggle").checked
  const pill = document.getElementById("status-pill")
  pill.textContent = enabled ? "已启用" : "已暂停"
  pill.className = enabled ? "pill pill-on" : "pill pill-off"

  const selectedRadio = document.querySelector('input[name="mode"]:checked')
  const mode = selectedRadio ? selectedRadio.value : "checkpoint"
  document.querySelectorAll(".mode-card").forEach((card) => {
    card.classList.toggle("active", card.dataset.mode === mode)
  })
  document.getElementById("keep-checkpoint-wrap").hidden = mode !== "checkpoint"
  document.getElementById("keep-handoff-wrap").hidden = mode !== "handoff"

  const maxTurns = Math.max(20, Math.min(98, parseInt(document.getElementById("max-turns").value, 10) || 85))
  const keepTurns = Math.max(4, Math.min(maxTurns - 5, parseInt(document.getElementById("keep-recent").value, 10) || 30))
  const stride = Math.max(5, maxTurns - keepTurns)
  document.getElementById("keep-recent").max = maxTurns - 5
  document.getElementById("handoff-keep").max = maxTurns - 5
  document.getElementById("stride-hint").textContent =
    `每次折叠 ${stride} 轮，保留至少 ${keepTurns} 轮完整上下文。`
  const budget = tokenSetting("token-budget", DEFAULTS.openMindsTokenBudget)
  document.getElementById("token-hint").textContent =
    `以 OpenMinds 的 32 万上限为例，预留 ${(320000 - budget) / 10000} 万 token。`
}

function tokenSetting(id, fallback) {
  const input = document.getElementById(id)
  if (!input.value) return fallback
  return Math.min(Number(input.max), Math.max(Number(input.min), Number(input.value))) * 10000
}

function pirtenAliases() {
  return parseList(document.getElementById("pirten-aliases").value)
    .map(id => id.toLowerCase()).filter(id => id !== "pirten" && /^[a-z0-9_.-]+$/.test(id))
}

function getPolicyForKey(key, aliases) {
  if (key === "pirten" || aliases.includes(key)) return "pirten"
  if (tokenProviders.has(key)) return "token"
  return "turn"
}

function selectProvider(provider, targetPolicy, selected, choices) {
  const field = document.getElementById("providers-input")
  const key = provider.id.toLowerCase()
  let ids = parseList(field.value)
  const active = ids.includes("*") || ids.some(id => id.toLowerCase() === key)
  if (selected) {
    if (ids.includes("*")) ids = choices.map(item => item.id)
    ids = ids.filter(id => id.toLowerCase() !== key)
  } else {
    if (!active) ids.push(provider.id)
    if (key !== "pirten") {
      tokenProviders.delete(key)
      if (targetPolicy === "token") tokenProviders.add(key)
    }
  }
  field.value = ids.join(", ")
  if (selected || !active) {
    syncHostsForProviderToggle(provider, !selected, new Set(ids.map(id => id.toLowerCase())))
  }
  renderProviderChips()
  const policyLabel = {
    token: "按 token 压缩",
    turn: "按轮数压缩",
    pirten: "Pirten 合规保护",
  }[targetPolicy]
  const reason = selected
    ? `已移除 ${provider.id}`
    : targetPolicy === "pirten"
      ? "已启用 Pirten 合规保护"
      : `${provider.id} 已设为${policyLabel}`
  globalThis.scheduleSave({ immediate: true, reason })
}

function renderProviderChips() {
  const ids = parseList(document.getElementById("providers-input").value)
  const active = new Set(ids.map(id => id.toLowerCase()))
  const byId = new Map()
  for (const provider of knownProviders) {
    if (!provider || typeof provider.id !== "string") continue
    const id = provider.id.trim()
    if (id && id !== "*") byId.set(id.toLowerCase(), { ...provider, id })
  }
  const aliases = pirtenAliases()
  for (const id of [...ids, "pirten", ...aliases]) {
    if (id !== "*" && !byId.has(id.toLowerCase())) byId.set(id.toLowerCase(), { id })
  }
  const allChoices = Array.from(byId.values())
  const nonPirtenChoices = allChoices.filter(provider => getPolicyForKey(provider.id.toLowerCase(), aliases) !== "pirten")
  const pirtenChoices = ["pirten", ...aliases].map(id => byId.get(id))
  const groups = [
    { policy: "token", boxId: "token-provider-chips", countId: "token-count", list: nonPirtenChoices },
    { policy: "turn", boxId: "provider-chips", countId: "turn-count", list: nonPirtenChoices },
    { policy: "pirten", boxId: "pirten-provider-chips", countId: "pirten-count", list: pirtenChoices },
  ]
  for (const group of groups) {
    const box = document.getElementById(group.boxId)
    box.replaceChildren()
    let count = 0
    for (const provider of group.list) {
      const key = provider.id.toLowerCase()
      const assigned = active.has("*") || active.has(key)
      const selected = assigned && getPolicyForKey(key, aliases) === group.policy
      if (selected) count++
      const button = document.createElement("button")
      button.type = "button"
      button.className = selected ? "chip selected" : "chip"
      button.setAttribute("aria-pressed", String(selected))
      button.textContent = provider.name && provider.name !== provider.id ? `${provider.name} (${provider.id})` : provider.id
      button.title = selected ? "取消选择" : assigned ? "从其他策略移到这里" : "加入当前策略"
      button.addEventListener("click", () => selectProvider(provider, group.policy, selected, allChoices))
      box.appendChild(button)
    }
    document.getElementById(group.countId).textContent = `已选 ${count} 家`
    if (!group.list.length) box.textContent = "可在通用设置中手动添加供应商 ID。"
  }
}

function fillForm(raw) {
  const src = raw && typeof raw === "object" ? raw : {}
  const hasLegacyKeys = LEGACY_OPTION_KEYS.some(key => Object.prototype.hasOwnProperty.call(src, key))
  const o = { ...DEFAULTS, ...src }
  const mode = o.mode === "handoff" ? "handoff" : "checkpoint"
  document.getElementById("enabled-toggle").checked = o.enabled !== false && o.mode !== "paused"
  document.getElementById("turn-guard-toggle").checked = o.turnGuardEnabled !== false
  const radio = document.querySelector(`input[name="mode"][value="${mode}"]`)
  if (radio) radio.checked = true
  document.getElementById("max-turns").value = o.maxTurns
  document.getElementById("keep-recent").value = o.keepRecentTurns
  document.getElementById("handoff-keep").value = o.handoffKeepTurns
  document.getElementById("token-budget").value = o.openMindsTokenBudget / 10000
  document.getElementById("token-step").value = o.openMindsFoldStep / 10000
  const pirtenGuardEnabled = src.pirtenGuardEnabled !== undefined
    ? src.pirtenGuardEnabled !== false
    : src.callGuardEnabled !== false
  document.getElementById("pirten-guard-toggle").checked = pirtenGuardEnabled
  document.getElementById("pirten-aliases").value = Array.isArray(o.pirtenAliases) ? o.pirtenAliases.join(", ") : ""
  document.getElementById("pirten-project").value = o.pirtenAutoProject || ""
  document.getElementById("pirten-auto").checked = o.pirtenAutoEnabled === true
  document.getElementById("pirten-desktop").checked = o.pirtenDesktop === true
  const desktopAuto = document.getElementById("pirten-desktop-auto")
  desktopAuto.disabled = o.pirtenDesktop !== true
  desktopAuto.checked = !desktopAuto.disabled && o.pirtenDesktopAuto === true
  document.getElementById("pirten-redaction-toggle").checked = o.pirtenRedactionEnabled !== false
  document.getElementById("pirten-output-limit-toggle").checked = o.pirtenOutputLimitEnabled !== false
  document.getElementById("rotate-cache-key").checked = o.rotateCacheKey !== false
  document.getElementById("log-compactions").checked = o.logCompactions !== false
  globalThis.savedRevision = Number.isSafeInteger(o.pirtenRevision) ? o.pirtenRevision : 0
  document.getElementById("pirten-confirm").checked = o.pirtenDesktop && o.pirtenLinuxDesktopConfirmed === globalThis.confirmation()
  const parsedDigest = parseInt(String(o.maxDigestChars ?? ""), 10)
  currentMaxDigestChars = Number.isFinite(parsedDigest)
    ? Math.max(2000, Math.min(60000, parsedDigest))
    : DEFAULTS.maxDigestChars
  const providers = Array.isArray(o.providers) ? o.providers : DEFAULTS.providers
  document.getElementById("providers-input").value = providers.join(", ")
  document.getElementById("token-guard-toggle").checked = o.openMindsEnabled !== false
  const tokenIds = Array.isArray(o.tokenProviders) ? o.tokenProviders : DEFAULTS.tokenProviders
  tokenProviders = new Set(
    tokenIds
      .filter(id => typeof id === "string" && id.trim())
      .map(id => id.trim().toLowerCase())
      .filter(id => id !== "pirten")
  )
  document.getElementById("hosts-input").value = (Array.isArray(o.hostPatterns) ? o.hostPatterns : DEFAULTS.hostPatterns).join(", ")
  syncModeUI()
  renderProviderChips()
  globalThis.syncAutoUI()
  return hasLegacyKeys
}

function collectForm() {
  const enabled = document.getElementById("enabled-toggle").checked
  const selectedRadio = document.querySelector('input[name="mode"]:checked')
  const mode = selectedRadio ? selectedRadio.value : "checkpoint"
  const maxTurns = Math.max(20, Math.min(98, parseInt(document.getElementById("max-turns").value, 10) || 85))
  const keepRecentTurns = Math.max(4, Math.min(maxTurns - 5, parseInt(document.getElementById("keep-recent").value, 10) || 30))
  const handoffKeepTurns = Math.max(4, Math.min(maxTurns - 5, parseInt(document.getElementById("handoff-keep").value, 10) || 12))
  const providers = parseList(document.getElementById("providers-input").value)
  const rawHosts = parseList(document.getElementById("hosts-input").value)
  const hostPatterns = []
  rawHosts.forEach((item) => {
    const normalized = normalizeHostPattern(item)
    if (normalized && !hostPatterns.includes(normalized)) hostPatterns.push(normalized)
  })
  return {
    enabled,
    turnGuardEnabled: document.getElementById("turn-guard-toggle").checked,
    pirtenAliases: pirtenAliases(),
    pirtenGuardEnabled: document.getElementById("pirten-guard-toggle").checked,
    pirtenAutoEnabled: document.getElementById("pirten-auto").checked,
    pirtenLinuxDesktopConfirmed: document.getElementById("pirten-desktop").checked &&
      document.getElementById("pirten-confirm").checked ? globalThis.confirmation() : "",
    pirtenRevision: globalThis.savedRevision,
    pirtenDesktop: document.getElementById("pirten-desktop").checked,
    pirtenDesktopAuto: document.getElementById("pirten-desktop-auto").checked,
    pirtenAutoProject: document.getElementById("pirten-project").value.trim(),
    mode,
    maxTurns,
    keepRecentTurns,
    handoffKeepTurns,
    openMindsEnabled: document.getElementById("token-guard-toggle").checked,
    tokenProviders: Array.from(tokenProviders),
    openMindsTokenBudget: tokenSetting("token-budget", DEFAULTS.openMindsTokenBudget),
    openMindsFoldStep: tokenSetting("token-step", DEFAULTS.openMindsFoldStep),
    pirtenRedactionEnabled: document.getElementById("pirten-redaction-toggle").checked,
    pirtenOutputLimitEnabled: document.getElementById("pirten-output-limit-toggle").checked,
    providers,
    hostPatterns,
    rotateCacheKey: document.getElementById("rotate-cache-key").checked,
    maxDigestChars: currentMaxDigestChars,
    logCompactions: document.getElementById("log-compactions").checked,
  }
}

Object.assign(globalThis, {
  collectForm, fillForm, setBadgeState, syncModeUI, renderProviderChips, parseList, DEFAULTS,
  setProviders(list) { knownProviders = list },
})
