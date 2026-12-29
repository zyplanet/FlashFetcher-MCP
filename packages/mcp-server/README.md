# flashfetcher-mcp

A zero-dependency MCP (Model Context Protocol) stdio server for the FlashFetcher
local download engine. It forwards tool calls to the engine's operator RPC —
it holds no download logic of its own.

- Node.js 22 or newer, no npm dependencies.
- Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout (no `Content-Length`
  framing). Only protocol messages are written to stdout; diagnostics go to
  stderr.
- Methods: `initialize`, `notifications/initialized`, `ping`, `tools/list`,
  `tools/call`.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `FLASHFETCHER_URL` | `http://127.0.0.1:8080` | Engine base URL. Must be `http://` on a loopback host (`127.0.0.1`, `localhost`, `::1`). |
| `FLASHFETCHER_PORT` | `8080` | Port shorthand used when `FLASHFETCHER_URL` is unset. |
| `FLASHFETCHER_TOKEN` | read from `<dataDir>/operator-token` | Operator bearer token (`[A-Za-z0-9._~-]{1,512}`). |
| `MOTRIX_DATA_DIR` | `~/.flashfetcher` | Data dir used to locate `operator-token`. |

The token is sent as `Authorization: Bearer <token>` and never appears in a URL,
a log line or an error message.

## Tools

| Tool | Arguments | Returns |
| --- | --- | --- |
| `download` | `url` (required), `save_dir`, `filename`, `sha256`, `proxy`, `wait` (default `true`), `timeout_s` (default `120`, max `600`) | a task view; with `wait: true` it returns once the task reaches a terminal state or `timeout_s` elapses |
| `get_download` | `task_id` (required) | a task view |
| `list_downloads` | `status` (comma-separated subset of the 8 states), `limit` (1–200, default `20`) | `{ tasks, total }`, newest first |
| `pause_download` | `task_id` (required) | `{ ok: true, task_id }` |
| `resume_download` | `task_id` (required) | `{ ok: true, task_id }`; resumes a `paused` task or retries a `failed` HTTP task from its retained partial (fails with `server_error` whose message starts with `TASK_NOT_RETRYABLE:` when there is nothing to retry from) |
| `cancel_download` | `task_id` (required) | `{ ok: true, task_id }` |
| `engine_status` | — | `{ ok, status, engine, epoch }` from `/healthz`, or `{ ok: false, status: "unreachable" }` |

Successful results are JSON text content. Errors set `isError: true` with
`{"error": <code>, "message": …}` where `<code>` is one of `server_unreachable`,
`unauthorized`, `not_found`, `invalid_arguments`, `server_error`. Engine command
errors (`/rpc/command/*`) carry a machine enum in their HTTP body's `code`
field (e.g. `TASK_NOT_RETRYABLE`); the MCP server folds it into the message
prefix above instead of extending the 5-value enum.

Notes for callers:

- `resume_download` on a `failed` HTTP task retries it: the engine continues
  from the bytes it already downloaded when it still retains the HTTP
  continuation context, otherwise it re-adds the task. A failed task that
  cannot be retried (no retained context) returns `server_error` whose message
  starts with `TASK_NOT_RETRYABLE:`. `paused` tasks keep their normal unpause
  semantics.
- A failed HTTP task with retained continuation context keeps its
  `<name>.motrix` partial on disk instead of deleting it, so a retry does not
  restart from zero. Explicit task removal with files is what deletes it.
  Retention is bounded: partials expire 7 days after the failure, and the
  oldest are dropped to stay within 20 files / 2 GiB total (the single most recent
  failure is never dropped by the budget). The engine sweeps at startup, hourly, and after each
  retained failure; a dropped task stays in history and its next resume
  returns `TASK_NOT_RETRYABLE`. Deployment overrides (unset = defaults):
  `FLASHFETCHER_FAILED_PARTIAL_TTL_HOURS` (168),
  `FLASHFETCHER_FAILED_PARTIAL_MAX_FILES` (20),
  `FLASHFETCHER_FAILED_PARTIAL_MAX_BYTES` (2147483648).

