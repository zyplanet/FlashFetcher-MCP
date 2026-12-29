// popup.js — 360x480: submit + active tasks + recent 5 finished.
// Renders from the TaskStore; no chrome.* API is required to paint (missing
// chrome.storage falls back to localStorage / memory inside lib/store.js).

import {
  filterStatuses,
  formatErrorBrief,
  formatServerErrorForm,
} from './lib/api.js'
import { CONN, TaskStore } from './lib/store.js'
import {
  badge,
  clear,
  connectionView,
  doneBadges,
  failedText,
  formatBytesPair,
  h,
  progressBar,
  progressOf,
  retainedNote,
  stateMeta,
  taskTitle,
} from './lib/ui.js'

const store = new TaskStore({ view: 'popup' })

const dom = {}
let toastTimer = null
let lastToastKey = 0
let onboardingBuilt = false
// 最近一次成功受理（202）的提交：等它落到终态，失败时在 popup 内联给出原因，不静默消失。
let lastSubmit = null // { taskId, url }

function $(id) {
  return document.getElementById(id)
}

function collectDom() {
  const ids = [
    'topbar',
    'conn-dot',
    'conn-text',
    'epoch-text',
    'banner',
    'content',
    'onboarding',
    'submit-area',
    'submit-form',
    'url-input',
    'submit-btn',
    'adv-toggle',
    'adv-panel',
    'dest-input',
    'form-msg',
    'active-section',
    'active-title',
    'active-list',
    'done-section',
    'done-list',
    'footer-hint',
    'open-sidepanel',
    'toast',
  ]
  for (const id of ids) {
    const key = id.replace(/-([a-z])/g, (_, c) => c.toUpperCase())
    dom[key] = $(id)
  }
}

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------
function render(s) {
  if (!dom.connDot) return

  const conn = connectionView({
    conn: s.conn,
    stream: s.stream,
    settings: s.settings,
    health: s.health,
    epoch: s.epoch,
  })
  dom.connDot.className = 'dot tone-' + conn.tone
  dom.connText.textContent = conn.text
  dom.epochText.textContent = s.epoch ? 'epoch ' + s.epoch : ''
  dom.footerHint.textContent = conn.hint || ''
  renderBanner(s)

  const unconfigured = s.conn === CONN.UNCONFIGURED
  dom.onboarding.classList.toggle('hidden', !unconfigured)
  dom.submitArea.classList.toggle('hidden', unconfigured)
  if (unconfigured && !onboardingBuilt) {
    buildOnboarding()
    onboardingBuilt = true
  }

  const all = s.allTasks()
  noticeSubmitOutcome(all)
  const activeSet = new Set(filterStatuses('active') || [])
  // popup 的「最近结束」= done/canceled/failed；sidepanel 的四档 FILTER_CSV 不变（failed 单独一档）。
  const finishedSet = new Set([...(filterStatuses('done') || []), 'failed'])
  const active = all.filter((t) => activeSet.has(t.status))
  const finished = all.filter((t) => finishedSet.has(t.status)).slice(0, 5)

  dom.activeSection.classList.toggle(
    'hidden',
    unconfigured || active.length === 0
  )
  dom.doneSection.classList.toggle(
    'hidden',
    unconfigured || finished.length === 0
  )
  dom.activeTitle.textContent = '进行中 ' + active.length

  clear(dom.activeList)
  for (const t of active) dom.activeList.appendChild(renderActiveRow(t))

  clear(dom.doneList)
  for (const t of finished) dom.doneList.appendChild(renderFinishedRow(t))

  if (s.conn === CONN.SYNCING || s.conn === CONN.LIVE) {
    if (active.length === 0 && finished.length === 0) {
      dom.activeSection.classList.remove('hidden')
      dom.activeTitle.textContent = '进行中 0'
      clear(dom.activeList)
      dom.activeList.appendChild(
        h('div', { class: 'empty', text: '暂无任务：粘贴链接后点「下载」' })
      )
    }
  }

  if (s.toast && s.toast.key !== lastToastKey) {
    lastToastKey = s.toast.key
    showToast(s.toast.text, s.toast.tone, s.toast.title)
  }
}

function renderBanner(s) {
  let tone = ''
  let text = ''
  let link = null
  let linkText = ''
  if (s.conn === CONN.UNAUTHORIZED) {
    tone = 'error'
    text = 'token 失效，去设置'
    link = 'options.html'
    linkText = '打开设置'
  } else if (s.conn === CONN.OFFLINE) {
    tone = 'muted'
    text = 'server 未运行 · 启动 FlashFetcher server（5s 后自动重试）'
  } else if (s.conn === CONN.UNCONFIGURED) {
    tone = 'muted'
    text = '未配置 token'
    link = 'options.html'
    linkText = '去设置'
  }
  clear(dom.banner)
  dom.banner.className =
    'banner' + (tone ? ' tone-' + tone : '') + (text ? '' : ' hidden')
  if (!text) return
  dom.banner.appendChild(h('span', { class: 'banner-text', text }))
  if (link)
    dom.banner.appendChild(
      h(
        'a',
        { class: 'link-btn', href: link, target: '_blank', rel: 'noreferrer' },
        linkText
      )
    )
}

