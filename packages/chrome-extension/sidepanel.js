// sidepanel.js — 400 x full height: filter tabs, task list with inline actions,
// detail drawer (18-key TaskView fields only) and the live probe/route event log.
// The side panel is the preferred SSE owner; closing the view closes the stream.

import { FILTER_KEYS, FILTER_LABELS, formatErrorBrief } from './lib/api.js'
import { CONN, TaskStore } from './lib/store.js'
import {
  badge,
  clear,
  connectionView,
  copyText,
  doneBadges,
  eventText,
  failedText,
  formatBytes,
  formatBytesPair,
  formatTime,
  h,
  hasRetainedPartial,
  progressBar,
  progressOf,
  stateMeta,
  taskTitle,
  verifiedLabel,
} from './lib/ui.js'

const store = new TaskStore({ view: 'sidepanel' })

const dom = {}
let toastTimer = null
let lastToastKey = 0
let onboardingBuilt = false
let detailScrollTop = 0

function $(id) {
  return document.getElementById(id)
}

function collectDom() {
  const ids = [
    'conn-dot',
    'conn-text',
    'epoch-text',
    'filter-tabs',
    'banner',
    'content',
    'onboarding',
    'task-list',
    'list-empty',
    'detail',
    'toast',
  ]
  for (const id of ids) {
    const key = id.replace(/-([a-z])/g, (_, c) => c.toUpperCase())
    dom[key] = $(id)
  }
}

// ---------------------------------------------------------------------------
// tabs
// ---------------------------------------------------------------------------
function buildTabs() {
  clear(dom.filterTabs)
  for (const key of FILTER_KEYS) {
    const btn = h(
      'button',
      {
        type: 'button',
        class: 'tab',
        role: 'tab',
        'aria-selected': 'false',
        dataset: { filter: key },
        onClick: () => {
          store.setFilter(key)
        },
      },
      [
        h('span', { class: 'tab-label', text: FILTER_LABELS[key] || key }),
        h('span', { class: 'tab-count', text: '0' }),
      ]
    )
    dom.filterTabs.appendChild(btn)
  }
}

