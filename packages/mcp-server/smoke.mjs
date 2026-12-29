#!/usr/bin/env node
// MCP smoke test: starts a temporary engine server, then drives
// packages/mcp-server/index.js over stdio (initialize → tools/list →
// download → list_downloads → engine_status → two error cases).
//
// Usage: node packages/mcp-server/smoke.mjs
// Requires dependencies installed (tsx, fetched aria2 engine).

import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const mcpEntry = path.join(here, 'index.js')
const TEST_TOKEN = 'flashfetcher-smoke-token-0123456789'
const PAYLOAD_BYTES = 1024 * 1024

function fail(message) {
  console.error(`[smoke] FAIL: ${message}`)
  return 1
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function killTree(child) {
  if (!child || child.exitCode !== null) return
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
    })
  } else {
    child.kill('SIGTERM')
  }
}

class McpClient {
  constructor(env) {
    this.child = spawn(process.execPath, [mcpEntry], {
      cwd: repoRoot,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.nextId = 1
    this.pending = new Map()
    this.stderr = ''
    let buffer = ''
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk) => {
      buffer += chunk
      for (;;) {
        const idx = buffer.indexOf('\n')
        if (idx === -1) break
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line) continue
        const message = JSON.parse(line)
        const entry = this.pending.get(message.id)
        if (entry) {
          this.pending.delete(message.id)
          entry.resolve(message)
        }
      }
    })
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk
    })
  }

  notify(method, params) {
    this.child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`
    )
  }

  request(method, params) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`MCP request timeout: ${method}`)),
        90000
      )
      this.pending.set(id, {
        resolve: (message) => {
          clearTimeout(timer)
          resolve(message)
        },
      })
      this.child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`
      )
    })
  }

  async callTool(name, args) {
    const message = await this.request('tools/call', { name, arguments: args })
    if (message.error)
      throw new Error(`tools/call RPC error: ${message.error.message}`)
    const result = message.result
    const payload = JSON.parse(result.content[0].text)
    return { isError: result.isError === true, payload }
  }

  close() {
    killTree(this.child)
  }
}

async function waitForHealth(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
        signal: AbortSignal.timeout(2000),
      })
      const body = await res.json()
      if (res.ok && body.ok === true && body.status === 'ready') return body
    } catch {
      // not up yet
    }
    await sleep(500)
  }
  return null
}