function buildOnboarding() {
  clear(dom.onboarding)
  dom.onboarding.appendChild(
    h('div', { class: 'onboarding' }, [
      h('h2', { text: '还差一步：配置 token' }),
      h('ol', null, [
        h('li', { text: '启动 FlashFetcher server（插件不会替你拉起）' }),
        h('li', {
          text: '复制 operator token 内容：<dataDir>/operator-token',
        }),
        h('li', {
          text: '打开设置页粘贴 token 与保存目录（saveDir），并点「测试连接」',
        }),
      ]),
      h(
        'a',
        {
          class: 'btn primary',
          href: 'options.html',
          target: '_blank',
          rel: 'noreferrer',
        },
        '打开设置'
      ),
    ])
  )
}

function renderActiveRow(task) {
  const meta = stateMeta(task.status)
  const prog = progressOf(task)
  const head = h('div', { class: 'row-head' }, [
    h('span', {
      class: 'row-title',
      title: task.url || taskTitle(task),
      text: taskTitle(task),
    }),
    badge(meta.label, meta.token, { spinner: meta.spinner, kind: 'state' }),
  ])
  const metaRow = h('div', { class: 'row-meta' })
  if (meta.bar === 'running' || meta.bar === 'paused') {
    metaRow.appendChild(progressBar(prog, meta.token))
    if (prog.text)
      metaRow.appendChild(h('span', { class: 'mono', text: prog.text }))
  }
  if (task.status === 'paused' && task.error_message) {
    metaRow.appendChild(h('span', { class: 'mono', text: task.error_message }))
  }
  if (task.route)
    metaRow.appendChild(h('span', { class: 'mono', text: task.route }))
  if (typeof task.bytes_payload === 'number' && task.bytes_payload > 0) {
    metaRow.appendChild(
      h('span', { class: 'mono', text: formatBytesPair(task) })
    )
  }
  return h(
    'div',
    {
      class: 'task-row static',
      dataset: { id: task.task_id, status: task.status },
    },
    [head, metaRow]
  )
}

function renderFinishedRow(task) {
  const meta = stateMeta(task.status)
  const mark =
    task.status === 'done' ? '✓' : task.status === 'failed' ? '✕' : '·'
  const markTone =
    meta.token === 'success'
      ? 'success'
      : meta.token === 'error'
        ? 'error'
        : 'muted'
  const row = h(
    'div',
    {
      class: 'task-row static',
      dataset: { id: task.task_id, status: task.status },
    },
    [
      h('div', { class: 'row-head' }, [
        h('span', { class: 'done-mark tone-' + markTone, text: mark }),
        h('span', {
          class: 'row-title',
          title: task.dest || task.url || taskTitle(task),
          text: taskTitle(task),
        }),
        badge(meta.label, meta.token, { kind: 'state' }),
      ]),
    ]
  )
  const extra = []
  if (task.status === 'failed') {
    const info = failedText(task.error_code)
    extra.push(badge(info.title, 'error', { kind: 'error' }))
    const note = retainedNote(task)
    if (note) extra.push(h('span', { class: 'muted', text: note }))
  } else {
    for (const b of doneBadges(task))
      extra.push(
        badge(b.label, b.token, { kind: 'kind-' + b.kind, title: b.title })
      )
  }
  if (extra.length) row.appendChild(h('div', { class: 'row-meta' }, extra))
  return row
}

// 提交被受理（202）后如果任务落到 failed，popup 内联给出枚举文案，并把链接放回输入框，
// 避免「提交后任务失败在 popup 里静默消失」。done/canceled 只清掉跟踪（行内已有可见状态）。
function noticeSubmitOutcome(all) {
  if (!lastSubmit) return
  const t = all.find((x) => x.task_id === lastSubmit.taskId)
  if (!t) return // 还没回到列表，等下一帧
  if (t.status === 'failed') {
    const info = failedText(t.error_code)
    const code = t.error_code ? '（' + t.error_code + '）' : ''
    const hint = info && info.hint ? ' · ' + info.hint : ''
    setFormMsg(
      '提交失败：' +
        (info && info.title ? info.title : '下载失败') +
        code +
        hint
    )
    if (!dom.urlInput.value.trim()) dom.urlInput.value = lastSubmit.url
    lastSubmit = null
  } else if (t.status === 'done' || t.status === 'canceled') {
    lastSubmit = null
  }
}

function showToast(text, tone, title) {
  if (!text || !dom.toast) return
  dom.toast.textContent = text
  if (title) dom.toast.title = String(title)
  else dom.toast.removeAttribute('title')
  dom.toast.className = 'toast' + (tone === 'error' ? ' tone-error' : '')
  dom.toast.classList.remove('hidden')
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    if (dom.toast) dom.toast.classList.add('hidden')
  }, 3200)
}

