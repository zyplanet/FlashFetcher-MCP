import type { AppErrorIssue } from '@shared/errors'

/** Upper bounds keep a large invalid payload's diagnostics small on the wire. */
export const MAX_APP_ERROR_ISSUES = 10
export const MAX_APP_ERROR_ISSUE_MESSAGE_LENGTH = 200

interface SchemaIssue {
  path: readonly PropertyKey[]
  message: string
}

/** Project zod issues onto the wire-safe `{ path, message }` shape. */
export function schemaIssuesToAppErrorIssues(
  issues: readonly SchemaIssue[]
): AppErrorIssue[] {
  return issues.slice(0, MAX_APP_ERROR_ISSUES).map((issue) => {
    const message =
      issue.message.length > MAX_APP_ERROR_ISSUE_MESSAGE_LENGTH
        ? `${issue.message.slice(0, MAX_APP_ERROR_ISSUE_MESSAGE_LENGTH - 1)}…`
        : issue.message
    return {
      path: issue.path.length > 0 ? issue.path.map(String).join('.') : '(root)',
      message,
    }
  })
}
