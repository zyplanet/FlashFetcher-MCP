// lib/ui.js — status/error copy tables + small DOM/format helpers.
//
// Frozen tables:
//   STATE_META  — exactly the 8 dl states of lib/dl-view.js::DL_STATUSES.
//                 `paused` carries ['resume','cancel'] (command:resumeTask);
//                 `failed` carries ['retry','copy_error'] with bar 'partial',
//                 rendered only when hasRetainedPartial(task) is true (retry =
//                 command:resumeTask, no new command). No `verifying`, no
//                 `slow`/`range_ignored`/`verified` pseudo-states: those are
//                 badges attached to `done`.
//   ERROR_COPY  — exactly the 12 DlErrorCode values (lib/dl-view.js). UI
//                 switches on the enum only and never parses `detail`.
//   FILTERS     — filter tab -> derived dl status CSV (client-side predicate).
// No DOM or chrome.* access happens at module top level.

import { FILTER_CSV, FILTER_KEYS, FILTER_LABELS } from './api.js'

// ---------------------------------------------------------------------------
// 8 states (domain.STATES order)
// ---------------------------------------------------------------------------
export const UI_STATES = Object.freeze([
  'created',
  'resolving',
  'probing',
  'running',
  'paused',
  'done',
  'failed',
  'canceled',
])

export const STATE_META = Object.freeze({
  created: Object.freeze({
    label: '排队中',
    token: 'muted',
    actions: Object.freeze(['cancel']),
    spinner: false,
    bar: 'none',
  }),
  resolving: Object.freeze({
    label: '解析链接',
    token: 'accent',
    actions: Object.freeze(['cancel']),
    spinner: true,
    bar: 'none',
  }),
  probing: Object.freeze({
    label: '探测线路',
    token: 'accent',
    actions: Object.freeze(['cancel']),
    spinner: true,
    bar: 'none',
  }),
  running: Object.freeze({
    label: '下载中',
    token: 'accent',
    actions: Object.freeze(['pause', 'cancel']),
    spinner: false,
    bar: 'running',
  }),
  paused: Object.freeze({
    label: '已暂停',
    token: 'warning',
    actions: Object.freeze(['resume', 'cancel']),
    spinner: false,
    bar: 'paused',
  }),
  done: Object.freeze({
    label: '已完成',
    token: 'success',
    actions: Object.freeze(['copy_path']),
    spinner: false,
    bar: 'full',
  }),
  failed: Object.freeze({
    label: '失败',
    token: 'error',
    actions: Object.freeze(['retry', 'copy_error']),
    spinner: false,
    bar: 'partial',
  }),
  canceled: Object.freeze({
    label: '已取消',
    token: 'muted',
    actions: Object.freeze(['copy_path']),
    spinner: false,
    bar: 'empty',
  }),
})

const UNKNOWN_STATE_META = Object.freeze({
  label: '未知',
  token: 'muted',
  actions: Object.freeze([]),
  spinner: false,
  bar: 'none',
})

export function stateMeta(status) {
  if (typeof status === 'string' && Object.hasOwn(STATE_META, status)) {
    return STATE_META[status]
  }
  return UNKNOWN_STATE_META
}

export function stateLabel(status) {
  return stateMeta(status).label
}

export function stateToken(status) {
  return stateMeta(status).token
}

export function hasAction(status, action) {
  return stateMeta(status).actions.indexOf(action) !== -1
}

// ---------------------------------------------------------------------------
// failed -> copy table (12 closed-enum error values)
// ---------------------------------------------------------------------------
export const ERROR_COPY = Object.freeze({
  unknown: Object.freeze({
    title: '下载失败',
    hint: '展开详情看错误信息；同名文件已存在时请先改名或移走再提交',
  }),
  not_found: Object.freeze({
    title: '资源不存在',
    hint: '链接可能已过期或地址有误（HTTP 404）',
  }),
  unauthorized: Object.freeze({
    title: '无访问权限',
    hint: '源站要求登录或凭据已失效（HTTP 401/403）',
  }),
  network_error: Object.freeze({
    title: '网络错误',
    hint: '检查网络/代理与连接是否可达',
  }),
  timeout: Object.freeze({ title: '连接超时', hint: '线路无响应；稍后重试' }),
  disk_full: Object.freeze({
    title: '磁盘空间不足',
    hint: '清理目标磁盘后重试',
  }),
  file_write_error: Object.freeze({
    title: '无法写入目标位置',
    hint: '文件被占用或无权限；换目录或关闭占用程序',
  }),
  path_too_long: Object.freeze({
    title: '目标路径过长',
    hint: '缩短保存目录或文件名后重试',
  }),
  checksum_mismatch: Object.freeze({
    title: '校验不一致',
    hint: '下载内容校验失败，文件可能已损坏，请重新下载',
  }),
  too_many_redirects: Object.freeze({
    title: '重定向过多',
    hint: '源地址重定向链异常，请更换链接',
  }),
  server_error: Object.freeze({
    title: '源站服务器错误',
    hint: '源站返回 5xx；稍后重试',
  }),
  bt_metadata_failed: Object.freeze({
    title: '种子元数据获取失败',
    hint: '磁力/种子无法获取元数据（不涉 BT 下载，仅表保留）',
  }),
})

