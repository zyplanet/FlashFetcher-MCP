import type Database from 'better-sqlite3'
import { CANONICAL_TASK_INDEX_OBJECTS, type SchemaObjectDefinition } from './v1'

/**
 * v12: widen the `agg_status` / `status` CHECK
 * constraints of `tasks` and `task_instances` to admit `'canceled'`.
 *
 * SQLite cannot ALTER a CHECK constraint, so both tables are rebuilt in the
 * v2 style. Column set is the CURRENT (post-v5) shape: `tasks` ends with
 * `save_dir TEXT`, which v2 did not have yet.
 *
 * Unlike v2, eight other child tables keep referencing `tasks`
 * (task_files, task_inspector_activity, task_history_events,
 * task_transfer_samples, task_seeding_activity, task_tracker_state,
 * media_selections, media_subtitle_files). Dropping `tasks` with
 * `foreign_keys = ON` would fire ON DELETE CASCADE and wipe them, so this
 * migration runs OUTSIDE the runner's transaction (`withoutTransaction`) and
 * turns `foreign_keys` OFF for the rebuild window — `PRAGMA foreign_keys` is a
 * no-op inside a transaction. It writes its own `schema_version` row inside
 * that transaction (the runner skips it for `withoutTransaction`).
 * `PRAGMA foreign_key_check` is asserted empty before returning.
 */
export const STATUS_CHECK_VALUES = `'queued','fetching_metadata','metadata_ready',
            'downloading','finalizing',
            'seeding','paused','completed','error','removed','canceled'`

export const TASKS_COLUMNS = [
  'motrix_id',
  'name',
  'kind',
  'task_type',
  'category',
  'priority',
  'tags',
  'created_at',
  'updated_at',
  'final_path',
  'final_name',
  'torrent_meta_path',
  'info_hash',
  'total_bytes',
  'downloaded_bytes',
  'size_when_done',
  'file_count',
  'is_private',
  'trackers',
  'piece_length',
  'agg_status',
  'finished_at',
  'error_message',
  'error_code',
  'error_detail_key',
  'error_detail_params',
  'diagnosis_revision',
  'uploaded_bytes_baseline',
  'source',
  'source_meta',
  'save_dir',
] as const

export const TASK_INSTANCES_COLUMNS = [
  'instance_id',
  'motrix_id',
  'gid',
  'phase',
  'status',
  'progress',
  'total_bytes',
  'downloaded_bytes',
  'uploaded_bytes',
  'disk_path',
  'transition_phase',
  'uris',
  'uri_hash',
  'payload',
  'created_at',
  'updated_at',
] as const

/** `name` is a SQL identifier token (quoted for the canonical object, bare for the rebuild scratch name). */
export function tasksTableSql(name: string): string {
  return `CREATE TABLE ${name} (
        motrix_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'direct'
          CHECK (kind IN ('direct','bt','hls','mux')),
        task_type TEXT NOT NULL
          CHECK (task_type IN ('http','ftp','bt','magnet','metalink')),
        category TEXT,
        priority INTEGER NOT NULL DEFAULT 0
          CHECK (priority BETWEEN -100 AND 100),
        tags TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        final_path TEXT NOT NULL DEFAULT '',
        final_name TEXT NOT NULL DEFAULT '',
        torrent_meta_path TEXT,
        info_hash TEXT,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        downloaded_bytes INTEGER NOT NULL DEFAULT 0,
        size_when_done INTEGER NOT NULL DEFAULT 0,
        file_count INTEGER NOT NULL DEFAULT 0,
        is_private INTEGER NOT NULL DEFAULT 0
          CHECK (is_private IN (0, 1)),
        trackers TEXT NOT NULL DEFAULT '[]',
        piece_length INTEGER NOT NULL DEFAULT 0,
        agg_status TEXT NOT NULL DEFAULT 'queued'
          CHECK (agg_status IN (
            ${STATUS_CHECK_VALUES}
          )),
        finished_at INTEGER,
        error_message TEXT,
        error_code TEXT,
        error_detail_key TEXT,
        error_detail_params TEXT,
        diagnosis_revision INTEGER NOT NULL DEFAULT 0,
        uploaded_bytes_baseline INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'user',
        source_meta TEXT,
        save_dir TEXT
      )`
}

