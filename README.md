# FlashFetcher

**A fast, local download engine for AI agents: MCP in, verified files out.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.22.2-3c873a)
![MCP](https://img.shields.io/badge/MCP-stdio-6b4fbb)

English | [简体中文](./README.zh-CN.md)

FlashFetcher is a local download engine plus a zero-dependency MCP stdio server. An agent hands it a URL over MCP; a headless engine on localhost downloads it with aria2 multi-connection transfers, verifies it, and returns a local path with a fixed status and error vocabulary.

On a link that throttles each connection it moved 90–988 MB model files **2.3×–7.8× faster than `curl`** through the same proxy, with every file matching the upstream SHA-256 ([Benchmarks](#benchmarks)). A Chrome / Edge extension puts browser downloads on the same queue.

## See it in action

```text
$ pnpm run serve
[flashfetcher] data dir      : /home/you/.flashfetcher
[flashfetcher] save dir      : /home/you/Downloads
[flashfetcher] operator token: /home/you/.flashfetcher/operator-token
[flashfetcher] listening on  : http://127.0.0.1:8080
```

Then, from any MCP client:

> **You:** download `http://127.0.0.1:18093/demo-1mb.bin` to my Downloads folder (`~/Downloads`) and tell me when it's done.

The `download` tool returns a task view. This is real output from a 1 MiB local download served by a test origin without Range support (`dest` shortened to `~/Downloads`):

```json
{
  "task_id": "01a2b735-32d5-753a-97cb-1b0404dab5c5",
  "status": "done",
  "url": "http://127.0.0.1:18093/demo-1mb.bin",
  "dest": "~/Downloads/demo-1mb.bin",
  "filename": "demo-1mb.bin",
  "bytes_total": 1048576,
  "bytes_payload": 1048576,
  "error_code": null,
  "error_message": null,
  "exit_code": 0,
  "route": "direct",
  "slow": false,
  "verified": "size_only",
  "range_ignored": true,
  "identity_strength": "size_only",
  "sha256_expected": null,
  "created_at": 1798370046678,
  "finished_at": 1798370046814
}
```

`range_ignored: true` is there because that test origin ignored Range requests; origins that honour Range report `false`.

<p align="center">
  <img src="docs/screenshots/extension-popup.webp" width="300" alt="FlashFetcher extension popup: submit a URL, see finished downloads">
  <img src="docs/screenshots/extension-sidepanel.webp" width="330" alt="FlashFetcher side panel: task list with status filters">
  <img src="docs/screenshots/extension-options.webp" width="520" alt="FlashFetcher extension options: port, token, save directory, connection test OK">
</p>
<p align="center"><sub>Chrome / Edge extension (loaded unpacked): popup, side panel, options.</sub></p>

## Features

- **Multi-connection transfers.** With the default `auto` performance profile aria2 runs with `--split=16 --max-connection-per-server=64 --min-split-size=4M`: a task is split into up to 16 segments of at least 4 MB, with at most 64 connections to one host. The 64 ceiling comes from the bundled aria2 fork; with stock aria2 (cap 16) the adapter falls back to 16. A task can override this through the operator-RPC `createTask` field `connections` (1–128, clamped to `maxConnectionPerServer`); the MCP `download` tool does not take that field.
- **Evidence-based routing.** Before a task starts the engine probes the candidate routes (direct, plus proxy candidates discovered from the environment) and records the decision in the task view (`route`, `slow`). An explicit per-task `proxy` always wins.
- **Verification and resume policy.** Artifact identity (digest, then strong ETag, then size only) decides whether a partial file may resume. Pass `sha256` and the engine verifies the result with `aria2 --checksum`, reporting `verified: "sha256"`.
- **Replayable task events.** An explicit 8-state task model and a cursor + epoch event log on `GET /rpc/events`, so clients reconnect without gaps and resync after a restart.
- **Boring failure surface.** 12 closed error codes plus exit codes. A same-name conflict fails with `dest exists: <name>` instead of silently renaming your file.
- **Local-first, thin clients.** The engine binds loopback and requires a bearer token. The MCP server and the extension hold no download logic. No Electron runtime is needed to run the engine (`pnpm install` still installs Electron-related dev dependencies).

## Quickstart

- **Node.js 22.22.2+ or 24.15+** and pnpm (`corepack enable` picks up the pinned version); `pnpm install` downloads the pinned aria2 engine.
- **Rust toolchain (`cargo`)** once: the first `pnpm run serve` builds the finalize sidecar automatically (about 20 s); without `cargo` it stops and prints what to install and run.
- **Tested on** Windows 11 + Node 24 + pnpm. macOS and Linux are untested.

**1. Clone and install**
```bash
git clone https://github.com/zyplanet/FlashFetcher-MCP.git
cd FlashFetcher-MCP
pnpm install
```

**2. Start the engine**
```bash
pnpm run serve
```

It prints the four-line banner shown above and listens on `http://127.0.0.1:8080`. Defaults: data dir `~/.flashfetcher`, save dir `~/Downloads` (the only allowed root until you set `MOTRIX_ALLOWED_SAVE_DIRS`), port `8080`. The generated token is in `<dataDir>/operator-token`.

**3. Connect an MCP client**
```json
{
  "mcpServers": {
    "flashfetcher": {
      "command": "node",
      "args": ["/absolute/path/to/FlashFetcher-MCP/packages/mcp-server/index.js"],
      "env": { "FLASHFETCHER_URL": "http://127.0.0.1:8080", "FLASHFETCHER_TOKEN": "paste-the-operator-token-here" }
    }
  }
}
```

`FLASHFETCHER_TOKEN` is the token from step 2; if you set `MOTRIX_DATA_DIR` in the client env instead, the MCP server reads `operator-token` on its own.

**4. Ask**
> Download `https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct/resolve/main/model.safetensors` to `~/Downloads` and tell me when it is done.

Health check, restricted-network installs and running the engine without the wrapper: [Troubleshooting](#troubleshooting).

## Benchmarks

**Question:** on a link where a single connection is throttled, how much faster is a multi-connection transfer than `curl` through the *same* proxy?

- One Windows 11 host, one local HTTP proxy, files from Hugging Face LFS (`model.safetensors`).
- Two arms on the same proxy: `curl -L -x <proxy>` (single connection) and a FlashFetcher task created with the same `proxy`.
- 3 rounds per arm, interleaved; fresh server process, data dir and save dir per FlashFetcher run; `curl` cap 1800 s.
- Median of completed rounds; every completed file matched the official Hugging Face LFS SHA-256.

| File | Size | `curl` via proxy | FlashFetcher via proxy | Speedup |
| --- | --- | --- | --- | --- |
| `sentence-transformers/all-MiniLM-L6-v2` `model.safetensors` | 90.9 MB | 47.0 s · 1.93 MB/s | 20.4 s · 4.46 MB/s | **2.31×** |
| `BAAI/bge-base-en-v1.5` `model.safetensors` | 438.0 MB | 162.6 s · 2.69 MB/s | 37.3 s · 11.73 MB/s | **4.36×** |
| `Qwen/Qwen2.5-0.5B-Instruct` `model.safetensors` | 988.1 MB | 404.5 s · 2.44 MB/s | 51.8 s · 19.08 MB/s | **7.81×** |

The 988 MB `curl` arm completed 2 of 3 rounds (one was cut off by the server); the median is over the completed rounds, and FlashFetcher beat every single `curl` round (6.8×–8.9×).

**What this says, and what it does not**

- Direct downloads of `huggingface.co` failed on that host (0 bytes in every round, both arms), so only the proxy arm is a comparison.
- It is **not a universal multiplier**: on GitHub archives (23–141 MB) through the same proxy the two arms landed within 0.79×–1.09×. Multi-connection helps where the path throttles per connection; it does not create bandwidth.
- The numbers describe one machine, one link and one proxy. Re-measure on your own link before quoting a factor.

<details>
<summary>Reproduce it</summary>

| File | Size (bytes) | SHA-256 (Hugging Face LFS) |
| --- | --- | --- |
| `sentence-transformers/all-MiniLM-L6-v2` `model.safetensors` | 90,868,376 | `53aa51172d142c89d9012cce15ae4d6cc0ca6895895114379cacb4fab128d9db` |
| `BAAI/bge-base-en-v1.5` `model.safetensors` | 437,955,512 | `c7c1988aae201f80cf91a5dbbd5866409503b89dcaba877ca6dba7dd0a5167d7` |
| `Qwen/Qwen2.5-0.5B-Instruct` `model.safetensors` | 988,097,824 | `fdf756fa7fcbe7404d5c60e26bff1a0c8b8aa1f72ced49e7dd0210fe288fb7fe` |

Baseline arm, single connection through your proxy, then compare the digest:

```bash
curl -L -x http://127.0.0.1:<port> -o /tmp/m.bin \
  https://huggingface.co/BAAI/bge-base-en-v1.5/resolve/main/model.safetensors
sha256sum /tmp/m.bin
```

FlashFetcher arm: call the MCP `download` tool with the same URL, `proxy: "http://127.0.0.1:<port>"`, the `sha256` from the table, and `save_dir: "/tmp"`. The returned task view carries `bytes_total` and `created_at` / `finished_at`, which give the same bytes-over-wall-time figure as `curl`.

</details>

## MCP tools

| Tool | Arguments | Returns |
| --- | --- | --- |
| `download` | `url` (required), `save_dir`, `filename`, `sha256`, `proxy`, `wait` (default `true`), `timeout_s` (default `120`, max `600`) | task view; with `wait: true` it returns once the task is terminal or `timeout_s` elapses |
| `get_download` | `task_id` | task view |
| `list_downloads` | `status` (comma-separated subset of the 8 states), `limit` (1–200, default `20`) | `{ tasks, total }`, newest first |
| `pause_download` | `task_id` | `{ ok: true, task_id }` |
| `resume_download` | `task_id` | `{ ok: true, task_id }`; resumes a `paused` task, or retries a `failed` HTTP task from its retained partial (`server_error` message starts with `TASK_NOT_RETRYABLE:` when there is nothing to retry from) |
| `cancel_download` | `task_id` | `{ ok: true, task_id }` |
| `engine_status` | none | `{ ok, status, engine, epoch }` from `/healthz` |

The 18 fields of the task view (status values, the 12 error codes, exit codes, `verified`, `identity_strength`) are documented in [packages/mcp-server/README.md](packages/mcp-server/README.md#task-view).

**Notes for agents**

- `wait: true` is bounded by `timeout_s`; on timeout the tool returns the current task view. Call `get_download` to keep waiting instead of resubmitting.
- `save_dir` must be absolute and inside the server's allowed roots; omit it to use the server default.
- A same-name file in the target directory is not overwritten or renamed: the task ends `failed` with `dest exists:`.
- `resume_download` on a `failed` HTTP task retries it: the engine continues from downloaded bytes when it retains the continuation context, otherwise it re-adds the task; a task with nothing to retry from returns `server_error` whose message starts with `TASK_NOT_RETRYABLE:`.
- A failed HTTP task with retained continuation context keeps its `<name>.motrix` partial on disk for that retry; explicit task removal with files deletes it. Retention is bounded: partials expire 7 days after the failure, and when more remain the oldest are dropped to stay within 20 files / 2 GiB total (the single most recent failure is never dropped by the budget; older ones still expire first). The sweep runs at engine startup, hourly, and after each retained failure; dropped tasks stay in history and report `TASK_NOT_RETRYABLE` on resume. Deployment overrides (unset = defaults): `FLASHFETCHER_FAILED_PARTIAL_TTL_HOURS` (168), `FLASHFETCHER_FAILED_PARTIAL_MAX_FILES` (20), `FLASHFETCHER_FAILED_PARTIAL_MAX_BYTES` (2147483648).
- Errors set `isError: true` with `{"error": <code>, "message": …}`; `<code>` is one of `server_unreachable`, `unauthorized`, `not_found`, `invalid_arguments`, `server_error`. When the engine rejects a command with a machine error enum (for example `TASK_NOT_RETRYABLE`), the MCP message starts with `TASK_NOT_RETRYABLE:` and the enum itself is not added to this list.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | HTTP/WebSocket port |
| `MOTRIX_DATA_DIR` | `~/.flashfetcher` (via `serve`) | Data dir: database, settings, `operator-token`, logs |
| `MOTRIX_OPERATOR_TOKEN` | generated into `<dataDir>/operator-token` | Control-plane bearer token |
| `MOTRIX_DEFAULT_SAVE_DIR` | `~/Downloads` (via `serve`) | Save dir when a task omits `save_dir` |
| `MOTRIX_ALLOWED_SAVE_DIRS` | unset: only the default save dir | Allowed save roots, split by the OS path delimiter |
| `MOTRIX_EXTRA_DIR` | `<repo>/extra` (set by `serve`; without the wrapper the tsx entry resolves `<repo>/src/extra`) | Where `aria2.conf` and the fetched engine live |
| `MOTRIX_ARIA2_BIN` | `<MOTRIX_EXTRA_DIR>/<platform>/<arch>/aria2c[.exe]` | Explicit aria2 binary |
| `LOG_LEVEL` | `info` | Log level |

MCP client variables (`FLASHFETCHER_URL`, `FLASHFETCHER_PORT`, `FLASHFETCHER_TOKEN`, `MOTRIX_DATA_DIR`) are listed in [packages/mcp-server/README.md](packages/mcp-server/README.md#configuration).

## Chrome / Edge extension

`packages/chrome-extension/` is a Manifest V3 extension. There is no build step and no store listing; load it unpacked:

1. Start the engine (see Quickstart) and note the port, `8080` by default.
2. Open `chrome://extensions` (or `edge://extensions`), enable Developer mode, choose **Load unpacked**, and select `packages/chrome-extension/`.
3. In **Options**, enter the port, the operator token and an absolute save directory, then click **Test connection**. It should report `OK · engine ready · epoch <id> · 端口 <port>`.
4. Use the popup to submit a URL, and the side panel to watch tasks, pause / resume / cancel them and open details.

The extension only talks to `http://127.0.0.1/*` and `http://localhost/*`, sends the token as a bearer credential (never in a URL), and stops reconnecting on `401`.

## Lineage & naming

FlashFetcher is a fork of **Motrix Turbo 2.7.2** (MIT, upstream [agalwood/Motrix](https://github.com/agalwood/Motrix)). This fork adds the headless server, the browser extension and the MCP server; the desktop shell and the download core come from Motrix. Some identifiers keep the upstream names on purpose, because they belong to the on-disk and packaging contract inherited from Motrix:

- npm package name `motrix-turbo`, Electron `productName` `Motrix`, app id `app.motrix.native` (in `package.json` and `electron-builder.json`);
- the desktop data directory `Motrix`, and the server fallback data directory `motrix-turbo-server` when `MOTRIX_DATA_DIR` is unset;
- the `MOTRIX_*` environment variable prefix.

Renaming them would break the inherited native-host / bridge paths and existing Motrix installs. `pnpm run serve` sidesteps the question for new users: its defaults are `~/.flashfetcher` and `~/Downloads`, so a fresh setup never touches an existing Motrix profile.

## Status & limitations

- **Platforms:** tested on Windows 11 + Node 24 + pnpm only. macOS and Linux are untested.
- **Extension:** loaded unpacked only; not published to any store.
- **Security model:** loopback only, one operator token, no TLS, no multi-tenant isolation.
- **Desktop shell:** the inherited Electron app is kept as upstream; this release only added a unit-tested event envelope to it, not a re-verified desktop build.
- **aria2:** the engine binary is GPL-2.0-or-later with the OpenSSL exception; redistributing a build that bundles it means complying with that license too.
- **Task list:** `list_downloads` slices server-side results to `limit` (max 200); the server has no pagination yet.

## Development

```bash
pnpm install
pnpm run build:finalize-fs           # Rust sidecar, ~20 s; pnpm run serve does this on first start
pnpm run serve                       # headless engine, see Quickstart
pnpm lint                            # biome check .
pnpm exec tsc --noEmit               # type check
pnpm test                            # vitest run (first run downloads the builtin plugins)
node packages/mcp-server/smoke.mjs   # MCP smoke: temp engine + stdio client round-trip
```

## Troubleshooting

Health check:

```bash
curl http://127.0.0.1:8080/healthz
# {"ok":true,"status":"ready","engine":{"state":"ready","failureReason":null},"epoch":"…"}
```

`pnpm install` cannot reach GitHub (it fetches the aria2 engine from there):

```bash
HTTPS_PROXY=http://127.0.0.1:<port> NODE_USE_ENV_PROXY=1 pnpm install
# or skip the fetch and run it later:
MOTRIX_SKIP_ENGINE_FETCH=1 pnpm install && pnpm fetch:engine
```

Missing `cargo` on the first `pnpm run serve`: install a Rust toolchain (https://rustup.rs), then run `pnpm run build:finalize-fs` and `pnpm run serve` again.

Running the engine without the `serve` wrapper (the wrapper fills defaults, builds the sidecar if missing and prints the banner):

```bash
pnpm run build:finalize-fs
MOTRIX_DATA_DIR="$HOME/.flashfetcher" \
MOTRIX_DEFAULT_SAVE_DIR="$HOME/Downloads" \
MOTRIX_EXTRA_DIR="$PWD/extra" \
node --import tsx src/server/index.ts
```

## License

[MIT](./LICENSE): use, modify, redistribute and sell it, keeping only the copyright and permission notice. FlashFetcher is built on [Motrix](https://github.com/agalwood/Motrix) (MIT, Copyright 2018-present Dr_rOot). The aria2 engine is fetched at install time and is licensed under GPL-2.0-or-later with the OpenSSL exception; its text ships in [`THIRD_PARTY_LICENSES/`](./THIRD_PARTY_LICENSES/) with the notices for other components ([`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)).

## Acknowledgements

- [Motrix](https://github.com/agalwood/Motrix) and its contributors: the core, desktop shell, protocol and packaging this project builds on.
- [aria2](https://github.com/aria2/aria2): the download engine, and every upstream dependency listed in `THIRD_PARTY_NOTICES.md`.
