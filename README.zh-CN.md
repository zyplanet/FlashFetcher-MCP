# FlashFetcher

**给 AI agent 用的本地快速下载引擎：MCP 进，校验过的文件出。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.22.2-3c873a)
![MCP](https://img.shields.io/badge/MCP-stdio-6b4fbb)

[English](./README.md) | 简体中文

FlashFetcher 是一个本地下载引擎加一个零依赖的 MCP stdio 服务。agent 通过 MCP 把 URL 交给它，localhost 上的无界面引擎用 aria2 多连接下载、校验，然后返回一个本地路径，状态与错误用固定的枚举表达。

在按连接限速的链路上，它下载 90–988 MB 的模型文件比走**同一个代理**的 `curl` 快 **2.3×–7.8×**，且每个文件都与上游 SHA-256 一致（见 [测速](#测速)）。Chrome / Edge 扩展可以把浏览器下载放进同一个队列。

## 看它跑起来

```text
$ pnpm run serve
[flashfetcher] data dir      : /home/you/.flashfetcher
[flashfetcher] save dir      : /home/you/Downloads
[flashfetcher] operator token: /home/you/.flashfetcher/operator-token
[flashfetcher] listening on  : http://127.0.0.1:8080
```

然后在任意 MCP 客户端里说：

> **你：** 把 `http://127.0.0.1:18093/demo-1mb.bin` 下载到我的 Downloads 目录（`~/Downloads`），完成后告诉我。

`download` 工具返回一个任务视图。下面是真实输出：1 MiB 本地下载，源服务器不支持 Range（`dest` 缩短为 `~/Downloads`）：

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

`range_ignored: true` 是因为那个测试源忽略了 Range 请求；支持 Range 的源会返回 `false`。

<p align="center">
  <img src="docs/screenshots/extension-popup.webp" width="300" alt="FlashFetcher 扩展 popup：提交 URL，查看已完成任务">
  <img src="docs/screenshots/extension-sidepanel.webp" width="330" alt="FlashFetcher 侧边栏：带状态筛选的任务列表">
  <img src="docs/screenshots/extension-options.webp" width="520" alt="FlashFetcher 扩展设置：端口、token、保存目录、测试连接成功">
</p>
<p align="center"><sub>Chrome / Edge 扩展（unpacked 加载）：popup、侧边栏、设置页。</sub></p>

## 特性

- **多连接传输。** 默认 `auto` 性能档下 aria2 以 `--split=16 --max-connection-per-server=64 --min-split-size=4M` 运行：单个任务最多切 16 段、每段至少 4 MB，对同一 host 最多 64 个连接。64 这个上限来自随仓锁定的 aria2 fork；换上游原版 aria2（上限 16）时适配器会自动降到 16。单任务可用 operator-RPC `createTask` 的 `connections` 字段覆盖（1–128，与服务端 `maxConnectionPerServer` 取小）；MCP 的 `download` 工具没有这个参数。
- **基于证据的选路。** 任务开始前引擎会探测候选线路（直连，以及从环境发现的代理候选），并把决策写进任务视图（`route`、`slow`）。调用方显式传入的 `proxy` 永远优先。
- **校验与续传策略。** 产物身份强度（digest，其次 strong ETag，最后仅 size）决定能否续传。传入 `sha256` 时引擎用 `aria2 --checksum` 校验结果并报告 `verified: "sha256"`。
- **可回放的任务事件。** 显式的 8 状态任务模型，`GET /rpc/events` 提供带游标与 epoch 的事件日志，客户端断线重连不丢帧，服务重启后 resync。
- **可判定的失败面。** 12 个封闭错误码加退出码。同名冲突以 `dest exists: <name>` 失败，不会悄悄改名。
- **本地优先、客户端很薄。** 引擎只绑回环地址并要求 Bearer token；MCP 服务与扩展都不含下载逻辑。运行引擎不需要 Electron 运行时（`pnpm install` 仍会装 Electron 相关开发依赖）。

## 快速开始

- **Node.js 22.22.2+ 或 24.15+** 与 pnpm（`corepack enable` 会使用锁定版本）；`pnpm install` 会下载锁定的 aria2 引擎。
- **Rust 工具链（`cargo`）** 只需一次：首次 `pnpm run serve` 会自动构建 finalize sidecar（约 20 s）；没有 `cargo` 时会停下并打印要装什么、要跑什么。
- **已实测**：Windows 11 + Node 24 + pnpm。macOS 与 Linux 未验证。

**1. 克隆并安装**
```bash
git clone https://github.com/zyplanet/FlashFetcher-MCP.git
cd FlashFetcher-MCP
pnpm install
```

**2. 启动引擎**
```bash
pnpm run serve
```

它会打印上面那段四行横幅，并监听 `http://127.0.0.1:8080`。默认值：数据目录 `~/.flashfetcher`，保存目录 `~/Downloads`（未设置 `MOTRIX_ALLOWED_SAVE_DIRS` 前是唯一允许的根），端口 `8080`。自动生成的 token 在 `<dataDir>/operator-token`。

**3. 接入 MCP 客户端**
```json
{
  "mcpServers": {
    "flashfetcher": {
      "command": "node",
      "args": ["/absolute/path/to/FlashFetcher-MCP/packages/mcp-server/index.js"],
      "env": { "FLASHFETCHER_URL": "http://127.0.0.1:8080", "FLASHFETCHER_TOKEN": "粘贴-operator-token" }
    }
  }
}
```

`FLASHFETCHER_TOKEN` 填第 2 步里的 token；如果改在客户端 env 里设 `MOTRIX_DATA_DIR`，MCP 服务会自己去读 `operator-token`。

**4. 开口问**
> 把 `https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct/resolve/main/model.safetensors` 下载到 `~/Downloads`，完成后告诉我。

健康检查、受限网络安装、不用包装脚本直接起引擎：[疑难排查](#疑难排查)。

## 测速

**问题**：在单连接被限速的链路上，多连接传输比走*同一个*代理的 `curl` 快多少？

- 一台 Windows 11 主机、一个本地 HTTP 代理，文件来自 Hugging Face LFS（`model.safetensors`）。
- 同一代理下两组对比：`curl -L -x <proxy>`（单连接）与用同一 `proxy` 创建的 FlashFetcher 任务。
- 每组 3 轮、交错执行；每次 FlashFetcher 运行都用全新 server 进程、数据目录与保存目录；`curl` 上限 1800 s。
- 取完成轮次的中位数；所有完成文件都等于 Hugging Face LFS 官方 SHA-256。

| 文件 | 大小 | `curl` 经代理 | FlashFetcher 经代理 | 提速 |
| --- | --- | --- | --- | --- |
| `sentence-transformers/all-MiniLM-L6-v2` `model.safetensors` | 90.9 MB | 47.0 s · 1.93 MB/s | 20.4 s · 4.46 MB/s | **2.31×** |
| `BAAI/bge-base-en-v1.5` `model.safetensors` | 438.0 MB | 162.6 s · 2.69 MB/s | 37.3 s · 11.73 MB/s | **4.36×** |
| `Qwen/Qwen2.5-0.5B-Instruct` `model.safetensors` | 988.1 MB | 404.5 s · 2.44 MB/s | 51.8 s · 19.08 MB/s | **7.81×** |

988 MB 那组的 `curl` 3 轮完成 2 轮（有一轮被服务端中断）；中位数只取完成轮，且 FlashFetcher 相对任何单个 `curl` 轮次都占优（6.8×–8.9×）。

**能说明什么，不能说明什么**

- 该主机直连 `huggingface.co` 完全不通（两组每轮都是 0 字节），所以只有走代理那一组有可比性。
- **不是普适倍数**：同一代理下下载 GitHub 压缩包（23–141 MB）时两组在 0.79×–1.09× 之间。多连接只在链路按连接限速时有用，不会凭空变出带宽。
- 这些数字只代表一台机器、一条链路、一个代理。引用倍速前请在自己的链路上复测。

<details>
<summary>复现方法</summary>

| 文件 | 大小（字节） | SHA-256（Hugging Face LFS） |
| --- | --- | --- |
| `sentence-transformers/all-MiniLM-L6-v2` `model.safetensors` | 90,868,376 | `53aa51172d142c89d9012cce15ae4d6cc0ca6895895114379cacb4fab128d9db` |
| `BAAI/bge-base-en-v1.5` `model.safetensors` | 437,955,512 | `c7c1988aae201f80cf91a5dbbd5866409503b89dcaba877ca6dba7dd0a5167d7` |
| `Qwen/Qwen2.5-0.5B-Instruct` `model.safetensors` | 988,097,824 | `fdf756fa7fcbe7404d5c60e26bff1a0c8b8aa1f72ced49e7dd0210fe288fb7fe` |

基线组：经你的代理单连接下载，然后比对摘要：

```bash
curl -L -x http://127.0.0.1:<port> -o /tmp/m.bin \
  https://huggingface.co/BAAI/bge-base-en-v1.5/resolve/main/model.safetensors
sha256sum /tmp/m.bin
```

FlashFetcher 组：调用 MCP `download` 工具，传同一个 URL、`proxy: "http://127.0.0.1:<port>"`、上表的 `sha256` 以及 `save_dir: "/tmp"`。返回的任务视图里有 `bytes_total` 与 `created_at` / `finished_at`，可以算出与 `curl` 同口径的「字节数 ÷ 总耗时」。

</details>

## MCP 工具

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `download` | `url`（必填）、`save_dir`、`filename`、`sha256`、`proxy`、`wait`（默认 `true`）、`timeout_s`（默认 `120`，最大 `600`） | 任务视图；`wait: true` 时等到终态或 `timeout_s` 到期 |
| `get_download` | `task_id` | 任务视图 |
| `list_downloads` | `status`（8 个状态的逗号子集）、`limit`（1–200，默认 `20`） | `{ tasks, total }`，最新在前 |
| `pause_download` | `task_id` | `{ ok: true, task_id }` |
| `resume_download` | `task_id` | `{ ok: true, task_id }`；恢复 `paused` 任务，或重试 `failed` 的 HTTP 任务并从保留的断点续传（无可续传内容时返回 `server_error`，message 以 `TASK_NOT_RETRYABLE:` 开头） |
| `cancel_download` | `task_id` | `{ ok: true, task_id }` |
| `engine_status` | 无 | `/healthz` 的 `{ ok, status, engine, epoch }` |

任务视图的 18 个字段（状态取值、12 个错误码、退出码、`verified`、`identity_strength`）见 [packages/mcp-server/README.md](packages/mcp-server/README.md#task-view)。

**给 agent 的注意点**

- `wait: true` 受 `timeout_s` 约束；超时返回当前任务视图，用 `get_download` 继续等，不要重复提交。
- `save_dir` 必须是绝对路径且在服务端允许的根目录内；省略则用服务端默认保存目录。
- 目标目录已有同名文件时不覆盖、不改名：任务以 `failed` 结束，消息含 `dest exists:`。
- `resume_download` 对 `failed` 的 HTTP 任务会重试：引擎保留续传上下文时从已下载字节续传，否则重新提交；无法重试时返回 `server_error`，message 以 `TASK_NOT_RETRYABLE:` 开头。
- 保留续传上下文的失败 HTTP 任务会保留 `<name>.motrix` 部分文件（供重试续传），显式删除任务文件时清理。保留有上限：失败 7 天后过期；超出时按失败时间从旧到新清理，总量控制在 20 个文件 / 2 GiB 以内（仅当前最近的那一次失败不因预算被删，更早的仍按过期/预算淘汰）。清理在引擎启动时、每小时以及每次保留失败后执行；被清理的任务仍留在历史里，再次 resume 返回 `TASK_NOT_RETRYABLE`。可用环境变量覆盖上限（不设即默认）：`FLASHFETCHER_FAILED_PARTIAL_TTL_HOURS`（168）、`FLASHFETCHER_FAILED_PARTIAL_MAX_FILES`（20）、`FLASHFETCHER_FAILED_PARTIAL_MAX_BYTES`（2147483648）。
- 出错时 `isError: true`，内容为 `{"error": <code>, "message": …}`；`<code>` ∈ `server_unreachable`、`unauthorized`、`not_found`、`invalid_arguments`、`server_error`。命令因机器错误码被引擎拒绝（如 `TASK_NOT_RETRYABLE`）时，message 以 `TASK_NOT_RETRYABLE:` 开头，该枚举不加入此列表。

## 配置

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `PORT` | `8080` | HTTP/WebSocket 端口 |
| `MOTRIX_DATA_DIR` | `~/.flashfetcher`（经 `serve`） | 数据目录：数据库、设置、`operator-token`、日志 |
| `MOTRIX_OPERATOR_TOKEN` | 生成到 `<dataDir>/operator-token` | 控制面 Bearer token |
| `MOTRIX_DEFAULT_SAVE_DIR` | `~/Downloads`（经 `serve`） | 任务未给 `save_dir` 时的保存目录 |
| `MOTRIX_ALLOWED_SAVE_DIRS` | 未设：只允许默认保存目录 | 允许的保存根，按系统路径分隔符分隔 |
| `MOTRIX_EXTRA_DIR` | `serve` 设为 `<repo>/extra`；不用包装脚本时 tsx 入口解析为 `<repo>/src/extra` | `aria2.conf` 与已下载引擎所在目录 |
| `MOTRIX_ARIA2_BIN` | `<MOTRIX_EXTRA_DIR>/<platform>/<arch>/aria2c[.exe]` | 显式指定 aria2 二进制 |
| `LOG_LEVEL` | `info` | 日志级别 |

MCP 客户端变量（`FLASHFETCHER_URL`、`FLASHFETCHER_PORT`、`FLASHFETCHER_TOKEN`、`MOTRIX_DATA_DIR`）见 [packages/mcp-server/README.md](packages/mcp-server/README.md#configuration)。

## Chrome / Edge 扩展

`packages/chrome-extension/` 是 Manifest V3 扩展，无需构建、不上架商店，用开发者模式加载：

1. 先启动引擎（见「快速开始」），记下端口（默认 `8080`）。
2. 打开 `chrome://extensions`（或 `edge://extensions`），开启开发者模式，选择**加载已解压的扩展**，选中 `packages/chrome-extension/`。
3. 在**设置**里填端口、operator token 和绝对保存目录，点**测试连接**，应显示 `OK · engine ready · epoch <id> · 端口 <port>`。
4. 用 popup 提交 URL，用侧边栏查看任务、暂停 / 继续 / 取消以及打开详情。

扩展只访问 `http://127.0.0.1/*` 与 `http://localhost/*`，token 只作为 bearer 凭据发送（不进 URL），遇到 `401` 停止自动重连。

## 血统与命名

FlashFetcher 是 **Motrix Turbo 2.7.2**（MIT，上游 [agalwood/Motrix](https://github.com/agalwood/Motrix)）的 fork。本 fork 新增的是无界面引擎服务、浏览器扩展与 MCP 服务；桌面外壳与下载内核来自 Motrix。有些标识刻意保留上游名字，因为它们属于继承自 Motrix 的落盘与打包契约：

- npm 包名 `motrix-turbo`、Electron `productName` `Motrix`、app id `app.motrix.native`（见 `package.json` 与 `electron-builder.json`）；
- 桌面数据目录 `Motrix`，以及未设 `MOTRIX_DATA_DIR` 时引擎服务退回的数据目录 `motrix-turbo-server`；
- 环境变量的 `MOTRIX_*` 前缀。

改名会破坏继承下来的 native-host / bridge 路径与已安装的 Motrix。对新用户，`pnpm run serve` 默认用 `~/.flashfetcher` 与 `~/Downloads`，不会碰已有的 Motrix 配置。

## 状态与限制

- **平台**：只在 Windows 11 + Node 24 + pnpm 上测试过；macOS 与 Linux 未验证。
- **扩展**：只能以 unpacked 加载；未发布到任何商店。
- **安全模型**：只绑回环地址、单个 operator token、无 TLS、无多租户隔离。
- **桌面外壳**：继承的 Electron 应用按上游原样保留；本次发布只给它加了有单元测试的事件信封，没有重新验证过的桌面构建。
- **aria2**：引擎二进制是 GPL-2.0-or-later（带 OpenSSL 例外）；分发的构建若打包了它，同样需要遵守该许可证。
- **任务列表**：`list_downloads` 在服务端结果上按 `limit` 切片（最大 200）；服务端尚无分页。

## 开发

```bash
pnpm install
pnpm run build:finalize-fs           # Rust sidecar，约 20 s；pnpm run serve 首次启动会自动做
pnpm run serve                       # 无界面引擎，见「快速开始」
pnpm lint                            # biome check .
pnpm exec tsc --noEmit               # 类型检查
pnpm test                            # vitest run（首跑会下载内置插件）
node packages/mcp-server/smoke.mjs   # MCP 冒烟：临时引擎 + stdio 客户端往返
```

## 疑难排查

健康检查：

```bash
curl http://127.0.0.1:8080/healthz
# {"ok":true,"status":"ready","engine":{"state":"ready","failureReason":null},"epoch":"…"}
```

`pnpm install` 连不上 GitHub（它会从那里下载 aria2 引擎）：

```bash
HTTPS_PROXY=http://127.0.0.1:<port> NODE_USE_ENV_PROXY=1 pnpm install
# 或者先跳过、之后再下：
MOTRIX_SKIP_ENGINE_FETCH=1 pnpm install && pnpm fetch:engine
```

首次 `pnpm run serve` 提示没有 `cargo`：安装 Rust 工具链（https://rustup.rs），然后跑 `pnpm run build:finalize-fs`，再跑 `pnpm run serve`。

不用 `serve` 包装脚本、直接起引擎（包装脚本只做三件事：补默认值、缺 sidecar 时构建、打印横幅）：

```bash
pnpm run build:finalize-fs
MOTRIX_DATA_DIR="$HOME/.flashfetcher" \
MOTRIX_DEFAULT_SAVE_DIR="$HOME/Downloads" \
MOTRIX_EXTRA_DIR="$PWD/extra" \
node --import tsx src/server/index.ts
```

## 许可证

[MIT](./LICENSE)：可以自由使用、修改、再分发与商用，只需保留版权与许可声明。FlashFetcher 基于 [Motrix](https://github.com/agalwood/Motrix)（MIT，Copyright 2018-present Dr_rOot）。aria2 引擎在安装时下载，采用 GPL-2.0-or-later 加 OpenSSL 例外；其全文在 [`THIRD_PARTY_LICENSES/`](./THIRD_PARTY_LICENSES/)，与其他第三方组件的声明（[`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)）放在一起。

## 致谢

- [Motrix](https://github.com/agalwood/Motrix) 及其贡献者：本项目构建其上的核心、桌面外壳、协议与打包基础。
- [aria2](https://github.com/aria2/aria2)：下载引擎，以及 `THIRD_PARTY_NOTICES.md` 中列出的所有上游依赖。
