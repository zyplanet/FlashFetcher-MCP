import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { migrate } from '.'
import { v1 } from './v1'
import { v2 } from './v2'
import { v3 } from './v3'
import { v4 } from './v4'
import { v5 } from './v5'
import { v6 } from './v6'
import { v7 } from './v7'
import { v8 } from './v8'
import { v9 } from './v9'
import { v10 } from './v10'
import { v11 } from './v11'
import { STATUS_CHECK_VALUES, v12 } from './v12'
import { V14_TASK_SCHEMA_OBJECTS } from './v14'

const STATUSES = [
  'queued',
  'downloading',
  'paused',
  'completed',
  'error',
  'removed',
] as const

function createV11(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`CREATE TABLE schema_version (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )`)
  for (const migration of [v1, v2, v3, v4, v5, v6, v7, v8, v9, v10, v11]) {
    migration.up(db)
    db.prepare('INSERT INTO schema_version VALUES (?, 1)').run(
      migration.version
    )
  }
  return db
}

function seedV11(db: Database.Database): void {
  const insertTask = db.prepare(`INSERT INTO tasks
    (motrix_id, name, task_type, created_at, updated_at, final_path,
      agg_status, finished_at, save_dir)
    VALUES (?, ?, 'http', 1000, 2000, '/dl/' || ?, ?, 3000, '/dl')`)
  const insertInstance = db.prepare(`INSERT INTO task_instances
    (instance_id, motrix_id, gid, phase, status, disk_path, created_at, updated_at)
    VALUES (?, ?, ?, 'http_download', ?, '/dl/x.motrix', 1000, 2000)`)
  const insertFile = db.prepare(`INSERT INTO task_files
    (motrix_id, file_index, path, size, selected) VALUES (?, 0, 'x', 10, 1)`)
  for (const [i, status] of STATUSES.entries()) {
    const id = `t-${status}`
    insertTask.run(id, `name-${i}`, id, status)
    insertInstance.run(`inst-${status}`, id, `gid-${status}`, status)
    insertFile.run(id)
  }
  // Rows in the other children referencing `tasks` — v12 must not
  // cascade-delete them while the parent is dropped/rebuilt.
  db.prepare(`INSERT INTO media_selections (id, task_id, selection_json)
    VALUES ('sel-1', 't-queued', '{}')`).run()
  db.prepare(`INSERT INTO media_subtitle_files
    (task_id, path, file_id, size, sha256)
    VALUES ('t-queued', '/dl/s.srt', 'f1', 3, 'aa')`).run()
  db.prepare(`INSERT INTO plugin_finalize_journals
    (plan_id, task_id, phase, plan_json, source_identity_json, created_at, updated_at)
    VALUES ('plan-1', 't-downloading', 'prepared', '{}', '{}', 1, 1)`).run()
  db.prepare(`INSERT INTO task_tracker_state (motrix_id, state)
    VALUES ('t-paused', '{}')`).run()
}

