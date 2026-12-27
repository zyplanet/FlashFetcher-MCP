import { describe, expect, it } from 'vitest'
import {
  DL_STATUSES as MCP_STATUSES,
  toDlErrorCode as mcpToDlErrorCode,
  toDlExitCode as mcpToDlExitCode,
  toDlStatus as mcpToDlStatus,
  toDlTaskView as mcpToDlTaskView,
  withDlTaskDefaults as mcpWithDlTaskDefaults,
} from '../../packages/mcp-server/lib/dl-view.js'
import fixture from '../../src/shared/lib/__fixtures__/dl-view-parity.json'
import {
  DL_STATUSES,
  toDlErrorCode,
  toDlExitCode,
  toDlStatus,
  toDlTaskView,
  withDlTaskDefaults,
} from '../../src/shared/lib/dl-task-view'

/**
 * Cross-language parity: the fixture is the single source of truth —
 * TypeScript source === packages/mcp-server/lib/dl-view.js === expected for
 * every row. The MCP server projects wire tasks through withDlTaskDefaults +
 * toDlTaskView, so both copies are compared on that pipeline as well.
 */
describe('dl-view cross-language parity (TS vs packages/mcp-server/lib/dl-view.js)', () => {
  it('status pairs: 11 TaskStatus × 4 routePhase = 44 rows', () => {
    expect(fixture.statusPairs).toHaveLength(44)
    for (const row of fixture.statusPairs) {
      const ts = toDlStatus({
        status: row.status as never,
        routePhase: row.routePhase as never,
      })
      const mcp = mcpToDlStatus({
        status: row.status,
        routePhase: row.routePhase,
      })
      expect(ts, `${row.status}/${row.routePhase} TS`).toBe(row.expected)
      expect(mcp, `${row.status}/${row.routePhase} MCP`).toBe(row.expected)
    }
  })

  it('error codes: 14 DownloadErrorCode + null/bogus/empty', () => {
    expect(fixture.errorCodes.length).toBeGreaterThanOrEqual(16)
    for (const row of fixture.errorCodes) {
      const ts = toDlErrorCode(row.code as never)
      const mcp = mcpToDlErrorCode(row.code)
      expect(ts, `${String(row.code)} TS`).toBe(row.expected)
      expect(mcp, `${String(row.code)} MCP`).toBe(row.expected)
    }
  })

  it('exit codes: 8 dl statuses', () => {
    expect(fixture.exitCodes).toHaveLength(8)
    for (const row of fixture.exitCodes) {
      expect(toDlExitCode(row.status as never)).toBe(row.expected)
      expect(mcpToDlExitCode(row.status as never)).toBe(row.expected)
    }
  })

  it('views: 18-key projection matches for every sample task', () => {
    expect(fixture.views.length).toBeGreaterThanOrEqual(3)
    for (const row of fixture.views) {
      const ts = toDlTaskView(row.task as never)
      const mcp = mcpToDlTaskView(row.task as Record<string, unknown>)
      expect(ts, `${row.task.id} TS`).toEqual(row.expected)
      expect(mcp, `${row.task.id} MCP`).toEqual(row.expected)
      expect(Object.keys(mcp)).toHaveLength(18)
    }
    expect([...MCP_STATUSES]).toEqual([...DL_STATUSES])
  })

  it('withDlTaskDefaults + toDlTaskView matches TS for every sample task', () => {
    for (const row of fixture.views) {
      const ts = toDlTaskView(withDlTaskDefaults(row.task as never))
      const mcp = mcpToDlTaskView(
        mcpWithDlTaskDefaults(row.task as Record<string, unknown>)
      )
      expect(ts, `${row.task.id} TS defaulted`).toEqual(row.expected)
      expect(mcp, `${row.task.id} MCP defaulted`).toEqual(row.expected)
      expect(mcp, `${row.task.id} TS === MCP`).toEqual(ts)
    }
  })

  it('withDlTaskDefaults fills every missing dl field even on a bare task', () => {
    const bare = { id: 'bare', status: 'queued', uris: [], createdAt: 1 }
    const ts = withDlTaskDefaults(bare as never) as Record<string, unknown>
    const mcp = mcpWithDlTaskDefaults(bare) as Record<string, unknown>
    for (const key of [
      'identityStrength',
      'sha256Expected',
      'verified',
      'slow',
      'rangeIgnored',
      'route',
      'routePhase',
    ]) {
      expect(mcp[key], key).toEqual(ts[key])
    }
  })
})
