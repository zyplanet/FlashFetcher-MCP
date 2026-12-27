import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ERROR_COPY,
  STATE_META,
} from '../../packages/chrome-extension/lib/ui.js'
import { DL_STATUSES, toDlTaskView } from '../../src/shared/lib/dl-task-view'

const EXT = path.resolve(process.cwd(), 'packages/chrome-extension')

function read(rel: string): string {
  return readFileSync(path.join(EXT, rel), 'utf8')
}

function allJs(): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.js')) {
        out.push({
          file: path.relative(EXT, full),
          text: readFileSync(full, 'utf8'),
        })
      }
    }
  }
  walk(EXT)
  return out
}

const DL_ERROR_KEYS = [
  'unknown',
  'not_found',
  'unauthorized',
  'network_error',
  'timeout',
  'disk_full',
  'file_write_error',
  'path_too_long',
  'checksum_mismatch',
  'too_many_redirects',
  'server_error',
  'bt_metadata_failed',
]

describe('extension static contract', () => {
  it('ERROR_COPY keys == the 12 DlErrorCode values; STATE_META keys == DL_STATUSES', () => {
    expect(Object.keys(ERROR_COPY).sort()).toEqual([...DL_ERROR_KEYS].sort())
    expect(Object.keys(STATE_META)).toEqual([...DL_STATUSES])
    expect(STATE_META.paused.actions).toEqual(['resume', 'cancel'])
  })

  it('the 18-key dl view is stable for the extension', () => {
    const keys = Object.keys(
      toDlTaskView({
        id: 't',
        status: 'queued',
        uris: [],
        finalPath: '',
        finalName: '',
        totalBytes: 0,
        downloadedBytes: 0,
        errorCode: null,
        errorMessage: null,
        createdAt: 1,
        finishedAt: null,
      } as never)
    )
    expect(keys).toHaveLength(18)
  })

  it('no EventSource anywhere; exactly one `new WebSocket(` with the bearer subprotocol', () => {
    const js = allJs()
    for (const { file, text } of js) {
      expect(text.includes('EventSource'), `${file} mentions EventSource`).toBe(
        false
      )
    }
    const wsUses = js.flatMap(({ file, text }) =>
      text.includes('new WebSocket') ? [{ file, text }] : []
    )
    expect(wsUses).toHaveLength(1)
    expect(wsUses[0].file.replace(/\\/g, '/')).toBe('lib/ws.js')
    expect(wsUses[0].text).toContain(
      "new WebSocketImpl(buildUrl(), ['bearer.' + token])"
    )
    // token never in a URL/query
    expect(wsUses[0].text).toContain(
      "return base + '?last_event_id=' + encodeURIComponent(cursor)"
    )
  })

  it('manifest keeps permissions storage+sidePanel and loopback host_permissions without ports', () => {
    const manifest = JSON.parse(read('manifest.json')) as {
      permissions: string[]
      host_permissions: string[]
    }
    expect(manifest.permissions).toEqual(['storage', 'sidePanel'])
    expect(manifest.host_permissions).toEqual([
      'http://127.0.0.1/*',
      'http://localhost/*',
    ])
  })

  it('409-era conflict UI and fields are gone from popup/sidepanel sources', () => {
    for (const file of [
      'popup.js',
      'popup.html',
      'sidepanel.js',
      'lib/store.js',
      'lib/api.js',
    ]) {
      const text = read(file)
      for (const banned of [
        'conflict-box',
        'conflict-overwrite',
        'overwrite-input',
        'rename-input',
        'dest_conflict',
        'bumpTasksRev',
        'dl_tasks_rev',
      ]) {
        expect(text.includes(banned), `${file} still mentions ${banned}`).toBe(
          false
        )
      }
    }
  })

  it('copy renders the token path as <dataDir>/operator-token (separator never dropped)', () => {
    for (const file of [
      'popup.js',
      'sidepanel.js',
      'options.html',
      'options.js',
      'README.md',
    ]) {
      const text = read(file).replaceAll('&lt;', '<').replaceAll('&gt;', '>')
      expect(
        text.includes('<dataDir>operator-token'),
        `${file} drops the path separator`
      ).toBe(false)
      expect(
        text.includes('<dataDir>\\operator-token'),
        `${file} uses a backslash instead of /`
      ).toBe(false)
      expect(
        text.includes('<dataDir>/operator-token'),
        `${file} no longer mentions <dataDir>/operator-token`
      ).toBe(true)
    }
  })
})