describe('schema migration v12 (canceled status CHECK)', () => {
  it('fresh DB converges on the latest schema_version (>= 12) with canceled in both CHECKs', () => {
    const db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    migrate(db)

    expect(
      db.prepare('SELECT MAX(version) AS v FROM schema_version').get()
    ).toEqual({ v: 14 })
    const sql = db
      .prepare(
        `SELECT name, sql FROM sqlite_master
         WHERE type = 'table' AND name IN ('tasks', 'task_instances')`
      )
      .all() as Array<{ name: string; sql: string }>
    expect(sql).toHaveLength(2)
    for (const table of sql) {
      expect(table.sql).toContain("'canceled'")
    }
    for (const canonical of V14_TASK_SCHEMA_OBJECTS) {
      const actual = db
        .prepare('SELECT sql FROM sqlite_master WHERE name = ?')
        .get(canonical.name) as { sql: string } | undefined
      expect(actual?.sql.replace(/\s+/g, ' ').trim()).toBe(
        canonical.sql.replace(/\s+/g, ' ').trim()
      )
    }
    // index set recreated
    const indexes = (
      db
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'index' AND tbl_name IN ('tasks', 'task_instances')
             AND sql IS NOT NULL ORDER BY name`
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name)
    expect(indexes).toEqual([
      'idx_task_instances_gid',
      'idx_task_instances_motrix_id',
      'idx_task_instances_phase_status',
      'idx_task_instances_uri_hash',
      'idx_tasks_info_hash',
      'idx_tasks_status_created',
    ])

    // new status accepted in both tables, unknown status still rejected
    db.prepare(
      `INSERT INTO tasks (motrix_id, name, task_type, created_at, updated_at,
        agg_status, finished_at) VALUES ('c1', 'c', 'http', 1, 1, 'canceled', 2)`
    ).run()
    db.prepare(
      `INSERT INTO task_instances (instance_id, motrix_id, gid, phase, status,
        created_at, updated_at)
       VALUES ('i1', 'c1', 'g1', 'http_download', 'canceled', 1, 1)`
    ).run()
    expect(() =>
      db
        .prepare(
          `INSERT INTO tasks (motrix_id, name, task_type, created_at, updated_at,
            agg_status) VALUES ('bad', 'b', 'http', 1, 1, 'nope')`
        )
        .run()
    ).toThrow(/CHECK/i)
    expect(db.pragma('foreign_key_check')).toEqual([])
    expect(() => migrate(db)).not.toThrow()
    db.close()
  })

  it('upgrades a v11 DB: rows in tasks and all referencing children are preserved', () => {
    const db = createV11()
    seedV11(db)
    db.pragma('foreign_keys = ON')
    const before = Object.fromEntries(
      [
        'tasks',
        'task_instances',
        'task_files',
        'media_selections',
        'media_subtitle_files',
        'plugin_finalize_journals',
        'task_tracker_state',
      ].map((table) => [
        table,
        (
          db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
            n: number
          }
        ).n,
      ])
    )

    migrate(db)

    expect(
      db.prepare('SELECT MAX(version) AS v FROM schema_version').get()
    ).toEqual({ v: 14 })
    const after = Object.fromEntries(
      Object.keys(before).map((table) => [
        table,
        (
          db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
            n: number
          }
        ).n,
      ])
    )
    expect(after).toEqual(before)
    expect(after.tasks).toBe(STATUSES.length)
    expect(after.task_instances).toBe(STATUSES.length)
    expect(
      db
        .prepare(`SELECT motrix_id, agg_status FROM tasks ORDER BY motrix_id`)
        .all()
    ).toEqual(
      [...STATUSES]
        .sort()
        .map((status) => ({ motrix_id: `t-${status}`, agg_status: status }))
    )
    const sql = db
      .prepare(
        `SELECT sql FROM sqlite_master
         WHERE type = 'table' AND name IN ('tasks', 'task_instances')`
      )
      .all() as Array<{ sql: string }>
    expect(sql).toHaveLength(2)
    for (const table of sql) expect(table.sql).toContain("'canceled'")
    expect(db.pragma('foreign_key_check')).toEqual([])
    // the `tasks` trigger dropped with the old table is recreated
    const triggers = db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'trigger' AND tbl_name = 'tasks'`
      )
      .all() as Array<{ name: string }>
    expect(triggers.map((t) => t.name)).toEqual([
      'legacy_import_delete_tombstone',
    ])

    // widened CHECK accepts the new status after upgrade
    db.prepare(
      `INSERT INTO tasks (motrix_id, name, task_type, created_at, updated_at,
        agg_status) VALUES ('new-canceled', 'n', 'http', 1, 1, 'canceled')`
    ).run()
    db.prepare(
      `INSERT INTO task_instances (instance_id, motrix_id, gid, phase, status,
        created_at, updated_at)
       VALUES ('i-new', 'new-canceled', 'g-new', 'http_download', 'canceled', 1, 1)`
    ).run()
    expect(() => migrate(db)).not.toThrow()
    db.close()
  })

  it('writes its own schema_version row inside the migration transaction (runner skips it)', () => {
    const db = createV11()
    db.pragma('foreign_keys = ON')
    // v12.up must be self-sufficient: called directly (as the runner does for
    // withoutTransaction migrations, without any schema_version INSERT after).
    v12.up(db)
    expect(
      db.prepare('SELECT MAX(version) AS v FROM schema_version').get()
    ).toEqual({ v: 12 })
    db.close()
  })

  it('keeps the 11-value check list in sync', () => {
    expect(STATUS_CHECK_VALUES.split(',')).toHaveLength(11)
    expect(STATUS_CHECK_VALUES).toContain("'canceled'")
  })
})
