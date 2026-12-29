#!/usr/bin/env node
// FlashFetcher MCP server — a zero-dependency stdio MCP endpoint that forwards
// tool calls to the local FlashFetcher engine's operator RPC.
//
// Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout (one message per
// line, no Content-Length framing). Only protocol messages go to stdout; every
// diagnostic goes to stderr.

import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import {
  DL_STATUSES,
  TERMINAL_STATUSES,
  toDlTaskView,
  withDlTaskDefaults,
} from './lib/dl-view.js'
import { createRpc, RpcError } from './lib/rpc.js'

const SERVER_NAME = 'flashfetcher'
const SERVER_VERSION = '0.1.0'
const FALLBACK_PROTOCOL_VERSION = '2025-06-18'
const POLL_INTERVAL_MS = 500

const TOKEN_PATTERN = /^[A-Za-z0-9._~-]{1,512}$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const SHA256_PATTERN = /^[0-9a-fA-F]{64}$/
const URL_PREFIX_PATTERN = /^(https?:\/\/|ftps?:\/\/|magnet:\?)/i
const PROXY_PATTERN = /^http:\/\//i

// ── Configuration (resolved once at startup) ────────────────────────────────

function configFatal(message) {
  process.stderr.write(`[flashfetcher-mcp] configuration error: ${message}\n`)
  process.exit(1)
}

function resolveBaseUrl(env) {
  const explicit = (env.FLASHFETCHER_URL || '').trim()
  if (explicit) {
    let parsed
    try {
      parsed = new URL(explicit)
    } catch {
      configFatal('FLASHFETCHER_URL is not a valid URL')
    }
    if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(parsed.hostname)) {
      configFatal(
        'FLASHFETCHER_URL must be an http:// URL on a loopback host (127.0.0.1, localhost or ::1)'
      )
    }
    return explicit.replace(/\/+$/, '')
  }
  const rawPort = (env.FLASHFETCHER_PORT || '').trim() || '8080'
  const port = Number(rawPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    configFatal('FLASHFETCHER_PORT must be an integer between 1 and 65535')
  }
  return `http://127.0.0.1:${port}`
}

function platformDataDir(env) {
  const home = os.homedir()
  if (process.platform === 'win32')
    return path.join(env.APPDATA || home, 'motrix-turbo-server')
  if (process.platform === 'darwin')
    return path.join(
      home,
      'Library',
      'Application Support',
      'motrix-turbo-server'
    )
  return '/var/lib/motrix'
}

function readTokenFile(dataDir) {
  try {
    const raw = readFileSync(
      path.join(dataDir, 'operator-token'),
      'utf8'
    ).trim()
    return TOKEN_PATTERN.test(raw) ? raw : null
  } catch {
    return null
  }
}

// dataDir: MOTRIX_DATA_DIR → ~/.flashfetcher → platform default data dir.
// Invalid or missing tokens are treated as absent (tool calls then fail with
// server_unreachable / unauthorized from the engine).
function resolveConfig(env = process.env) {
  const baseUrl = resolveBaseUrl(env)
  const envToken = (env.FLASHFETCHER_TOKEN || '').trim()
  let token = TOKEN_PATTERN.test(envToken) ? envToken : null
  let dataDir = (env.MOTRIX_DATA_DIR || '').trim()
  if (!token) {
    const homeDefault = path.join(os.homedir(), '.flashfetcher')
    const candidates = dataDir ? [dataDir] : [homeDefault, platformDataDir(env)]
    if (!dataDir) dataDir = homeDefault
    for (const candidate of candidates) {
      const fromFile = readTokenFile(candidate)
      if (fromFile) {
        token = fromFile
        dataDir = candidate
        break
      }
    }
  }
  if (!dataDir) dataDir = path.join(os.homedir(), '.flashfetcher')
  return { baseUrl, token, dataDir }
}

// ── Argument validation ─────────────────────────────────────────────────────

class InvalidArgumentsError extends Error {
  constructor(message) {
    super(message)
    this.name = 'InvalidArgumentsError'
  }
}

function invalid(message) {
  throw new InvalidArgumentsError(message)
}

