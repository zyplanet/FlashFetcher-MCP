# FlashFetcher Chrome / Edge extension

A Manifest V3 companion extension for the FlashFetcher local download engine. It
talks to the engine's operator RPC (`/rpc/query/*`, `/rpc/command/*`, `/healthz`
and the `/rpc/events` WebSocket stream). There is no build step.

## Install (unpacked)

1. Start the engine server (`pnpm run serve` from the repository root) and note
   its HTTP port (default `8080`).
2. Open `chrome://extensions` (or `edge://extensions`), enable Developer mode,
   choose **Load unpacked**, and select this directory
   (`packages/chrome-extension/`, where `manifest.json` lives).
3. Open the extension **Options**: enter the port, the operator token (the
   content of `<dataDir>/operator-token`; allowed characters
   `A-Za-z0-9._~-`), and an absolute save directory (required). Click **Test
   connection** — it should show the engine state and the current epoch.

The extension only contacts `http://127.0.0.1/*` and `http://localhost/*`, sends
the token as a bearer credential (never in a URL), and stops reconnecting when
the engine answers `401`.

## Layout

- `manifest.json` — MV3; `permissions: storage, sidePanel`;
  `host_permissions: http://127.0.0.1/*, http://localhost/*`.
- `background.js` — side-panel toggle and message forwarding (no network).
- `popup.html` / `popup.js` — quick submit and recent tasks.
- `sidepanel.html` / `sidepanel.js` — task list, detail drawer, event log.
- `options.html` / `options.js` — port, token, save directory and the
  three-state connection test.
- `lib/api.js` — operator RPC client (bearer header, token never in a URL).
- `lib/ws.js` — `/rpc/events` WebSocket client (`Sec-WebSocket-Protocol:
  bearer.<token>`, cursor only in `?last_event_id=`; probes `GET /healthz` and
  `query:listTasks` before connecting, stops reconnecting on `401`; backoff
  1/2/4/8 s ±20%).
- `lib/dl-view.js` (+ `.d.ts`) — the 8-state / 12-error-code / `exit_code` /
  18-key task view, same semantics as the TypeScript source in
  `src/shared/lib/dl-task-view.ts` (parity is enforced against the shared
  fixture `src/shared/lib/__fixtures__/dl-view-parity.json`; see tests below).
- `lib/store.js` — local task table (18-key view), epoch/cursor cache, 80 ms
  task-event coalescing, 2 s progress polling, 1 s detail polling, 60 s safety
  reconcile.
- `lib/ui.js` — status copy (`STATE_META`), the 12 `ERROR_COPY` entries,
  `COMMAND_ERROR_COPY` (keyed by engine command error code, e.g.
  `TASK_NOT_RETRYABLE`) and `hasRetainedPartial(task)` (`failed` +
  `bytes_payload > 0`; drives the retry button and the static partial bar).
- Engine command errors (`/rpc/command/*` 500 bodies) are
  `{"error": <sentence>, "code": <AppError.code>, "issues"?: [...]}`; `lib/api.js`
  puts the machine enum in `ApiError.code` and the sentence in
  `ApiError.detail`/`message`.

Behaviour notes:

- A same-name conflict is not resolved by the extension: the engine ends that
  task as `failed` (`error_code='unknown'`,
  `error_message='dest exists: <name>'`).
- `saveDir` is required — the operator API has no default download directory to
  query.
- UI copy is currently Chinese.

## Tests

```bash
pnpm exec vitest run src/shared/lib/dl-task-view.parity.test.ts \
  src/shared/lib/extension-ws.test.ts tests/extension/static.test.ts
```
