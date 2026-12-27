import { describe, expect, it } from 'vitest'
import {
  DL_STATUSES as JS_STATUSES,
  toDlErrorCode as jsToDlErrorCode,
  toDlExitCode as jsToDlExitCode,
  toDlStatus as jsToDlStatus,
  toDlTaskView as jsToDlTaskView,
} from '../../../packages/chrome-extension/lib/dl-view.js'
import fixture from './__fixtures__/dl-view-parity.json'
import {
  DL_STATUSES,
  toDlErrorCode,
  toDlExitCode,
  toDlStatus,
  toDlTaskView,
} from './dl-task-view'

/**
 * Cross-language parity. The fixture is the
 * single source of truth — TS === JS === expected for every row.
 */
describe('dl-view cross-language parity (TS vs packages/chrome-extension/lib/dl-view.js)', () => {
  it('status pairs: 11 TaskStatus × 4 routePhase = 44 rows', () => {
    expect(fixture.statusPairs).toHaveLength(44)
    for (const row of fixture.statusPairs) {
      const ts = toDlStatus({
        status: row.status as never,
        routePhase: row.routePhase as never,
      })
      const js = jsToDlStatus({
        status: row.status,
        routePhase: row.routePhase,
      })
      expect(ts, `${row.status}/${row.routePhase} TS`).toBe(row.expected)
      expect(js, `${row.status}/${row.routePhase} JS`).toBe(row.expected)
    }
  })

  it('error codes: 14 DownloadErrorCode + null/bogus/empty', () => {
    expect(fixture.errorCodes.length).toBeGreaterThanOrEqual(16)
    for (const row of fixture.errorCodes) {
      const ts = toDlErrorCode(row.code as never)
      const js = jsToDlErrorCode(row.code)
      expect(ts, `${String(row.code)} TS`).toBe(row.expected)
      expect(js, `${String(row.code)} JS`).toBe(row.expected)
    }
  })

  it('exit codes: 8 dl statuses', () => {
    expect(fixture.exitCodes).toHaveLength(8)
    for (const row of fixture.exitCodes) {
      expect(toDlExitCode(row.status as never)).toBe(row.expected)
      expect(jsToDlExitCode(row.status as never)).toBe(row.expected)
    }
  })

  it('views: 18-key projection matches for every sample task', () => {
    expect(fixture.views.length).toBeGreaterThanOrEqual(3)
    for (const row of fixture.views) {
      const ts = toDlTaskView(row.task as never)
      const js = jsToDlTaskView(row.task as Record<string, unknown>)
      expect(ts, `${row.task.id} TS`).toEqual(row.expected)
      expect(js, `${row.task.id} JS`).toEqual(row.expected)
      expect(Object.keys(js)).toHaveLength(18)
    }
    expect([...JS_STATUSES]).toEqual([...DL_STATUSES])
  })
})
