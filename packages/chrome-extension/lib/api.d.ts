// Hand-written declarations for TS-side tests importing lib/api.js.
export const DEFAULT_PORT: number
export const DEFAULT_TIMEOUT_MS: number
export const CREATE_TASK_TIMEOUT_MS: number
export const ALL_STATUSES: readonly string[]
export const TERMINAL_STATUSES: readonly string[]
export const CHANNELS: Record<string, string>
export const FILTER_CSV: Record<string, string | null>
export const FILTER_LABELS: Record<string, string>
export const FILTER_KEYS: readonly string[]
export const TOKEN_PATTERN: RegExp
export const MAX_ERROR_ISSUES: number
export const MAX_ISSUE_MESSAGE_LENGTH: number
export const MAX_TOAST_TEXT_LENGTH: number
export const SERVER_ERROR_TOAST_FALLBACK: string
export const VALIDATION_ERROR_PREFIX: string
export const REJECTED_ERROR_PREFIX: string
export const MACHINE_CODE_PATTERN: RegExp

export interface ApiIssue {
  path: string
  message: string
}
export interface ApiErrorInfo {
  kind?: string
  status?: number
  code?: string | null
  detail?: string
  issues?: readonly Partial<ApiIssue>[]
}
export interface DescribedError {
  kind: string
  message: string
  status: number
  code: string | null
  detail: string
  issues: ApiIssue[]
}

export class ApiError extends Error {
  kind: string
  status: number
  code: string | null
  detail: string
  issues: ApiIssue[]
  constructor(message?: string, info?: ApiErrorInfo)
}

export function statusCsvFor(filter: string): string | null
export function filterStatuses(filter: string): string[] | null
export function isFilterKey(filter: string): boolean
export function isTerminal(status: string): boolean
export function normalizePort(value: unknown): number
export function isValidTokenShape(token: unknown): boolean
export function normalizeIssues(value: unknown): ApiIssue[]
export function formatIssue(issue: unknown): string
export function readableErrorText(err: unknown): string
export function formatErrorBrief(err: unknown, fallback?: string): string
export function formatErrorDetail(err: unknown): string
export function formatServerErrorToast(err: unknown): {
  text: string
  title: string
  fullText: string
}
export function formatServerErrorForm(err: unknown): string
export function describeError(err: unknown): DescribedError
export function createApi(options?: Record<string, unknown>): {
  baseUrl(): string
  wsBaseUrl(): string
  health(): Promise<unknown>
  listTasks(params?: Record<string, unknown>): Promise<unknown[]>
  getTask(id: string): Promise<unknown>
  submitTask(req: Record<string, unknown>): Promise<unknown>
  pauseTask(id: string): Promise<unknown>
  resumeTask(id: string): Promise<unknown>
  cancelTask(id: string): Promise<unknown>
  testConnection(): Promise<unknown>
}