function checkString(value, name, { min = 1, max }) {
  if (typeof value !== 'string') invalid(`${name} must be a string`)
  if (value.length < min) invalid(`${name} must not be empty`)
  if (value.length > max) invalid(`${name} is longer than ${max} characters`)
  return value
}

function isAbsolutePath(value) {
  if (value.startsWith('/') || value.startsWith('\\\\')) return true
  return /^[A-Za-z]:[\\/]/.test(value)
}

function optionalString(args, name, limits) {
  const value = args[name]
  if (value === undefined) return undefined
  return checkString(value, name, limits)
}

function validateUrl(args) {
  if (typeof args.url !== 'string')
    invalid('url is required and must be a string')
  const url = checkString(args.url, 'url', { min: 1, max: 8192 })
  if (!URL_PREFIX_PATTERN.test(url))
    invalid(
      'url must start with http://, https://, ftp://, ftps:// or magnet:?'
    )
  return url
}

function validateSaveDir(args) {
  const value = optionalString(args, 'save_dir', { max: 1024 })
  if (value === undefined) return undefined
  if (value.includes('\u0000')) invalid('save_dir must not contain NUL')
  if (!isAbsolutePath(value)) invalid('save_dir must be an absolute path')
  return value
}

function validateFilename(args) {
  const value = optionalString(args, 'filename', { max: 255 })
  if (value === undefined) return undefined
  if (/[/\\]/.test(value) || value.includes('\u0000'))
    invalid('filename must not contain path separators or NUL')
  if (value === '.' || value === '..')
    invalid('filename must not be a relative path segment')
  return value
}

function validateSha256(args) {
  if (args.sha256 === undefined) return undefined
  if (typeof args.sha256 !== 'string')
    invalid('sha256 must be a string of 64 hex characters')
  if (!SHA256_PATTERN.test(args.sha256))
    invalid('sha256 must be 64 hexadecimal characters')
  return args.sha256.toLowerCase()
}

function validateProxy(args) {
  const value = optionalString(args, 'proxy', { max: 2048 })
  if (value === undefined) return undefined
  if (!PROXY_PATTERN.test(value)) invalid('proxy must be an http:// URL')
  return value
}

function validateTaskId(args) {
  if (typeof args.task_id !== 'string')
    invalid('task_id is required and must be a string')
  return checkString(args.task_id, 'task_id', { min: 1, max: 128 })
}

function validateWait(args) {
  if (args.wait === undefined) return true
  if (typeof args.wait !== 'boolean') invalid('wait must be a boolean')
  return args.wait
}

function validateInteger(args, name, { min, max, fallback }) {
  const value = args[name]
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value))
    invalid(`${name} must be an integer`)
  if (value < min || value > max)
    invalid(`${name} must be between ${min} and ${max}`)
  return value
}

function validateStatusCsv(args) {
  if (args.status === undefined) return null
  if (typeof args.status !== 'string') invalid('status must be a string')
  const items = args.status.split(',').map((s) => s.trim())
  if (items.length === 0 || items.some((s) => s === ''))
    invalid('status must be a comma-separated list of task states')
  for (const item of items) {
    if (!DL_STATUSES.includes(item))
      invalid(`unknown status "${item}" (allowed: ${DL_STATUSES.join(', ')})`)
  }
  return new Set(items)
}

// ── Task helpers ────────────────────────────────────────────────────────────

