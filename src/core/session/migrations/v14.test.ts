import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { migrate } from './index'
import { V14_TASK_SCHEMA_OBJECTS } from './v14'

function freshDb(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  migrate(db)
  return db
}

/** Fresh DB rolled back to the exact v13 shape (column dropped, version 13). */
function downgradedV13(): Database.Database {
  const db = freshDb()
  db.exec('ALTER TABLE "tasks" DROP COLUMN identity_snapshot')
  db.prepare('DELETE FROM schema_version WHERE version >= 14').run()
  db.prepare(
    `INSERT INTO tasks (motrix_id, name, kind, task_type, created_at, updated_at)
     VALUES ('row-v13', 'n', 'direct', 'http', 1, 1)`
  ).run()
  return db
}

describe('schema migration v14 (identity_snapshot)', () => {
  it('fresh DB converges on version 14 with identity_snapshot NULL default and canonical objects', () => {
    const db = freshDb()
    expect(
      db.prepare('SELECT MAX(version) AS v FROM schema_version').get()
    ).toEqual({ v: 14 })

    const columns = db.prepare('PRAGMA table_info(tasks)').all() as Array<{
      name: string
      dflt_value: string | null
    }>
    const snapshot = columns.find((c) => c.name === 'identity_snapshot')
    expect(snapshot).toBeDefined()
    expect(snapshot?.dflt_value).toBeNull()

    for (const canonical of V14_TASK_SCHEMA_OBJECTS) {
      const actual = db
        .prepare('SELECT sql FROM sqlite_master WHERE name = ?')
        .get(canonical.name) as { sql: string } | undefined
      expect(actual?.sql.replace(/\s+/g, ' ').trim()).toBe(
        canonical.sql.replace(/\s+/g, ' ').trim()
      )
    }
    db.close()
  })

  it('upgrades a v13 DB: rows kept, snapshot defaults NULL, JSON values round-trip', () => {
    const db = downgradedV13()
    expect(
      db.prepare('SELECT MAX(version) AS v FROM schema_version').get()
    ).toEqual({ v: 13 })

    migrate(db)

    expect(
      db.prepare('SELECT MAX(version) AS v FROM schema_version').get()
    ).toEqual({ v: 14 })
    const row = db
      .prepare('SELECT name, identity_snapshot FROM tasks WHERE motrix_id = ?')
      .get('row-v13') as { name: string; identity_snapshot: string | null }
    expect(row).toEqual({ name: 'n', identity_snapshot: null })

    const snapshot = JSON.stringify({
      size: 512 * 1024,
      digest: null,
      strongEtag: '"v1"',
      lastModified: null,
    })
    db.prepare(
      'UPDATE tasks SET identity_snapshot = ? WHERE motrix_id = ?'
    ).run(snapshot, 'row-v13')
    const stored = db
      .prepare('SELECT identity_snapshot FROM tasks WHERE motrix_id = ?')
      .get('row-v13') as { identity_snapshot: string }
    expect(JSON.parse(stored.identity_snapshot)).toEqual({
      size: 512 * 1024,
      digest: null,
      strongEtag: '"v1"',
      lastModified: null,
    })

    // Re-running the runner is a no-op (idempotent version guard).
    expect(() => migrate(db)).not.toThrow()
    db.close()
  })
})
