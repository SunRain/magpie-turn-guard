const magpieBridge = globalThis.magpie
const MIN_SAVE_INTERVAL_MS = 1150
const INPUT_DEBOUNCE_MS = 650
const PIRTEN_SETUP_CMD = "./ctl.sh pirten-handoff --fix-config"
const PIRTEN_RESUME_PROMPT = "请先阅读项目根目录的 HANDOFF.md，核对当前代码与进度后，直接从「下一步」继续完成剩余任务。"

let lastSaveAt = 0
let saveTimer = null
let saveInFlight = false
let pendingReason = ""
let pendingNormalize = false
let lastSavedSerialized = ""
let toastTimer = null
let pirtenCopyTimer = null

function showToast(msg, kind = "ok", durationMs = 2600) {
  const el = document.getElementById("save-toast")
  if (toastTimer) {
    clearTimeout(toastTimer)
    toastTimer = null
  }
  el.textContent = msg
  el.className = kind === "error" ? "toast toast-error" : kind === "pending" ? "toast toast-pending" : "toast"
  if (durationMs > 0) {
    toastTimer = setTimeout(() => {
      if (el.textContent === msg) {
        el.textContent = ""
        el.className = "toast"
      }
      toastTimer = null
    }, durationMs)
  }
}

function isRateLimitError(err) {
  const msg = String((err && err.message) || err || "")
  return /429|once a second|too many/i.test(msg)
}

function alreadySaved(serialized, shouldNormalize, reason) {
  if (serialized === lastSavedSerialized) {
    if (shouldNormalize) {
      const msg = reason === "reset" ? "已是默认设置" : "当前配置已生效（无需重复保存）"
      showToast(msg)
      globalThis.setBadgeState("saved", "已自动保存 ✓", 2400)
    }
    return true
  }

  if (typeof magpieBridge === "undefined" || !magpieBridge.options) {
    lastSavedSerialized = serialized
    showToast(reason && reason !== "manual" && reason !== "reset" ? `预览已更新（${reason}）` : "预览已更新")
    globalThis.setBadgeState("saved", "已更新 ✓", 2400)
    return true
  }
  return false
}

function savedNotice(next, reason) {
  const emptyScope = next.providers.length === 0 && next.hostPatterns.length === 0
  let okMsg
  if (emptyScope) {
    okMsg = "已自动保存（当前未配置任何供应商或域名，守护暂不匹配请求）"
  } else if (reason === "manual") {
    okMsg = "已保存，下一个请求起立即生效"
  } else if (reason === "reset") {
    okMsg = "已恢复默认设置，下一个请求起立即生效"
  } else if (reason) {
    okMsg = `已自动保存（${reason}），下一个请求起立即生效`
  } else {
    okMsg = "已自动保存，下一个请求起立即生效"
  }
  showToast(okMsg, "ok", 3000)
  globalThis.setBadgeState("saved", "已自动保存 ✓", 2600)
}

async function flushSave() {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (saveInFlight) return

  const next = globalThis.collectForm()
  let serialized = JSON.stringify(next)
  const reason = pendingReason
  const shouldNormalize = pendingNormalize
  pendingReason = ""
  pendingNormalize = false

  if (shouldNormalize) {
    globalThis.fillForm(next)
  }

  if (alreadySaved(serialized, shouldNormalize, reason)) return

  saveInFlight = true
  let shouldRetryAfter = false
  globalThis.setBadgeState("saving", "正在同步…")
  showToast("正在同步配置…", "pending", 0)
  try {
    const revision = Date.now()
    await magpieBridge.options.set({ ...next, pirtenRevision: revision })
    globalThis.savedRevision = revision
    lastSaveAt = Date.now()
    serialized = JSON.stringify({ ...next, pirtenRevision: revision })
    lastSavedSerialized = serialized
    const dirtyWhileInFlight = JSON.stringify(globalThis.collectForm()) !== lastSavedSerialized
    if (!dirtyWhileInFlight) {
      savedNotice(next, reason)
    }
    shouldRetryAfter = true
  } catch (err) {
    if (isRateLimitError(err)) {
      lastSaveAt = Date.now()
      if (!pendingReason) pendingReason = reason
      pendingNormalize = pendingNormalize || shouldNormalize
      globalThis.setBadgeState("saving", "等待同步…")
      showToast("操作较快，即将自动同步…", "pending", 0)
      saveTimer = setTimeout(flushSave, MIN_SAVE_INTERVAL_MS)
    } else {
      const detail = String((err && err.message) || err || "未知错误")
      globalThis.setBadgeState("error", "保存失败")
      showToast(`保存失败：${detail}（可点击“保存配置”重试）`, "error", 5000)
    }
  } finally {
    saveInFlight = false
    if (!saveTimer && (JSON.stringify(globalThis.collectForm()) !== serialized || (shouldRetryAfter && pendingNormalize))) {
      scheduleSave({ immediate: true })
    }
  }
}

