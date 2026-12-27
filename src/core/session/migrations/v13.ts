import type Database from 'better-sqlite3'
import { CANONICAL_TASK_INDEX_OBJECTS, type SchemaObjectDefinition } from './v1'
import {
  taskInstancesTableSql,
  tasksTableSql,
  V12_TASK_SCHEMA_OBJECTS,
} from './v12'

/**
 * v13 — dl columns: seven ADD COLUMN
 * statements on `tasks`, no rebuild, no withoutTransaction. The CHECK
 * constraints of `tasks` are untouched.
 */
export const V13_TASK_COLUMNS: readonly { name: string; definition: string }[] =
  [
    { name: 'identity_strength', definition: "TEXT NOT NULL DEFAULT 'none'" },
    { name: 'sha256_expected', definition: 'TEXT' },
    { name: 'verified', definition: "TEXT NOT NULL DEFAULT 'none'" },
    {
      name: 'slow',
      definition: 'INTEGER NOT NULL DEFAULT 0 CHECK (slow IN (0, 1))',
    },
    {
      name: 'range_ignored',
      definition: 'INTEGER NOT NULL DEFAULT 0 CHECK (range_ignored IN (0, 1))',
    },
    { name: 'route', definition: 'TEXT' },
    { name: 'route_phase', definition: 'TEXT' },
  ]

function v13TasksSql(): string {
  const base = tasksTableSql('"tasks"')
  const extra = V13_TASK_COLUMNS.map(
    (column) => `        ${column.name} ${column.definition}`
  ).join(',\n')
  // SQLite appends ALTER TABLE ADD COLUMN definitions as `, <def>` right
  // before the closing paren, leaving the original trailing whitespace intact
  // ("save_dir TEXT , identity_strength ..."). Mirror that so the canonical
  // comparison passes.
  return base.replace(/\n\s*\)\s*$/, ` ,\n${extra})`)
}

const TASK_FILES_OBJECT = V12_TASK_SCHEMA_OBJECTS.find(
  (object) => object.name === 'task_files'
) as SchemaObjectDefinition

export const V13_TASK_SCHEMA_OBJECTS: SchemaObjectDefinition[] = [
  { name: 'tasks', sql: v13TasksSql() },
  {
    name: 'task_instances',
    sql: taskInstancesTableSql('"task_instances"', '"tasks"'),
  },
  TASK_FILES_OBJECT,
  ...CANONICAL_TASK_INDEX_OBJECTS,
]

export const v13 = {
  version: 13,
  up(db: Database.Database): void {
    for (const column of V13_TASK_COLUMNS) {
      db.exec(
        `ALTER TABLE "tasks" ADD COLUMN ${column.name} ${column.definition}`
      )
    }
  },
}
