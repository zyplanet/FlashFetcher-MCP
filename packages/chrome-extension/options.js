// options.js — port + token + saveDir
// (chrome.storage.local) and the three-way connection test.
//   GET /healthz (no auth)            -> server running?
//   query:listTasks (Bearer)          -> token valid?
// Results: daemon_offline | token_invalid | ok (exposed in #test-result[data-result]).
// The token is never written to the URL, to visible DOM text or to any log output.
// Its shape must satisfy /^[A-Za-z0-9._~-]{1,512}$/ (§1.3, WS subprotocol charset).

import {
  createApi,
  describeError,
  isValidTokenShape,
  normalizePort,
} from './lib/api.js'
import { loadSettings, saveSettings, settingsBackend } from './lib/store.js'
import { clear, h } from './lib/ui.js'

const portInput = document.getElementById('port-input')
const tokenInput = document.getElementById('token-input')
const saveDirInput = document.getElementById('savedir-input')
const form = document.getElementById('settings-form')
const saveMsg = document.getElementById('save-msg')
const testBtn = document.getElementById('test-btn')
const resultBox = document.getElementById('test-result')

function showSaveMsg(text, tone) {
  clear(saveMsg)
  if (!text) {
    saveMsg.className = 'inline-msg hidden'
    return
  }
  saveMsg.textContent = text
  saveMsg.className =
    'inline-msg' +
    (tone === 'success'
      ? ' tone-success'
      : tone === 'muted'
        ? ' tone-muted'
        : '')
}

function setResult(kind, tone, text) {
  resultBox.dataset.result = kind
  resultBox.className = 'result ' + tone
  clear(resultBox)
  resultBox.appendChild(h('span', { text }))
}

function readPort() {
  const raw = String(
    portInput.value === null || portInput.value === undefined
      ? ''
      : portInput.value
  ).trim()
  if (!/^\d+$/.test(raw)) return { ok: false, raw, port: normalizePort(NaN) }
  const num = Number(raw)
  if (!Number.isInteger(num) || num < 1 || num > 65535)
    return { ok: false, raw, port: normalizePort(NaN) }
  return { ok: true, raw, port: num }
}

const TOKEN_SHAPE_ERROR =
  '该 token 含不能用于 WS 子协议的字符，请用默认生成的 token（<dataDir>/operator-token）或把 MOTRIX_OPERATOR_TOKEN 设为 base64url/字母数字值'

async function onSave(ev) {
  ev.preventDefault()
  const parsed = readPort()
  if (!parsed.ok) {
    showSaveMsg('端口需为 1–65535 的整数（默认 8080）', 'error')
    portInput.focus()
    return
  }
  const token = String(tokenInput.value || '').trim()
  if (token && !isValidTokenShape(token)) {
    showSaveMsg(TOKEN_SHAPE_ERROR, 'error')
    tokenInput.focus()
    return
  }
  const saveDir = String(saveDirInput.value || '').trim()
  if (!saveDir) {
    showSaveMsg('请填写保存目录 saveDir（必填）', 'error')
    saveDirInput.focus()
    return
  }
  try {
    const saved = await saveSettings({ port: parsed.port, token, saveDir })
    portInput.value = String(saved.port)
    tokenInput.value = saved.token
    saveDirInput.value = saved.saveDir
    showSaveMsg('已保存到 ' + (saved.backend || settingsBackend()), 'success')
  } catch (err) {
    showSaveMsg('保存失败：' + describeError(err).message, 'error')
  }
}

async function onTest() {
  const parsed = readPort()
  const port = parsed.ok ? parsed.port : normalizePort(portInput.value)
  const token = String(tokenInput.value || '').trim()
  if (token && !isValidTokenShape(token)) {
    setResult('token_invalid', 'error', TOKEN_SHAPE_ERROR)
    return
  }
  setResult('pending', 'pending', '测试中…（GET /healthz → query:listTasks）')
  testBtn.disabled = true
  // test with the values currently in the form, so the user can verify before saving
  const api = createApi({ getPort: () => port, getToken: () => token })
  let outcome
  try {
    outcome = await api.testConnection()
  } catch (err) {
    outcome = { result: 'error', message: describeError(err).message }
  } finally {
    testBtn.disabled = false
  }
  if (outcome.result === 'ok') {
    const hv = outcome.health || {}
    const engineState = hv.engine && hv.engine.state ? hv.engine.state : '?'
    setResult(
      'ok',
      'ok',
      'OK · engine ' +
        engineState +
        ' · epoch ' +
        (hv.epoch || '—') +
        ' · 端口 ' +
        port
    )
    return
  }
  if (outcome.result === 'token_invalid') {
    setResult(
      'token_invalid',
      'error',
      'token 无效：query:listTasks 返回 401，请重新复制 token 并保存'
    )
    return
  }
  if (outcome.result === 'daemon_offline') {
    setResult(
      'daemon_offline',
      'warn',
      'server 未运行：GET /healthz 不可达。请先启动 FlashFetcher server（插件不会替你拉起）'
    )
    return
  }
  setResult('error', 'error', '测试失败：' + (outcome.message || '未知错误'))
}

async function boot() {
  form.addEventListener('submit', onSave)
  testBtn.addEventListener('click', onTest)
  try {
    const settings = await loadSettings()
    portInput.value = String(settings.port || 8080)
    tokenInput.value = settings.token || ''
    saveDirInput.value = settings.saveDir || ''
  } catch (_) {
    portInput.value = '8080'
    tokenInput.value = ''
    saveDirInput.value = ''
  }
}

boot()
