import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { migrate } from './index'
import { V13_TASK_COLUMNS } from './v13'
import { V14_TASK_SCHEMA_OBJECTS } from './v14'

function freshDb(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  migrate(db)
  return db
}

/** Fresh DB rolled back to the exact v12 shape (7 columns dropped, version 12). */
function downgradedV12(): Database.Database {
  const db = freshDb()
  for (const column of [...V13_TASK_COLUMNS].reverse()) {
    db.exec(`ALTER TABLE "tasks" DROP COLUMN ${column.name}`)
  }
  db.exec('ALTER TABLE "tasks" DROP COLUMN identity_snapshot')
  db.prepare('DELETE FROM schema_version WHERE version >= 13').run()
  db.prepare(
    `INSERT INTO tasks (motrix_id, name, kind, task_type, created_at, updated_at)
     VALUES ('row-v12', 'n', 'direct', 'http', 1, 1)`
  ).run()
  return db
}

describe('schema migration v13 (dl columns)', () => {
  it('fresh DB converges on version 13 with all seven columns and defaults', () => {
    const db = freshDb()
    expect(
      db.prepare('SELECT MAX(version) AS v FROM schema_version').get()
    ).toEqual({ v: 14 })

    const columns = db.prepare('PRAGMA table_info(tasks)').all() as Array<{
      name: string
      dflt_value: string | null
    }>
    const names = columns.map((c) => c.name)
    for (const column of V13_TASK_COLUMNS) {
      expect(names).toContain(column.name)
    }
    const defaults = Object.fromEntries(
      columns.map((c) => [c.name, c.dflt_value])
    )
    expect(defaults.identity_strength).toBe("'none'")
    expect(defaults.verified).toBe("'none'")
    expect(defaults.slow).toBe('0')
    expect(defaults.range_ignored).toBe('0')

    // Canonical objects (tables + task_files + indexes) match verbatim.
    for (const canonical of V14_TASK_SCHEMA_OBJECTS) {
      const actual = db
        .prepare('SELECT sql FROM sqlite_master WHERE name = ?')
        .get(canonical.name) as { sql: string } | undefined
      expect(actual?.sql.replace(/\s+/g, ' ').trim()).toBe(
        canonical.sql.replace(/\s+/g, ' ').trim()
      )
    }

    // Defaults apply to an ordinary insert; the CHECKs reject invalid flags.
    db.prepare(
      `INSERT INTO tasks (motrix_id, name, kind, task_type, created_at, updated_at)
       VALUES ('t1', 'n', 'direct', 'http', 1, 1)`
    ).run()
    const row = db
      .prepare(
        `SELECT identity_strength, sha256_expected, verified, slow,
                range_ignored, route, route_phase FROM tasks WHERE motrix_id = 't1'`
      )
      .get() as Record<string, unknown>
    expect(row).toEqual({
      identity_strength: 'none',
      sha256_expected: null,
      verified: 'none',
      slow: 0,
      range_ignored: 0,
      route: null,
      route_phase: null,
    })
    expect(() =>
      db.prepare(`UPDATE tasks SET slow = 2 WHERE motrix_id = 't1'`).run()
    ).toThrow(/CHECK/)
    db.close()
  })

  it('upgrades a v12 DB: existing rows kept, new columns default, values accepted', () => {
    const db = downgradedV12()
    expect(
      db.prepare('SELECT MAX(version) AS v FROM schema_version').get()
    ).toEqual({ v: 12 })

    migrate(db)

    expect(
      db.prepare('SELECT MAX(version) AS v FROM schema_version').get()
    ).toEqual({ v: 14 })
    const row = db
      .prepare(
        `SELECT identity_strength, sha256_expected, verified, slow,
                range_ignored, route, route_phase, name
         FROM tasks WHERE motrix_id = 'row-v12'`
      )
      .get() as Record<string, unknown>
    expect(row).toEqual({
      identity_strength: 'none',
      sha256_expected: null,
      verified: 'none',
      slow: 0,
      range_ignored: 0,
      route: null,
      route_phase: null,
      name: 'n',
    })

    // The widened values are writable after upgrade.
    db.prepare(
      `UPDATE tasks SET identity_strength = 'strong_etag', verified = 'sha256',
         slow = 1, range_ignored = 1, route = 'direct', route_phase = 'routed',
         sha256_expected = ?
       WHERE motrix_id = 'row-v12'`
    ).run('a'.repeat(64))
    const updated = db
      .prepare(
        `SELECT identity_strength, verified, slow, route, route_phase
         FROM tasks WHERE motrix_id = 'row-v12'`
      )
      .get() as Record<string, unknown>
    expect(updated).toEqual({
      identity_strength: 'strong_etag',
      verified: 'sha256',
      slow: 1,
      route: 'direct',
      route_phase: 'routed',
    })
    db.close()
  })
})