function scheduleSave({ immediate = false, reason = "", normalize = false } = {}) {
  globalThis.syncAutoUI()
  if (reason) pendingReason = reason
  if (normalize) pendingNormalize = true

  const currentSerialized = JSON.stringify(globalThis.collectForm())
  if (currentSerialized === lastSavedSerialized) {
    if (!pendingNormalize) {
      if (saveTimer) {
        clearTimeout(saveTimer)
        saveTimer = null
      }
      globalThis.setBadgeState("", "更改自动保存")
      const toastEl = document.getElementById("save-toast")
      if (toastEl && toastEl.className.indexOf("toast-pending") >= 0) {
        showToast("", "ok", 0)
      }
      return
    }
    if (!saveInFlight) {
      flushSave()
      return
    }
  }

  if (saveInFlight) {
    globalThis.setBadgeState("saving", "等待同步…")
    if (immediate) showToast("操作较快，即将自动同步…", "pending", 0)
    return
  }

  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }

  const elapsed = Date.now() - lastSaveAt
  const cooldown = Math.max(0, MIN_SAVE_INTERVAL_MS - elapsed)
  const delay = immediate ? cooldown : Math.max(cooldown, INPUT_DEBOUNCE_MS)

  if (delay <= 0) {
    flushSave()
  } else {
    globalThis.setBadgeState("saving", "等待同步…")
    if (immediate) showToast("操作较快，即将自动同步…", "pending", 0)
    saveTimer = setTimeout(flushSave, delay)
  }
}

async function copyTextWithFeedback(text, okLabel, statusId = "pirten-copy-status") {
  const statusEl = document.getElementById(statusId)
  let copied = false
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text)
      copied = true
    }
  } catch {}
  if (!copied && typeof document !== "undefined" && typeof document.execCommand === "function") {
    try {
      const ta = document.createElement("textarea")
      ta.value = text
      ta.setAttribute("readonly", "")
      ta.style.position = "fixed"
      ta.style.opacity = "0"
      document.body.appendChild(ta)
      ta.select()
      copied = document.execCommand("copy")
      document.body.removeChild(ta)
    } catch {}
  }
  if (!statusEl) return
  if (pirtenCopyTimer) clearTimeout(pirtenCopyTimer)
  statusEl.textContent = copied ? okLabel : "请手动复制：" + text
  statusEl.className = copied ? "copy-status" : "copy-status is-error"
  pirtenCopyTimer = setTimeout(() => {
    statusEl.textContent = ""
    statusEl.className = "copy-status"
    pirtenCopyTimer = null
  }, 3000)
}

async function init() {
  if (typeof magpieBridge !== "undefined") {
    await magpieBridge.ready
    try {
      const list = await magpieBridge.read("providers:list")
      if (Array.isArray(list)) globalThis.setProviders(list)
    } catch {}
    let migratedLegacy = false
    try {
      const saved = await magpieBridge.options.get()
      migratedLegacy = globalThis.fillForm(saved)
    } catch {
      globalThis.fillForm(globalThis.DEFAULTS)
    }
    lastSavedSerialized = migratedLegacy ? "" : JSON.stringify(globalThis.collectForm())
    if (typeof magpieBridge.onVisibility === "function") {
      magpieBridge.onVisibility((visible) => {
        if (!visible && JSON.stringify(globalThis.collectForm()) !== lastSavedSerialized) {
          scheduleSave({ immediate: true })
        }
      })
    }
  } else {
    globalThis.fillForm(globalThis.DEFAULTS)
    lastSavedSerialized = JSON.stringify(globalThis.collectForm())
  }

  globalThis.refreshHealth()
  setInterval(globalThis.refreshHealth, 5000)
  document.addEventListener("visibilitychange", globalThis.refreshHealth)
  for (const action of ['inspect', 'reopen', 'reconcile']) {
    document.getElementById('handoff-' + action).addEventListener('click', () => {
      copyTextWithFeedback('./ctl.sh pirten-auto --' + action + ' --prompt-project', '请在插件目录运行，按提示选择项目', 'health-copy')
    })
  }
  document.getElementById("health-resume").addEventListener("click", () => {
    copyTextWithFeedback(PIRTEN_RESUME_PROMPT, "已复制，请先确认没有正在续跑的会话", "health-copy")
  })
  bindSwitches()
  bindInputs()
  bindActions()
}

