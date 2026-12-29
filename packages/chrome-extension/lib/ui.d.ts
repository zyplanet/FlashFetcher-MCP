// Hand-written declarations for TS-side tests importing lib/ui.js.
export const UI_STATES: readonly string[]
export const STATE_META: Record<
  string,
  {
    label: string
    token: string
    actions: readonly string[]
    spinner: boolean
    bar: string
  }
>
export const ERROR_COPY: Record<string, { title: string; hint: string }>
export const COMMAND_ERROR_COPY: Record<string, string>
export const DONE_BADGES: Record<string, unknown>
export const FILTERS: Record<string, string | null>
export const FILTER_KEYS: readonly string[]
export const FILTER_LABELS: Record<string, string>
export function stateMeta(status: string): {
  label: string
  token: string
  actions: readonly string[]
  spinner: boolean
  bar: string
}
export function failedText(error: string | null | undefined): {
  title: string
  hint: string
}
export function hasRetainedPartial(
  task: Record<string, unknown> | null | undefined
): boolean
export function retainedNote(
  task: Record<string, unknown> | null | undefined
): string | null
export function commandErrorToast(
  err: unknown
): { text: string; tone: string; title: string } | null
export function formatBytes(n: number | null | undefined): string
export function formatBytesPair(task: Record<string, unknown>): string
export function taskTitle(task: Record<string, unknown>): string
export function progressOf(task: Record<string, unknown>): {
  indeterminate: boolean
  pct: number | null
  text: string
}