function viewOf(task) {
  return toDlTaskView(withDlTaskDefaults(task))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchView(rpc, taskId) {
  const detail = await rpc.getTaskDetail(taskId)
  return detail ? viewOf(detail) : null
}

async function waitForTerminal(rpc, taskId, timeoutS) {
  const deadline = Date.now() + timeoutS * 1000
  for (;;) {
    const view = await fetchView(rpc, taskId)
    if (view && TERMINAL_STATUSES.includes(view.status)) return view
    if (Date.now() >= deadline) {
      if (view) return view
      throw new RpcError(
        'not_found',
        `task ${taskId} disappeared while waiting`
      )
    }
    await sleep(POLL_INTERVAL_MS)
  }
}

// ── Tool implementations ────────────────────────────────────────────────────

function createToolHandlers(rpc) {
  return {
    async download(args) {
      const url = validateUrl(args)
      const saveDir = validateSaveDir(args)
      const filename = validateFilename(args)
      const sha256 = validateSha256(args)
      const proxy = validateProxy(args)
      const wait = validateWait(args)
      const timeoutS = validateInteger(args, 'timeout_s', {
        min: 0,
        max: 600,
        fallback: 120,
      })

      const request = { type: 'http', uris: [url] }
      if (saveDir !== undefined) request.saveDir = saveDir
      if (filename !== undefined) request.filename = filename
      if (sha256 !== undefined) request.sha256Expected = sha256
      if (proxy !== undefined) request.proxy = proxy

      const result = await rpc.createTask(request)
      if (!result || typeof result !== 'object')
        throw new RpcError(
          'server_error',
          'engine returned no createTask result'
        )
      if (result.failure) {
        const message =
          typeof result.failure === 'object'
            ? JSON.stringify(result.failure)
            : String(result.failure)
        if (result.outcome === 'invalid-source')
          throw new InvalidArgumentsError(`source rejected: ${message}`)
        throw new RpcError('server_error', `createTask failed: ${message}`)
      }
      if (result.outcome === 'conflict')
        throw new RpcError(
          'server_error',
          'createTask conflict: an existing task owns this target'
        )
      const taskId = result.taskId
      if (typeof taskId !== 'string' || taskId === '')
        throw new RpcError('server_error', 'engine returned no taskId')

      if (!wait || timeoutS === 0) {
        const view = await fetchView(rpc, taskId)
        if (!view) throw new RpcError('not_found', `task ${taskId} not found`)
        return view
      }
      return waitForTerminal(rpc, taskId, timeoutS)
    },

    async get_download(args) {
      const taskId = validateTaskId(args)
      const view = await fetchView(rpc, taskId)
      if (!view) throw new RpcError('not_found', `task ${taskId} not found`)
      return view
    },

    async list_downloads(args) {
      const statuses = validateStatusCsv(args)
      const limit = validateInteger(args, 'limit', {
        min: 1,
        max: 200,
        fallback: 20,
      })
      const tasks = await rpc.listTasks()
      let views = tasks.map(viewOf)
      if (statuses) views = views.filter((v) => statuses.has(v.status))
      views.sort((a, b) => {
        if (b.created_at !== a.created_at) return b.created_at - a.created_at
        if (a.task_id === b.task_id) return 0
        return a.task_id < b.task_id ? -1 : 1
      })
      return { tasks: views.slice(0, limit), total: views.length }
    },

    async pause_download(args) {
      const taskId = validateTaskId(args)
      await rpc.pauseTask(taskId)
      return { ok: true, task_id: taskId }
    },

    async resume_download(args) {
      const taskId = validateTaskId(args)
      await rpc.resumeTask(taskId)
      return { ok: true, task_id: taskId }
    },

    async cancel_download(args) {
      const taskId = validateTaskId(args)
      await rpc.cancelTask(taskId)
      return { ok: true, task_id: taskId }
    },

    async engine_status() {
      try {
        const health = await rpc.health()
        if (health && typeof health === 'object') return health
        return { ok: true, status: 'unknown' }
      } catch {
        return { ok: false, status: 'unreachable' }
      }
    },
  }
}

// ── Tool definitions (MCP tools/list) ───────────────────────────────────────

const TOOL_DEFINITIONS = [
  {
    name: 'download',
    description:
      'Submit a download to the local FlashFetcher engine. With wait:true (default) it returns the task view once the task reaches a terminal state or timeout_s elapses.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description:
            'http(s)://, ftp(s):// or magnet:? source URL (1..8192 chars).',
        },
        save_dir: {
          type: 'string',
          description:
            'Absolute destination directory inside the server allowed roots. Omit for the server default.',
        },
        filename: {
          type: 'string',
          description:
            'Optional final file name (1..255 chars, no path separators).',
        },
        sha256: {
          type: 'string',
          description:
            'Expected SHA-256 (64 hex chars). Verified by the engine; the view reports verified:"sha256".',
        },
        proxy: {
          type: 'string',
          description: 'Optional http:// proxy URL applied to this task only.',
        },
        wait: {
          type: 'boolean',
          description: 'Wait for a terminal state (default true).',
        },
        timeout_s: {
          type: 'integer',
          minimum: 0,
          maximum: 600,
          description:
            'Upper bound for waiting in seconds (default 120, 0 = submit only).',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'get_download',
    description: 'Get the current task view for one task id.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: 'Task id returned by download.',
        },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'list_downloads',
    description:
      'List task views, newest first. status filters by a comma-separated subset of the 8 states; limit caps the returned rows (total is the full filtered count).',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          description: `Comma-separated subset of: ${DL_STATUSES.join(', ')}`,
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum rows to return (default 20).',
        },
      },
    },
  },
  {
    name: 'pause_download',
    description: 'Pause a task.',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string' } },
      required: ['task_id'],
    },
  },
  {
    name: 'resume_download',
    description:
      'Resume a paused task, or retry a failed HTTP task from its retained partial download. Fails with TASK_NOT_RETRYABLE when a failed task has nothing to retry from.',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string' } },
      required: ['task_id'],
    },
  },
  {
    name: 'cancel_download',
    description: 'Cancel a task (terminal).',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string' } },
      required: ['task_id'],
    },
  },
  {
    name: 'engine_status',
    description:
      'Report engine health from GET /healthz: { ok, status, engine, epoch } or { ok:false, status:"unreachable" }.',
    inputSchema: { type: 'object', properties: {} },
  },
]