// ---------------------------------------------------------------------------
// submit flow
// ---------------------------------------------------------------------------
function setFormMsg(text, tone) {
  if (!text) {
    dom.formMsg.textContent = ''
    dom.formMsg.className = 'inline-msg hidden'
    return
  }
  dom.formMsg.textContent = text
  dom.formMsg.className =
    'inline-msg' + (tone && tone !== 'error' ? ' tone-' + tone : '')
}

async function onSubmit(ev) {
  ev.preventDefault()
  const url = dom.urlInput.value.trim()
  setFormMsg('')
  if (!url) {
    setFormMsg('请输入下载链接（url 必填）')
    dom.urlInput.focus()
    return
  }
  await doSubmit({
    url,
    dest: dom.destInput.value.trim(),
  })
}

async function doSubmit(payload) {
  dom.submitBtn.disabled = true
  dom.submitBtn.textContent = '提交中…'
  try {
    const res = await store.submit(payload)
    if (res.ok) {
      setFormMsg('')
      lastSubmit = res.task
        ? { taskId: res.task.task_id, url: payload.url }
        : res.taskId
          ? { taskId: res.taskId, url: payload.url }
          : null
      dom.urlInput.value = ''
      dom.destInput.value = ''
    } else {
      handleSubmitError(res.error, payload)
    }
  } finally {
    dom.submitBtn.disabled = false
    dom.submitBtn.textContent = '下载'
  }
}

function handleSubmitError(error, payload) {
  const err = error || {}
  if (err.kind === 'unauthorized') {
    setFormMsg('token 失效，去设置')
    return
  }
  if (err.kind === 'bad_request') {
    setFormMsg('参数错误：' + formatErrorBrief(err, 'bad_request'))
    return
  }
  if (err.kind === 'server') {
    // 5xx: the store emits the bounded toast; keep the full failure text in
    // the persistent inline message (empty result clears any stale text).
    setFormMsg(formatServerErrorForm(err))
    return
  }
  if (err.kind === 'timeout') {
    // The createTask call timed out client-side; the engine may still create
    // it, so keep inputs untouched and tell the user to check the list first.
    setFormMsg('请求超时：任务可能已创建，请先查看任务列表。', 'error')
    return
  }
  if (err.kind === 'offline') {
    setFormMsg('server 未运行，请先启动 FlashFetcher server')
    return
  }
  setFormMsg(err.message ? String(err.message) : '提交失败')
}

// ---------------------------------------------------------------------------
// side panel opener (background opens the panel; direct call as fallback)
// ---------------------------------------------------------------------------
async function openSidePanel() {
  try {
    if (
      typeof chrome !== 'undefined' &&
      chrome.runtime &&
      typeof chrome.runtime.sendMessage === 'function'
    ) {
      const res = await chrome.runtime.sendMessage({ type: 'open-side-panel' })
      if (res && res.ok) return
    }
  } catch (_) {
    /* fall through */
  }
  try {
    if (
      typeof chrome !== 'undefined' &&
      chrome.sidePanel &&
      typeof chrome.sidePanel.open === 'function' &&
      chrome.windows
    ) {
      const win = await chrome.windows.getCurrent()
      if (win && typeof win.id === 'number') {
        await chrome.sidePanel.open({ windowId: win.id })
        return
      }
    }
  } catch (_) {
    /* fall through */
  }
  try {
    if (
      typeof chrome !== 'undefined' &&
      chrome.runtime &&
      typeof chrome.runtime.getURL === 'function'
    ) {
      window.open(chrome.runtime.getURL('sidepanel.html'), '_blank')
      return
    }
  } catch (_) {
    /* nothing else to try */
  }
  showToast('无法打开侧边栏，请从工具栏打开', 'error')
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------
function boot() {
  collectDom()
  if (dom.submitForm) dom.submitForm.addEventListener('submit', onSubmit)
  for (const input of [dom.urlInput, dom.destInput]) {
    if (input) input.addEventListener('input', () => setFormMsg(''))
  }
  if (dom.advToggle) {
    dom.advToggle.addEventListener('click', () => {
      const hidden = dom.advPanel.classList.toggle('hidden')
      dom.advToggle.textContent = hidden ? '高级 ▾' : '高级 ▴'
      dom.advToggle.setAttribute('aria-expanded', hidden ? 'false' : 'true')
    })
  }
  if (dom.openSidepanel)
    dom.openSidepanel.addEventListener('click', openSidePanel)

  try {
    if (
      typeof chrome !== 'undefined' &&
      chrome.storage &&
      chrome.storage.onChanged
    ) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (
          area === 'local' &&
          changes &&
          (changes.port || changes.token || changes.saveDir)
        )
          store.refresh()
      })
    }
  } catch (_) {}

  window.addEventListener('pagehide', () => store.stop())

  store.subscribe(render)
  render(store) // paint the initial frame immediately (no chrome.* needed)
  store.init()
}

boot()