// Switch on the closed enum only — `detail` strings are never inspected.
// Unknown/absent values fall back to `unknown` (same as TS toDlErrorCode).
export function failedText(error) {
  switch (error) {
    case 'unknown':
      return ERROR_COPY.unknown
    case 'not_found':
      return ERROR_COPY.not_found
    case 'unauthorized':
      return ERROR_COPY.unauthorized
    case 'network_error':
      return ERROR_COPY.network_error
    case 'timeout':
      return ERROR_COPY.timeout
    case 'disk_full':
      return ERROR_COPY.disk_full
    case 'file_write_error':
      return ERROR_COPY.file_write_error
    case 'path_too_long':
      return ERROR_COPY.path_too_long
    case 'checksum_mismatch':
      return ERROR_COPY.checksum_mismatch
    case 'too_many_redirects':
      return ERROR_COPY.too_many_redirects
    case 'server_error':
      return ERROR_COPY.server_error
    case 'bt_metadata_failed':
      return ERROR_COPY.bt_metadata_failed
    default:
      return ERROR_COPY.unknown
  }
}

// ---------------------------------------------------------------------------
// retained-partial predicate (failed rows only)
//   E1/E2 invariant: bytes_payload > 0 ⇔ a resumable <name>.motrix partial is
//   on disk. Reads only `status` + `bytes_payload` from the 18-key task view;
//   no extra fields, never parses detail text.
// ---------------------------------------------------------------------------
export function hasRetainedPartial(task) {
  return (
    !!task &&
    task.status === 'failed' &&
    typeof task.bytes_payload === 'number' &&
    task.bytes_payload > 0
  )
}

export function retainedNote(task) {
  return hasRetainedPartial(task)
    ? '已保留 ' + formatBytes(task.bytes_payload)
    : null
}

// Closed table keyed by engine command error code (AppError.code). Codes not
// listed here keep the existing formatServerErrorToast copy.
export const COMMAND_ERROR_COPY = Object.freeze({
  TASK_NOT_RETRYABLE:
    '该任务无法重试：缺少原始链接或临时文件已被清理，请重新提交下载',
})

export function commandErrorToast(err) {
  const code = err && typeof err.code === 'string' ? err.code : ''
  if (!Object.hasOwn(COMMAND_ERROR_COPY, code)) return null
  return {
    text: COMMAND_ERROR_COPY[code],
    tone: 'error',
    title: err && err.message ? String(err.message) : '',
  }
}

// ---------------------------------------------------------------------------
// done-only badges (never states)
// ---------------------------------------------------------------------------
export const DONE_BADGES = Object.freeze({
  verified: Object.freeze({
    sha256: Object.freeze({ label: '已校验 SHA-256', token: 'success' }),
    size_only: Object.freeze({ label: '仅校验大小', token: 'muted' }),
    none: Object.freeze({ label: '未校验（源不支持）', token: 'warning' }),
  }),
  slow: Object.freeze({
    label: '线路无通过证据',
    token: 'warning',
    title: '探测未找到可用证据，当前线路为兜底选择',
  }),
  range_ignored: Object.freeze({
    label: '该源不支持分段：不可加速、不可续传',
    token: 'warning',
    title: '源站不支持 Range 请求，只能单连接下载',
  }),
})

export function verifiedBadge(verified) {
  if (
    typeof verified === 'string' &&
    Object.hasOwn(DONE_BADGES.verified, verified)
  ) {
    return DONE_BADGES.verified[verified]
  }
  return null
}

export function verifiedLabel(verified) {
  const badge = verifiedBadge(verified)
  return badge ? badge.label : '—'
}