## Task view

`download`, `get_download` and each entry of `list_downloads` return the same
18-field object. It is a pure projection of the engine's task row.

| Field | Type | Meaning |
| --- | --- | --- |
| `task_id` | string | Task id (UUID) used by `get_download`, `pause_download`, `resume_download`, `cancel_download`. |
| `status` | string | One of `created`, `resolving`, `probing`, `running`, `paused`, `done`, `failed`, `canceled`. |
| `url` | string | Source URI (first URI of the task). |
| `dest` | string | Final absolute path of the downloaded file (empty until known). |
| `filename` | string | Final file name (basename of `dest`). |
| `bytes_total` | integer | Expected total size in bytes (0 when unknown). |
| `bytes_payload` | integer | Bytes downloaded so far (equals `bytes_total` when `done`). |
| `error_code` | string \| null | Closed set when `failed`: `unknown`, `not_found`, `unauthorized`, `network_error`, `timeout`, `disk_full`, `file_write_error`, `path_too_long`, `checksum_mismatch`, `too_many_redirects`, `server_error`, `bt_metadata_failed`. `null` otherwise. |
| `error_message` | string \| null | Human-readable failure detail, or `null`. |
| `exit_code` | integer | Normalised outcome: `0` done, `3` failed, `6` canceled, `1` anything still in progress. |
| `route` | string \| null | Routing transport id once routed: `direct` or `proxy:<host>:<port>`; `null` before routing. (`user_proxy` is a `RouteEvent` reason and `bridge` is a task source, not values of this field.) |
| `slow` | boolean | `true` when the engine judged the route slow. |
| `verified` | string | `sha256` (checked against `sha256_expected`), `size_only` (size matched, no digest check) or `none`. |
| `range_ignored` | boolean | `true` when the source ignored HTTP Range requests, so the transfer could not be resumed or split. |
| `identity_strength` | string | Resource-identity confidence used for resume decisions: `digest`, `strong_etag`, `size_only` or `none`. |
| `sha256_expected` | string \| null | The `sha256` argument the task was created with, or `null`. |
| `created_at` | integer | Creation time, milliseconds since the Unix epoch. |
| `finished_at` | integer \| null | Terminal-state time in milliseconds, or `null` while in progress. |

Example (`download` with `wait: true` on a 1 MiB local source that ignored
Range requests, so `range_ignored` is `true` here; `dest` is the temporary
smoke-test path with the user name masked):

```json
{
  "task_id": "01a2b739-c5f3-7704-b6d2-4c7c623fad25",
  "status": "done",
  "url": "http://127.0.0.1:64426/payload.bin",
  "dest": "C:\\Users\\<you>\\AppData\\Local\\Temp\\flashfetcher-smoke-4hk44e\\downloads\\smoke.bin",
  "filename": "smoke.bin",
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
  "created_at": 1798370346483,
  "finished_at": 1798370346564
}
```

## Run

```bash
# 1. start the engine (from the repository root)
pnpm run serve

# 2. point an MCP client at this package
node packages/mcp-server/index.js
```

Example client configuration:

```json
{
  "mcpServers": {
    "flashfetcher": {
      "command": "node",
      "args": ["/absolute/path/to/FlashFetcher-MCP/packages/mcp-server/index.js"],
      "env": {
        "FLASHFETCHER_URL": "http://127.0.0.1:8080",
        "FLASHFETCHER_TOKEN": "paste-the-operator-token-here"
      }
    }
  }
}
```

## Smoke test

```bash
node packages/mcp-server/smoke.mjs
```

Starts a temporary engine (free port, temporary data/save dirs, test token),
drives this server over stdio (`initialize` → `tools/list` → `download` →
`list_downloads` → `engine_status` → two error cases) and exits 0 on success.
