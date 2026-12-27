#!/usr/bin/env node
// `pnpm run serve` — start the headless FlashFetcher engine server with
// sensible defaults for a first run, and print where the token and files live.
// Every default yields to an explicit environment variable.
//
// Before spawning the server we run a preflight: the finalize sidecar (Rust,
// built once) and the aria2 engine binary must be on disk. A missing sidecar
// is built automatically when `cargo` is available; otherwise the script exits
// with an actionable message instead of letting the server crash later.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
)
const env = { ...process.env }

function defaultEnv(name, value) {
  if (env[name] === undefined || env[name] === '') env[name] = value
}

defaultEnv('MOTRIX_EXTRA_DIR', path.join(repoRoot, 'extra'))
defaultEnv('MOTRIX_DATA_DIR', path.join(os.homedir(), '.flashfetcher'))
defaultEnv('MOTRIX_DEFAULT_SAVE_DIR', path.join(os.homedir(), 'Downloads'))
defaultEnv('PORT', '8080')

const dataDir = path.resolve(env.MOTRIX_DATA_DIR)
const saveDir = path.resolve(env.MOTRIX_DEFAULT_SAVE_DIR)
const extraDir = path.resolve(env.MOTRIX_EXTRA_DIR)
env.MOTRIX_DATA_DIR = dataDir
env.MOTRIX_DEFAULT_SAVE_DIR = saveDir
env.MOTRIX_EXTRA_DIR = extraDir

const isWindows = process.platform === 'win32'
const exeSuffix = isWindows ? '.exe' : ''

function fail(lines) {
  for (const line of lines) console.error(line)
  process.exit(1)
}

// ── Preflight 1: finalize sidecar ──────────────────────────────────────────
const sidecarName = `motrix-finalize-fs${exeSuffix}`
const sidecarBuildPath = path.join(
  repoRoot,
  'packages',
  'finalize-fs',
  'dist',
  `${process.platform}-${process.arch}`,
  sidecarName
)
const sidecarPackagedPath = path.join(extraDir, '..', 'bin', sidecarName)
const sidecarOverride = env.MOTRIX_FINALIZE_FS_BIN
const sidecarReady =
  (sidecarOverride && existsSync(sidecarOverride)) ||
  existsSync(sidecarBuildPath) ||
  existsSync(sidecarPackagedPath)

if (!sidecarReady) {
  const cargo = spawnSync('cargo', ['--version'], {
    stdio: 'ignore',
    timeout: 5000,
    shell: isWindows,
  })
  if (cargo.error || cargo.status !== 0) {
    fail([
      '[flashfetcher] ERROR: finalize sidecar is missing and `cargo` was not found.',
      '  The sidecar is a Rust binary built once from packages/finalize-fs.',
      '  1) install the Rust toolchain: https://rustup.rs  (cargo must be on PATH)',
      '  2) run: pnpm run build:finalize-fs',
      '  3) run: pnpm run serve',
    ])
  }
  console.error(
    '[flashfetcher] finalize sidecar missing — building it now (pnpm run build:finalize-fs, ~20s)…'
  )
  const build = spawnSync('pnpm', ['run', 'build:finalize-fs'], {
    cwd: repoRoot,
    env,
    stdio: 'inherit',
    shell: isWindows,
  })
  const buildExit = build.status ?? 1
  if (build.error || buildExit !== 0 || !existsSync(sidecarBuildPath)) {
    fail([
      `[flashfetcher] ERROR: building the finalize sidecar failed (exit ${buildExit}). Run "pnpm run build:finalize-fs" to see the full output.`,
    ])
  }
}

// ── Preflight 2: aria2 engine ──────────────────────────────────────────────
const aria2Name = `aria2c${exeSuffix}`
const aria2Expected = env.MOTRIX_ARIA2_BIN
  ? env.MOTRIX_ARIA2_BIN
  : path.join(extraDir, process.platform, process.arch, aria2Name)
const aria2Ready =
  existsSync(aria2Expected) ||
  (process.platform === 'linux' && existsSync('/usr/bin/aria2c'))
if (!aria2Ready) {
  fail([
    `[flashfetcher] ERROR: aria2 engine not found at ${aria2Expected}. Run "pnpm fetch:engine" (needs network access; or set HTTPS_PROXY + NODE_USE_ENV_PROXY=1). Alternatively install aria2 yourself and set MOTRIX_ARIA2_BIN.`,
  ])
}

console.log(`[flashfetcher] data dir      : ${dataDir}`)
console.log(`[flashfetcher] save dir      : ${saveDir}`)
console.log(
  `[flashfetcher] operator token: ${path.join(dataDir, 'operator-token')}`
)
console.log(`[flashfetcher] listening on  : http://127.0.0.1:${env.PORT}`)

const child = spawn(
  process.execPath,
  ['--import', 'tsx', 'src/server/index.ts'],
  { cwd: repoRoot, env, stdio: 'inherit' }
)

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal)
  })
}

child.on('error', (error) => {
  console.error(`[flashfetcher] failed to start: ${error.message}`)
  process.exit(1)
})

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 1)
})
