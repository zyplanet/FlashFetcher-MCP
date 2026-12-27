import type Database from 'better-sqlite3'
import { CANONICAL_TASK_INDEX_OBJECTS, type SchemaObjectDefinition } from './v1'
import { taskInstancesTableSql } from './v12'
import { V13_TASK_SCHEMA_OBJECTS } from './v13'

/**
 * v14 — persist the full ArtifactIdentity
 * snapshot `{size, digest, strongEtag, lastModified}` as JSON so a resume can
 * compare all four fields (size-only comparison missed etag-only changes).
 * One ADD COLUMN, no rebuild, no withoutTransaction.
 */
export const V14_IDENTITY_SNAPSHOT_COLUMN = {
  name: 'identity_snapshot',
  definition: 'TEXT',
} as const

function v14TasksSql(): string {
  const v13Tasks = V13_TASK_SCHEMA_OBJECTS.find(
    (object) => object.name === 'tasks'
  ) as SchemaObjectDefinition
  // SQLite appends ADD COLUMN definitions as `, <def>` before the closing
  // paren; v13's canonical text already ends with `route_phase TEXT)`.
  return v13Tasks.sql.replace(
    /\)$/,
    `, ${V14_IDENTITY_SNAPSHOT_COLUMN.name} ${V14_IDENTITY_SNAPSHOT_COLUMN.definition})`
  )
}

const TASK_FILES_OBJECT = V13_TASK_SCHEMA_OBJECTS.find(
  (object) => object.name === 'task_files'
) as SchemaObjectDefinition

export const V14_TASK_SCHEMA_OBJECTS: SchemaObjectDefinition[] = [
  { name: 'tasks', sql: v14TasksSql() },
  {
    name: 'task_instances',
    sql: taskInstancesTableSql('"task_instances"', '"tasks"'),
  },
  TASK_FILES_OBJECT,
  ...CANONICAL_TASK_INDEX_OBJECTS,
]

export const v14 = {
  version: 14,
  up(db: Database.Database): void {
    db.exec(
      `ALTER TABLE "tasks" ADD COLUMN ${V14_IDENTITY_SNAPSHOT_COLUMN.name} ${V14_IDENTITY_SNAPSHOT_COLUMN.definition}`
    )
  },
}
