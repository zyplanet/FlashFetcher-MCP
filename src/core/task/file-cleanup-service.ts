import { type DownloadTask, TaskType } from '@shared/types/task'
import { hasRetainedHttpRequestContext } from '@shared/types/task-actions'
import { isTempPath } from './paths'

export function isPartialDirectDownload(
  diskPath: string,
  taskType: TaskType
): boolean {
  return (
    (taskType === TaskType.Http || taskType === TaskType.Ftp) &&
    isTempPath(diskPath)
  )
}

export interface FsRemover {
  removePathRecursive(absPath: string): Promise<void>
}

export interface FileCleanupService {
  cleanup(
    diskPath: string,
    taskType: TaskType,
    singleFileBtOutput?: boolean
  ): Promise<void>
}

/**
 * Best-effort removal of a failed direct task's
 * partial output — delegates to the existing `cleanup`, which already removes
 * both `<name>.motrix` and `<name>.motrix.aria2`. Never touches the final
 * (renamed) name, so a file that reached finalPath survives.
 *
 * A task whose engine HTTP continuation context was retained keeps its partial
 * output + control file: Retry / resume_download hands it back to the engine
 * (`aria2.retryHttpDownloadV1`), which continues from those bytes. Deleting
 * them here would silently restart a multi-hundred-MB transfer from zero.
 * Explicit removal (with deleteWithFiles) stays the cleanup owner.
 */
export async function cleanupFailedDirectOutput(
  task: DownloadTask,
  cleanup: Pick<FileCleanupService, 'cleanup'>
): Promise<void> {
  if (hasRetainedHttpRequestContext(task)) return
  await cleanup.cleanup(task.diskPath, task.type)
}

export class FileCleanupServiceImpl implements FileCleanupService {
  constructor(private readonly fs: FsRemover) {}

  async cleanup(
    diskPath: string,
    taskType: TaskType,
    singleFileBtOutput = false
  ): Promise<void> {
    // Remove the data file or container directory
    await this.fs.removePathRecursive(diskPath)

    // For HTTP/FTP tasks that still have a .motrix suffix,
    // also remove the aria2 sidecar sitting next to it.
    // Direct single-file BT has an adjacent control file too.
    // BT container directories keep their sidecars inside and are
    // gone via recursive removal.
    if (singleFileBtOutput || isPartialDirectDownload(diskPath, taskType)) {
      await this.fs.removePathRecursive(`${diskPath}.aria2`)
    }
  }
}