function bindSwitches() {
  document.getElementById("enabled-toggle").addEventListener("change", () => {
    globalThis.syncModeUI()
    scheduleSave({
      immediate: true,
      reason: document.getElementById("enabled-toggle").checked ? "已启用守护" : "已暂停守护",
    })
  })
  document.querySelectorAll('input[name="mode"]').forEach((r) =>
    r.addEventListener("change", () => {
      globalThis.syncModeUI()
      scheduleSave({ immediate: true, reason: "已切换策略" })
    })
  )
  document.getElementById("rotate-cache-key").addEventListener("change", () => {
    scheduleSave({ immediate: true })
  })
  document.getElementById("log-compactions").addEventListener("change", () => {
    scheduleSave({ immediate: true })
  })

  document.getElementById("token-guard-toggle").addEventListener("change", () => {
    scheduleSave({ immediate: true })
  })
  document.getElementById("turn-guard-toggle").addEventListener("change", () => {
    scheduleSave({ immediate: true })
  })
  document.getElementById("pirten-guard-toggle").addEventListener("change", () => {
    scheduleSave({ immediate: true })
  })
  document.getElementById("pirten-redaction-toggle").addEventListener("change", () => {
    scheduleSave({ immediate: true })
  })
  document.getElementById("pirten-output-limit-toggle").addEventListener("change", () => {
    scheduleSave({ immediate: true })
  })
}

function bindInputs() {
  const fields = [
    "token-budget",
    "token-step",
    "max-turns",
    "keep-recent",
    "handoff-keep",
    "providers-input",
    "pirten-project",
    "pirten-aliases",
    "hosts-input",
  ]
  fields.forEach((id) => {
    const field = document.getElementById(id)
    field.addEventListener("input", () => {
      if (id === "pirten-project") document.getElementById("pirten-confirm").checked = false
      if (id === "providers-input" || id === "pirten-aliases") {
        globalThis.renderProviderChips()
      } else if (field.type === "number") {
        globalThis.syncModeUI()
      }
      scheduleSave()
    })
    field.addEventListener("blur", () => {
      if (field.type === "number") {
        const next = globalThis.collectForm()
        field.value = {
          "token-budget": next.openMindsTokenBudget / 10000,
          "token-step": next.openMindsFoldStep / 10000,
          "max-turns": next.maxTurns,
          "keep-recent": next.keepRecentTurns,
          "handoff-keep": next.handoffKeepTurns,
        }[id]
        globalThis.syncModeUI()
      }
      if (JSON.stringify(globalThis.collectForm()) !== lastSavedSerialized) {
        scheduleSave({ immediate: true })
      }
    })
  })

}

function bindActions() {
  document.getElementById("save-btn").addEventListener("click", () => {
    scheduleSave({ immediate: true, reason: "manual", normalize: true })
  })

  document.getElementById("reset-btn").addEventListener("click", () => {
    globalThis.fillForm(globalThis.DEFAULTS)
    scheduleSave({ immediate: true, reason: "reset", normalize: true })
  })

  document.getElementById("pirten-desktop").addEventListener("change", event => {
    const desktopAuto = document.getElementById("pirten-desktop-auto")
    document.getElementById("pirten-confirm").checked = false
    desktopAuto.disabled = !event.target.checked
    if (desktopAuto.disabled) desktopAuto.checked = false
    scheduleSave({ immediate: true })
  })
  document.getElementById("pirten-desktop-auto").addEventListener("change", () => {
    document.getElementById("pirten-confirm").checked = false
    scheduleSave({ immediate: true })
  })
  document.getElementById("pirten-confirm").addEventListener("change", () => scheduleSave({ immediate: true }))
  document.getElementById("pirten-auto").addEventListener("change", () => {
    scheduleSave({ immediate: true })
  })
  document.getElementById("copy-pirten-setup-btn").addEventListener("click", () => {
    copyTextWithFeedback(PIRTEN_SETUP_CMD, "已复制：./ctl.sh pirten-handoff --fix-config ✓")
  })
  document.getElementById("copy-pirten-recover-btn").addEventListener("click", () => {
    copyTextWithFeedback("请在当前项目中恢复任务，不导入旧对话。先询问我本次目标和可授权范围；不读取未经核实的 HANDOFF.md 或第三方文件。确认后只核对获授权的进度摘要、Git 状态和测试结果，不输出源码、网页原文或长日志。授权不明确时暂停，不删除版权声明。", "已复制，请在同一项目的新会话中发送")
  })
  document.getElementById("copy-pirten-resume-btn").addEventListener("click", () => {
    copyTextWithFeedback(PIRTEN_RESUME_PROMPT, "已复制官方新会话续接开场白 ✓")
  })
}

globalThis.scheduleSave = scheduleSave
globalThis.isSaved = () => JSON.stringify(globalThis.collectForm()) === lastSavedSerialized

init()