export function doneBadges(task) {
  const out = []
  if (!task || typeof task !== 'object') return out
  if (task.status !== 'done') return out
  const v = verifiedBadge(task.verified)
  if (v)
    out.push({
      label: v.label,
      token: v.token,
      title: v.label,
      kind: 'verified',
    })
  if (task.slow === true) {
    out.push({
      label: DONE_BADGES.slow.label,
      token: DONE_BADGES.slow.token,
      title: DONE_BADGES.slow.title,
      kind: 'slow',
    })
  }
  if (task.range_ignored === true) {
    out.push({
      label: DONE_BADGES.range_ignored.label,
      token: DONE_BADGES.range_ignored.token,
      title: DONE_BADGES.range_ignored.title,
      kind: 'range_ignored',
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// filter tabs (same shape as the acceptance contract)
// ---------------------------------------------------------------------------
export const FILTERS = FILTER_CSV // { all: null, active: '...', done: '...', failed: '...' }
export { FILTER_KEYS, FILTER_LABELS }

// ---------------------------------------------------------------------------
// formatting
// ---------------------------------------------------------------------------
export function formatInt(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—'
  return String(Math.round(Number(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

export function formatBytes(n) {
  if (n === null || n === undefined || n === '') return '—'
  const v = Number(n)
  if (!Number.isFinite(v)) return '—'
  if (v < 1024) return v + ' B'
  const units = ['KB', 'MB', 'GB', 'TB']
  let x = v / 1024
  let i = 0
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024
    i++
  }
  return x.toFixed(1) + ' ' + units[i]
}

export function formatBytesPair(task) {
  const t = task || {}
  const size =
    typeof t.bytes_total === 'number' && t.bytes_total > 0
      ? formatBytes(t.bytes_total)
      : null
  return formatBytes(t.bytes_payload) + ' / ' + (size || '大小未知')
}

export function basename(p) {
  const s = String(p || '')
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  return i >= 0 ? s.slice(i + 1) : s
}

export function taskTitle(task) {
  if (!task || typeof task !== 'object') return '任务'
  let name = basename(task.dest || task.filename || '')
  if (!name && task.url) {
    try {
      const u = new URL(task.url)
      name = basename(u.pathname) || u.hostname
    } catch (_) {
      name = ''
    }
  }
  if (!name)
    name = task.task_id ? 'task-' + String(task.task_id).slice(0, 8) : '任务'
  return name
}

export function progressOf(task) {
  const t = task || {}
  const size =
    typeof t.bytes_total === 'number' && t.bytes_total > 0
      ? t.bytes_total
      : null
  const payload =
    typeof t.bytes_payload === 'number' && t.bytes_payload > 0
      ? t.bytes_payload
      : 0
  if (t.status === 'done')
    return { indeterminate: false, pct: 100, text: '100%' }
  if (size === null) {
    return {
      indeterminate: true,
      pct: null,
      text: payload > 0 ? formatBytes(payload) : '',
    }
  }
  const ratio = Math.max(0, Math.min(1, payload / size))
  const pct = Math.round(ratio * 100)
  return { indeterminate: false, pct, text: pct + '%' }
}

export function formatTime(ts) {
  const d = typeof ts === 'number' ? new Date(ts) : new Date()
  const pad = (x) => (x < 10 ? '0' + x : String(x))
  return (
    pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
  )
}

// ---------------------------------------------------------------------------
// connection bar copy
//   conn: unconfigured | offline | syncing | live | unauthorized
//   stream: idle | connecting | open | reconnecting | shared | closed | unauthorized
// ---------------------------------------------------------------------------
export function connectionView(state) {
  const s = state || {}
  const port = s.settings && s.settings.port ? s.settings.port : 8080
  const addr = '127.0.0.1:' + port
  switch (s.conn) {
    case 'unconfigured':
      return {
        tone: 'muted',
        text: '未配置 token',
        hint: '打开设置填入 token',
        link: 'options.html',
      }
    case 'offline':
      return {
        tone: 'muted',
        text: 'server 未运行',
        hint: '启动 FlashFetcher server（每 5s 自动重试）',
      }
    case 'unauthorized':
      return {
        tone: 'error',
        text: 'token 失效，去设置',
        hint: '在设置页更新 token',
        link: 'options.html',
      }
    case 'syncing':
      return { tone: 'accent', text: '同步中…', hint: addr }
    case 'live': {
      if (s.stream === 'reconnecting') {
        return {
          tone: 'warning',
          text: '已连接 ' + addr + ' · 事件流重连中',
          hint: 'WS 断线退避重试中',
        }
      }
      if (s.stream === 'shared') {
        return {
          tone: 'success',
          text: '已连接 ' + addr,
          hint: '事件流由侧边栏持有',
        }
      }
      if (s.stream === 'closed') {
        return {
          tone: 'warning',
          text: '已连接 ' + addr + ' · 事件流不可用',
          hint: '轮询仍在工作',
        }
      }
      return {
        tone: 'success',
        text: '已连接 ' + addr,
        hint: s.epoch ? 'epoch ' + s.epoch : '',
      }
    }
    default:
      return { tone: 'muted', text: '未连接', hint: '' }
  }
}

// ---------------------------------------------------------------------------
// SSE event log line
// ---------------------------------------------------------------------------
export function eventText(entry) {
  const e = entry || {}
  const data = e.data || {}
  if (e.event === 'route_event') {
    const from = data.from_transport || '∅'
    const to = data.to_transport || '∅'
    const reason = data.reason ? ' · ' + data.reason : ''
    const seg =
      data.segment_idx !== null && data.segment_idx !== undefined
        ? ' · seg ' + data.segment_idx
        : ''
    return 'route ' + from + ' → ' + to + reason + seg
  }
  if (e.event === 'probe_event') {
    const host = String(data.host || '') + (data.port ? ':' + data.port : '')
    const verdict = data.ok ? 'ok' : 'fail'
    const ttfb =
      typeof data.ttfb_ms === 'number' ? ' ttfb ' + data.ttfb_ms + 'ms' : ''
    const reason =
      data.reason && data.reason !== 'ok' ? ' · ' + data.reason : ''
    return (
      'probe ' +
      (data.transport_id || '∅') +
      ' ' +
      host +
      ' ' +
      verdict +
      ttfb +
      reason
    )
  }
  return String(e.event || 'event')
}

// ---------------------------------------------------------------------------
// DOM helpers (only touch the DOM when called)
// ---------------------------------------------------------------------------
export function h(tag, attrs, ...children) {
  const node = document.createElement(tag)
  if (attrs) {
    for (const key of Object.keys(attrs)) {
      const value = attrs[key]
      if (value === null || value === undefined || value === false) continue
      if (key === 'class') node.className = value
      else if (key === 'text') node.textContent = value
      else if (key === 'dataset') {
        for (const dk of Object.keys(value)) node.dataset[dk] = value[dk]
      } else if (key.slice(0, 2) === 'on' && typeof value === 'function')
        node.addEventListener(key.slice(2).toLowerCase(), value)
      else if (key === 'disabled' || key === 'checked' || key === 'selected')
        node[key] = !!value
      else node.setAttribute(key, value === true ? '' : String(value))
    }
  }
  appendChildren(node, children)
  return node
}

function appendChildren(node, children) {
  for (const child of children) {
    if (
      child === null ||
      child === undefined ||
      child === false ||
      child === true
    )
      continue
    if (Array.isArray(child)) {
      appendChildren(node, child)
      continue
    }
    if (typeof child === 'object' && typeof child.nodeType === 'number')
      node.appendChild(child)
    else node.appendChild(document.createTextNode(String(child)))
  }
}

export function clear(node) {
  if (!node) return
  while (node.firstChild) node.removeChild(node.firstChild)
}

export async function copyText(text) {
  const value = text === null || text === undefined ? '' : String(text)
  if (!value) return false
  try {
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch (_) {
    /* fall through to execCommand */
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = value
    ta.setAttribute('readonly', 'readonly')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return !!ok
  } catch (_) {
    return false
  }
}

export function badge(text, token, opts) {
  const o = opts || {}
  const children = []
  if (o.spinner) children.push(h('span', { class: 'spinner' }))
  children.push(String(text))
  return h(
    'span',
    {
      class:
        'badge' + (o.kind ? ' ' + o.kind : '') + ' tone-' + (token || 'muted'),
      title: o.title || text,
    },
    children
  )
}

export function progressBar(progress, token) {
  const p = progress || {}
  const bar = h('div', {
    class: 'progress' + (p.indeterminate ? ' indeterminate' : ''),
  })
  const fill = h('div', { class: 'progress-fill tone-' + (token || 'accent') })
  if (!p.indeterminate && typeof p.pct === 'number')
    fill.style.width = Math.max(0, Math.min(100, p.pct)) + '%'
  bar.appendChild(fill)
  return bar
}