function renderTabs(s) {
  const counts = s.counts()
  const tabs = dom.filterTabs.querySelectorAll('.tab')
  for (const tab of tabs) {
    const key = tab.dataset.filter
    const active = key === s.filter
    tab.classList.toggle('active', active)
    tab.setAttribute('aria-selected', active ? 'true' : 'false')
    const countEl = tab.querySelector('.tab-count')
    if (countEl) countEl.textContent = String(counts[key] || 0)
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
  renderBanner(s)

  const unconfigured = s.conn === CONN.UNCONFIGURED
  dom.onboarding.classList.toggle('hidden', !unconfigured)
  if (unconfigured && !onboardingBuilt) {
    buildOnboarding()
    onboardingBuilt = true
  }

  renderTabs(s)

  const tasks = s.visibleTasks()
  clear(dom.taskList)
  for (const t of tasks)
    dom.taskList.appendChild(renderRow(t, s.detailId === t.task_id))

  const empty =
    !unconfigured &&
    tasks.length === 0 &&
    (s.conn === CONN.LIVE || s.conn === CONN.SYNCING)
  dom.listEmpty.classList.toggle('hidden', !empty)
  if (empty)
    dom.listEmpty.textContent =
      s.filter === 'all' ? '暂无任务：在弹窗粘贴链接提交' : '该过滤器下暂无任务'

  renderDetail(s)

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

function iconBtn(glyph, title, onClick) {
  return h(
    'button',
    {
      type: 'button',
      class: 'icon-btn',
      title,
      'aria-label': title,
      onClick: (ev) => {
        ev.stopPropagation()
        onClick()
      },
    },
    glyph
  )
}

function renderRow(task, selected) {
  const meta = stateMeta(task.status)
  const prog = progressOf(task)
  const actions = h('div', { class: 'row-actions' })
  if (meta.actions.indexOf('pause') !== -1) {
    actions.appendChild(
      iconBtn('⏸', '暂停', () => act(store.pauseTask(task.task_id)))
    )
  }
  if (meta.actions.indexOf('resume') !== -1) {
    actions.appendChild(
      iconBtn('▶', '继续', () => act(store.resumeTask(task.task_id)))
    )
  }
  // failed rows allow retry only while a resumable partial is on disk
  // (bytes_payload > 0); otherwise the button is not rendered at all.
  if (meta.actions.indexOf('retry') !== -1 && hasRetainedPartial(task)) {
    actions.appendChild(
      iconBtn(
        '▶',
        '从已下载的 ' + formatBytes(task.bytes_payload) + ' 继续',
        () => act(store.resumeTask(task.task_id))
      )
    )
  }
  if (meta.actions.indexOf('cancel') !== -1) {
    actions.appendChild(
      iconBtn('✕', '取消任务', () => act(store.cancelTask(task.task_id)))
    )
  }
  if (meta.actions.indexOf('copy_path') !== -1 && task.dest) {
    actions.appendChild(
      iconBtn('⧉', '复制路径', () => copyWithToast(task.dest))
    )
  }
  if (meta.actions.indexOf('copy_error') !== -1) {
    actions.appendChild(
      iconBtn('⧉', '复制错误', () => copyWithToast(errorCopyText(task)))
    )
  }

  const head = h('div', { class: 'row-head' }, [
    h('span', {
      class: 'row-title',
      title: task.dest || task.url || taskTitle(task),
      text: taskTitle(task),
    }),
    badge(meta.label, meta.token, { spinner: meta.spinner, kind: 'state' }),
    actions,
  ])

  const metaRow = h('div', { class: 'row-meta' })
  if (meta.bar === 'running' || meta.bar === 'paused') {
    metaRow.appendChild(progressBar(prog, meta.token))
    if (prog.text)
      metaRow.appendChild(h('span', { class: 'mono', text: prog.text }))
    metaRow.appendChild(
      h('span', { class: 'mono', text: formatBytesPair(task) })
    )
  }
  // failed + retained partial: static error-tone bar (no slide animation),
  // pct omitted when the total size is unknown.
  if (meta.bar === 'partial' && hasRetainedPartial(task)) {
    const barProg = {
      indeterminate: false,
      pct: typeof prog.pct === 'number' ? prog.pct : 0,
    }
    metaRow.appendChild(progressBar(barProg, meta.token))
    if (typeof prog.pct === 'number')
      metaRow.appendChild(
        h('span', { class: 'mono', text: prog.text || prog.pct + '%' })
      )
    metaRow.appendChild(
      h('span', { class: 'mono', text: formatBytesPair(task) })
    )
  }
  if (task.status === 'failed') {
    const info = failedText(task.error_code)
    metaRow.appendChild(h('span', { class: 'error-text', text: info.title }))
  }
  if (task.route)
    metaRow.appendChild(h('span', { class: 'mono', text: task.route }))
  if (task.status === 'done') {
    for (const b of doneBadges(task)) {
      metaRow.appendChild(
        badge(b.label, b.token, { kind: 'kind-' + b.kind, title: b.title })
      )
    }
  }

  return h(
    'div',
    {
      class: 'task-row' + (selected ? ' selected' : ''),
      dataset: { id: task.task_id, status: task.status },
      role: 'button',
      tabindex: '0',
      onClick: (ev) => {
        if (ev.target && ev.target.closest && ev.target.closest('.row-actions'))
          return
        store.openDetail(task.task_id)
      },
      onKeydown: (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault()
          store.openDetail(task.task_id)
        }
      },
    },
    [head, metaRow]
  )
}

// ---------------------------------------------------------------------------
// detail drawer
// ---------------------------------------------------------------------------
function kv(key, value) {
  return { key, value }
}

function errorCopyText(task) {
  const info = failedText(task.error_code)
  const lines = [
    'task_id: ' + task.task_id,
    'error_code: ' + (task.error_code || 'unknown'),
    'error_message: ' + (task.error_message || ''),
    'message: ' + info.title + (info.hint ? ' — ' + info.hint : ''),
  ]
  if (task.exit_code !== null && task.exit_code !== undefined)
    lines.push('exit_code: ' + task.exit_code)
  return lines.join('\n')
}

function renderDetail(s) {
  const task = s.detailTask()
  if (!task) {
    dom.detail.classList.add('hidden')
    clear(dom.detail)
    detailScrollTop = 0
    return
  }
  dom.detail.classList.remove('hidden')
  const prevScroll = dom.detail.scrollTop || detailScrollTop
  clear(dom.detail)

  const meta = stateMeta(task.status)
  const head = h('div', { class: 'detail-head' }, [
    h('span', {
      class: 'detail-id mono muted small',
      text: task.task_id,
      title: task.task_id,
    }),
    badge(meta.label, meta.token, { spinner: meta.spinner, kind: 'state' }),
    h('span', { class: 'spacer' }),
    h(
      'button',
      {
        type: 'button',
        class: 'icon-btn',
        title: '收起详情',
        'aria-label': '收起详情',
        onClick: () => store.closeDetail(),
      },
      '✕'
    ),
  ])

  const rows = []
  rows.push(
    kv('路径', [
      h('span', { class: 'mono wrap', text: task.dest || '—' }),
      task.dest
        ? h(
            'button',
            {
              type: 'button',
              class: 'link-btn',
              onClick: () => copyWithToast(task.dest),
            },
            '复制'
          )
        : null,
    ])
  )
  rows.push(
    kv('bytes_total / bytes_payload', [
      h('span', {
        class: 'mono',
        text:
          formatBytes(task.bytes_total) +
          ' / ' +
          formatBytes(task.bytes_payload),
      }),
    ])
  )
  rows.push(
    kv('verified', [
      h('span', { class: 'mono', text: task.verified || '—' }),
      task.verified
        ? h('span', { class: 'muted', text: verifiedLabel(task.verified) })
        : null,
    ])
  )
  rows.push(
    kv('route', [
      h('span', { class: 'mono', text: task.route || '—' }),
      task.slow === true
        ? badge('线路无通过证据', 'warning', {
            kind: 'kind-slow',
            title: '探测未找到可用证据，当前线路为兜底选择',
          })
        : null,
      task.range_ignored === true
        ? badge('该源不支持分段：不可加速、不可续传', 'warning', {
            kind: 'kind-range_ignored',
          })
        : null,
    ])
  )
  rows.push(
    kv('sha256_expected', [
      h('span', {
        class: 'mono small wrap',
        text: task.sha256_expected || '—',
        title: task.sha256_expected || '',
      }),
    ])
  )
  if (task.status === 'failed' || task.error_code) {
    const info = failedText(task.error_code)
    rows.push(
      kv('error', [
        h('span', { class: 'error-text', text: info.title }),
        h('span', {
          class: 'mono small muted',
          text: task.error_code || 'unknown',
        }),
        task.error_message
          ? h('div', { class: 'mono small wrap', text: task.error_message })
          : null,
        info.hint ? h('div', { class: 'muted small', text: info.hint }) : null,
      ])
    )
  }
  rows.push(
    kv('exit_code', [
      h('span', {
        class: 'mono',
        text:
          task.exit_code === null || task.exit_code === undefined
            ? '—'
            : String(task.exit_code),
      }),
    ])
  )
  rows.push(
    kv('identity', [
      h('span', { class: 'mono', text: task.identity_strength || '—' }),
    ])
  )
  rows.push(
    kv('url', [
      h('span', {
        class: 'mono small wrap',
        text: task.url || '—',
        title: task.url || '',
      }),
    ])
  )

  const dl = h('dl', { class: 'kv' })
  for (const r of rows) {
    dl.appendChild(h('dt', { text: r.key }))
    dl.appendChild(h('dd', null, r.value))
  }

  // event stream: latest 20 probe/route entries, silent scroll
  const events = s.detailEvents(20)
  const evList = h('div', { class: 'events-list' })
  if (!events.length)
    evList.appendChild(
      h('div', { class: 'muted small', text: '暂无事件（WS 连接后实时追加）' })
    )
  for (const e of events) {
    evList.appendChild(
      h('div', { class: 'event-row' }, [
        h('span', { class: 'event-time mono', text: formatTime(e.ts) }),
        h('span', {
          class:
            'mono ' +
            (e.event === 'route_event' ? 'event-route' : 'event-probe'),
          text: eventText(e),
          title: e.id || '',
        }),
      ])
    )
  }
  const evWrap = h('div', { class: 'events' }, [
    h('div', {
      class: 'events-title muted small',
      text: '事件流（最近 20 条 probe / route）',
    }),
    evList,
  ])

  dom.detail.appendChild(head)
  dom.detail.appendChild(dl)
  dom.detail.appendChild(evWrap)
  dom.detail.scrollTop = prevScroll
  detailScrollTop = prevScroll
  evList.scrollTop = evList.scrollHeight
}

// ---------------------------------------------------------------------------
// actions / toasts
// ---------------------------------------------------------------------------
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

async function copyWithToast(text) {
  const ok = await copyText(text)
  showToast(ok ? '已复制' : '复制失败', ok ? 'info' : 'error')
}

async function act(promise) {
  const res = await promise
  if (res && !res.ok) {
    const err = res.error || {}
    if (err.kind === 'bad_request')
      showToast(formatErrorBrief(err, '参数错误'), 'error')
    else if (
      err.kind === 'bad_request' ||
      err.kind === 'unknown' ||
      err.kind === 'unexpected'
    ) {
      showToast('操作失败：' + formatErrorBrief(err, 'unknown'), 'error')
    }
    // 404 / 5xx / 401 / offline toasts and state transitions are emitted by the
    // store; timeout on pause/resume/cancel is also toasted there (操作超时).
  }
  return res
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------
function boot() {
  collectDom()
  buildTabs()

  if (dom.detail) {
    dom.detail.addEventListener('scroll', () => {
      detailScrollTop = dom.detail.scrollTop
    })
  }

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
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden')
      detailScrollTop = dom.detail ? dom.detail.scrollTop : 0
  })

  store.subscribe(render)
  render(store)
  store.init()
}

boot()