export function taskInstancesTableSql(name: string, parentRef: string): string {
  return `CREATE TABLE ${name} (
        instance_id TEXT PRIMARY KEY,
        motrix_id TEXT NOT NULL,
        gid TEXT UNIQUE,
        phase TEXT NOT NULL
          CHECK (phase IN (
            'http_download',
            'bt_download',
            'magnet_metadata_resolution',
            'hls_segment',
            'hls_subtitle',
            'hls_audio',
            'ffmpeg_mux'
          )),
        status TEXT NOT NULL DEFAULT 'queued'
          CHECK (status IN (
            ${STATUS_CHECK_VALUES}
          )),
        progress INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        downloaded_bytes INTEGER NOT NULL DEFAULT 0,
        uploaded_bytes INTEGER NOT NULL DEFAULT 0,
        disk_path TEXT NOT NULL DEFAULT '',
        transition_phase TEXT NOT NULL DEFAULT 'idle'
          CHECK (transition_phase IN ('idle','renaming','reseeding')),
        uris TEXT NOT NULL DEFAULT '[]',
        uri_hash TEXT,
        payload TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (motrix_id)
          REFERENCES ${parentRef}(motrix_id) ON DELETE CASCADE
      )`
}

/** Canonical objects after v12 (sqlite_master text uses quoted names post-rename). */
export const V12_TASK_SCHEMA_OBJECTS: readonly SchemaObjectDefinition[] = [
  { name: 'tasks', sql: tasksTableSql('"tasks"') },
  {
    name: 'task_instances',
    sql: taskInstancesTableSql('"task_instances"', '"tasks"'),
  },
  {
    name: 'task_files',
    sql: `CREATE TABLE "task_files" (
        motrix_id TEXT NOT NULL,
        file_index INTEGER NOT NULL,
        path TEXT NOT NULL,
        size INTEGER NOT NULL CHECK (size >= 0),
        selected INTEGER NOT NULL DEFAULT 1 CHECK (selected IN (0, 1)),
        PRIMARY KEY (motrix_id, file_index),
        FOREIGN KEY (motrix_id)
          REFERENCES "tasks"(motrix_id) ON DELETE CASCADE
      ) WITHOUT ROWID`,
  },
  ...CANONICAL_TASK_INDEX_OBJECTS,
]

const INDEX_SQL = `
      CREATE INDEX idx_tasks_info_hash
        ON tasks(info_hash) WHERE info_hash IS NOT NULL;
      CREATE INDEX idx_tasks_status_created
        ON tasks(agg_status, created_at DESC);
      CREATE INDEX idx_task_instances_motrix_id
        ON task_instances(motrix_id);
      CREATE INDEX idx_task_instances_gid
        ON task_instances(gid) WHERE gid IS NOT NULL;
      CREATE INDEX idx_task_instances_uri_hash
        ON task_instances(uri_hash) WHERE uri_hash IS NOT NULL;
      CREATE INDEX idx_task_instances_phase_status
        ON task_instances(phase, status);
      CREATE TRIGGER legacy_import_delete_tombstone BEFORE DELETE ON tasks BEGIN
    UPDATE legacy_import_ledger SET state = 'user-deleted' WHERE task_id = OLD.motrix_id;
  END;
`

export const v12 = {
  version: 12,
  withoutTransaction: true,
  up(db: Database.Database): void {
    const tasksCols = TASKS_COLUMNS.join(', ')
    const instCols = TASK_INSTANCES_COLUMNS.join(', ')
    db.pragma('foreign_keys = OFF')
    try {
      db.exec('BEGIN')
      try {
        db.exec(tasksTableSql('tasks_v12new'))
        db.exec(taskInstancesTableSql('task_instances_v12new', 'tasks_v12new'))
        db.exec(
          `INSERT INTO tasks_v12new (${tasksCols}) SELECT ${tasksCols} FROM tasks`
        )
        db.exec(
          `INSERT INTO task_instances_v12new (${instCols}) SELECT ${instCols} FROM task_instances`
        )
        // Drop the child before the parent; FK is OFF so no CASCADE fires and
        // the other referencing tables (task_files, inspector activity, …) keep
        // their rows.
        db.exec('DROP TABLE task_instances')
        db.exec('DROP TABLE tasks')
        db.exec('ALTER TABLE tasks_v12new RENAME TO tasks')
        db.exec('ALTER TABLE task_instances_v12new RENAME TO task_instances')
        db.exec(INDEX_SQL)
        // The schema_version row rides the same transaction as the DDL so a
        // crash can never leave the v12 schema committed under version 11
        // The runner skips its own INSERT for
        // `withoutTransaction` migrations.
        db.prepare(
          'INSERT INTO schema_version (version, applied_at) VALUES (?, ?)'
        ).run(12, Date.now())
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    } finally {
      db.pragma('foreign_keys = ON')
    }
    const violations = db.pragma('foreign_key_check') as unknown[]
    if (violations.length > 0) {
      throw new Error('v12 migration produced foreign-key violations')
    }
  },
}