// ── MCP JSON-RPC plumbing ───────────────────────────────────────────────────

function textResult(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] }
}

function errorResult(code, message) {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: code, message }) }],
    isError: true,
  }
}

async function callTool(handlers, params) {
  const name = params?.name
  const args =
    params?.arguments && typeof params.arguments === 'object'
      ? params.arguments
      : {}
  if (typeof name !== 'string' || !Object.hasOwn(handlers, name))
    return errorResult('invalid_arguments', `unknown tool: ${String(name)}`)
  try {
    return textResult(await handlers[name](args))
  } catch (err) {
    if (err instanceof InvalidArgumentsError)
      return errorResult('invalid_arguments', err.message)
    if (err instanceof RpcError) return errorResult(err.code, err.message)
    return errorResult(
      'server_error',
      err instanceof Error ? err.message : String(err)
    )
  }
}

function createServer(rpc) {
  const handlers = createToolHandlers(rpc)
  async function handleMessage(message) {
    const isNotification = message.id === undefined || message.id === null
    const reply = (result) =>
      isNotification ? undefined : { jsonrpc: '2.0', id: message.id, result }
    const fail = (code, msg) =>
      isNotification
        ? undefined
        : { jsonrpc: '2.0', id: message.id, error: { code, message: msg } }

    const method = message.method
    if (method === 'notifications/initialized') return undefined
    if (method === 'initialize') {
      const params = message.params || {}
      return reply({
        protocolVersion: params.protocolVersion || FALLBACK_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      })
    }
    if (method === 'ping') return reply({})
    if (method === 'tools/list') return reply({ tools: TOOL_DEFINITIONS })
    if (method === 'tools/call')
      return reply(await callTool(handlers, message.params))
    return fail(-32601, `method not found: ${String(method)}`)
  }
  return { handleMessage }
}

function main() {
  const config = resolveConfig(process.env)
  const rpc = createRpc({
    baseUrl: config.baseUrl,
    getToken: () => config.token || '',
  })
  const server = createServer(rpc)
  process.stderr.write(
    `[flashfetcher-mcp] engine=${config.baseUrl} token=${config.token ? 'ok' : 'missing'}\n`
  )
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Number.POSITIVE_INFINITY,
  })
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let message
    try {
      message = JSON.parse(trimmed)
    } catch {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'parse error' },
        })}\n`
      )
      return
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'invalid request' },
        })}\n`
      )
      return
    }
    server
      .handleMessage(message)
      .then((response) => {
        if (response) process.stdout.write(`${JSON.stringify(response)}\n`)
      })
      .catch((err) => {
        process.stderr.write(
          `[flashfetcher-mcp] internal error: ${err instanceof Error ? err.message : String(err)}\n`
        )
        if (message.id !== undefined && message.id !== null) {
          process.stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32603, message: 'internal error' },
            })}\n`
          )
        }
      })
  })
  rl.on('close', () => process.exit(0))
}

main()