async function main() {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'flashfetcher-smoke-'))
  const dataDir = path.join(tmpRoot, 'data')
  const saveDir = path.join(tmpRoot, 'downloads')
  const enginePort = await freePort()
  const sourcePort = await freePort()
  // Pin the engine's aria2 RPC port to a free one so the smoke also passes
  // while a `pnpm run serve` instance holds the default 16800.
  const rpcPort = await freePort()
  const payload = Buffer.alloc(PAYLOAD_BYTES, 0x66)

  let client = null
  let engine = null
  let engineStderr = ''
  const source = createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': String(payload.length) })
      res.end()
      return
    }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(payload.length),
    })
    res.end(payload)
  })

  try {
    await new Promise((resolve) =>
      source.listen(sourcePort, '127.0.0.1', resolve)
    )
    await mkdir(dataDir, { recursive: true })
    await writeFile(
      path.join(dataDir, 'settings.json'),
      JSON.stringify({ engine: { rpcPort } })
    )

    const engineEnv = { ...process.env }
    delete engineEnv.MOTRIX_ALLOWED_SAVE_DIRS
    delete engineEnv.MOTRIX_ARIA2_BIN
    delete engineEnv.MOTRIX_OPERATOR_TOKEN
    delete engineEnv.FLASHFETCHER_URL
    delete engineEnv.FLASHFETCHER_PORT
    delete engineEnv.FLASHFETCHER_TOKEN
    Object.assign(engineEnv, {
      PORT: String(enginePort),
      MOTRIX_DATA_DIR: dataDir,
      MOTRIX_DEFAULT_SAVE_DIR: saveDir,
      MOTRIX_EXTRA_DIR: path.join(repoRoot, 'extra'),
      MOTRIX_OPERATOR_TOKEN: TEST_TOKEN,
      LOG_LEVEL: 'warn',
    })
    engine = spawn(
      process.execPath,
      ['--import', 'tsx', 'src/server/index.ts'],
      { cwd: repoRoot, env: engineEnv, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    engine.stdout.setEncoding('utf8')
    engine.stderr.setEncoding('utf8')
    engine.stderr.on('data', (chunk) => {
      engineStderr += chunk
    })

    const health = await waitForHealth(enginePort, 60000)
    if (!health)
      throw new Error(
        `engine did not become ready. stderr tail:\n${engineStderr.slice(-2000)}`
      )
    console.log(
      `[smoke] engine ready on port ${enginePort} (epoch ${health.epoch})`
    )

    client = new McpClient({
      ...process.env,
      FLASHFETCHER_URL: `http://127.0.0.1:${enginePort}`,
      FLASHFETCHER_TOKEN: TEST_TOKEN,
      MOTRIX_DATA_DIR: dataDir,
    })

    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'flashfetcher-smoke', version: '0.0.0' },
    })
    if (init.result?.protocolVersion !== '2025-06-18')
      throw new Error('initialize did not echo protocolVersion')
    if (
      !init.result.capabilities ||
      typeof init.result.capabilities.tools !== 'object'
    )
      throw new Error('initialize result is missing capabilities.tools')
    client.notify('notifications/initialized', {})

    const list = await client.request('tools/list', {})
    const names = list.result.tools.map((t) => t.name).sort()
    const expectedNames = [
      'cancel_download',
      'download',
      'engine_status',
      'get_download',
      'list_downloads',
      'pause_download',
      'resume_download',
    ]
    if (JSON.stringify(names) !== JSON.stringify(expectedNames))
      throw new Error(`tools/list mismatch: ${JSON.stringify(names)}`)
    console.log(`[smoke] tools/list ok: ${names.join(', ')}`)

    const download = await client.callTool('download', {
      url: `http://127.0.0.1:${sourcePort}/payload.bin`,
      save_dir: saveDir,
      filename: 'smoke.bin',
      wait: true,
      timeout_s: 90,
    })
    if (download.isError)
      throw new Error(`download failed: ${JSON.stringify(download.payload)}`)
    const view = download.payload
    if (view.status !== 'done')
      throw new Error(`download status ${view.status}: ${JSON.stringify(view)}`)
    if (view.exit_code !== 0) throw new Error(`exit_code ${view.exit_code}`)
    if (view.verified !== 'size_only')
      throw new Error(`expected verified=size_only, got ${view.verified}`)
    if (view.bytes_total !== PAYLOAD_BYTES)
      throw new Error(`bytes_total ${view.bytes_total} != ${PAYLOAD_BYTES}`)
    const destInfo = await stat(view.dest)
    if (destInfo.size !== PAYLOAD_BYTES)
      throw new Error(`dest size ${destInfo.size} != ${PAYLOAD_BYTES}`)
    console.log(
      `[smoke] download ok: ${view.task_id} → ${view.dest} (${destInfo.size} bytes, verified=${view.verified})`
    )

    const defaultDownload = await client.callTool('download', {
      url: `http://127.0.0.1:${sourcePort}/payload-default.bin`,
      filename: 'smoke-default-dir.bin',
      wait: true,
      timeout_s: 90,
    })
    if (defaultDownload.isError)
      throw new Error(
        `download without save_dir failed: ${JSON.stringify(defaultDownload.payload)}`
      )
    const defaultView = defaultDownload.payload
    if (defaultView.status !== 'done')
      throw new Error(
        `download without save_dir status ${defaultView.status}: ${JSON.stringify(defaultView)}`
      )
    // Compare real paths: on Windows os.tmpdir() is an 8.3 short name
    // (RUNNER~1) while the engine reports the long path it resolved, so a
    // plain resolve()/string comparison fails even though the file landed in
    // saveDir. realpath() canonicalizes both sides on every platform.
    const landedDir = await realpath(
      path.dirname(path.resolve(defaultView.dest))
    )
    const expectedDir = await realpath(path.resolve(saveDir))
    if (landedDir !== expectedDir)
      throw new Error(
        `download without save_dir landed in ${defaultView.dest}, expected under ${saveDir}`
      )
    const defaultDestInfo = await stat(defaultView.dest)
    if (defaultDestInfo.size !== PAYLOAD_BYTES)
      throw new Error(
        `default dest size ${defaultDestInfo.size} != ${PAYLOAD_BYTES}`
      )
    console.log(
      `[smoke] download without save_dir ok: ${defaultView.task_id} → ${defaultView.dest}`
    )

    const listed = await client.callTool('list_downloads', { limit: 10 })
    if (listed.isError || listed.payload.total < 1)
      throw new Error(`list_downloads: ${JSON.stringify(listed.payload)}`)
    if (!listed.payload.tasks.some((t) => t.task_id === view.task_id))
      throw new Error('list_downloads does not contain the smoke task')
    console.log(`[smoke] list_downloads ok: total=${listed.payload.total}`)

    const status = await client.callTool('engine_status', {})
    if (
      status.isError ||
      status.payload.ok !== true ||
      status.payload.status !== 'ready'
    )
      throw new Error(`engine_status: ${JSON.stringify(status.payload)}`)
    console.log(
      `[smoke] engine_status ok: engine.state=${status.payload.engine?.state}`
    )

    const unknown = await client.callTool('nope_not_a_tool', {})
    if (!unknown.isError || unknown.payload.error !== 'invalid_arguments')
      throw new Error(`unknown tool: ${JSON.stringify(unknown)}`)
    const badSha = await client.callTool('download', {
      url: `http://127.0.0.1:${sourcePort}/payload.bin`,
      save_dir: saveDir,
      sha256: 'abc123',
    })
    if (!badSha.isError || badSha.payload.error !== 'invalid_arguments')
      throw new Error(`bad sha256: ${JSON.stringify(badSha)}`)
    console.log(
      '[smoke] error cases ok: unknown tool + bad sha256 → invalid_arguments'
    )

    console.log('[smoke] PASS')
    return 0
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  } finally {
    if (client) client.close()
    killTree(engine)
    source.close()
    await sleep(500)
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
  }
}

const hardTimeout = setTimeout(() => {
  console.error('[smoke] FAIL: hard timeout (120s)')
  process.exit(1)
}, 120000)

main().then(
  (code) => {
    clearTimeout(hardTimeout)
    process.exit(code)
  },
  (error) => {
    clearTimeout(hardTimeout)
    console.error(
      `[smoke] FAIL: ${error instanceof Error ? error.stack : String(error)}`
    )
    process.exit(1)
  }
)
