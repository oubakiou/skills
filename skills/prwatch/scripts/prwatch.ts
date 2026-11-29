/**
 * 1 つの PR の会話コメント・review・review コメントを gh api で polling し、
 * 指定ロール宛てのメッセージ (行頭が `@<login> <role>`) を検知したら JSON を 1 つ出力して終了する。
 * @example node prwatch.ts --pr https://github.com/OWNER/REPO/pull/123 --role プランナー
 */

import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { setTimeout as sleepMs } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

export type CommentKind = 'issue_comment' | 'review' | 'review_comment'

export interface PrRef {
  number: number
  owner: string
  repo: string
}

export interface PrComment {
  author: string
  authorType: string
  body: string
  createdAt: string
  id: number
  kind: CommentKind
  line: number | null
  path: string | null
  replyToId: number | null
  url: string
}

export interface WatchOptions {
  author: string
  intervalSec: number
  maxConsecutiveErrors: number
  pr: PrRef
  role: string
  since: string
  timeoutSec: number
}

export type GhApi = (endpoint: string) => Promise<string>

export interface WatchDeps {
  gh: GhApi
  now: () => number
  sleep: (ms: number) => Promise<void>
  stderr: (text: string) => void
  stdout: (text: string) => void
}

export interface CliOptions {
  author: string | null
  intervalSec: number
  pr: PrRef
  role: string
  since: string
  timeoutSec: number
}

export const EXIT_MATCHED = 0
export const EXIT_ERROR = 1
export const EXIT_USAGE = 2
export const EXIT_TIMEOUT = 8
export const EXIT_PR_CLOSED = 9

const GITHUB_HOST = 'github.com'
const PER_PAGE = 100
const MAX_PAGES = 50
const MIN_INTERVAL_SEC = 10
const DEFAULT_INTERVAL_SEC = 60
const DEFAULT_MAX_CONSECUTIVE_ERRORS = 5
// 再試行しても結果が変わらない応答。403 / 429 は rate limit の可能性があるので含めない
const FATAL_HTTP_STATUSES = new Set([400, 401, 404, 410, 422])
const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/u
const ROLE_PATTERN = /^[^\s<>=@`]+$/u
const FENCE_OPEN_PATTERN = /^ {0,3}(?<marker>`{3,}|~{3,})/u
const FENCE_CLOSE_PATTERN = /^ {0,3}(?<marker>`{3,}|~{3,})\s*$/u
const INDENTED_CODE_PATTERN = /^(?: {4}|\t)/u
const SENDER_LINE_PATTERN = /^\s*<!--\s*prwatch:msg\s+from=(?<from>[^\s<>=]+)\s*-->\s*$/u
const HTTP_STATUS_PATTERN = /HTTP (?<status>\d{3})/u
const PR_URL_PATTERN =
  /^https:\/\/github\.com\/(?<owner>[^/]+)\/(?<repo>[^/]+)\/pull\/(?<num>\d+)(?:[/?#].*)?$/u
const PR_SHORTHAND_PATTERN = /^(?<owner>[^/\s#]+)\/(?<repo>[^/\s#]+)#(?<num>\d+)$/u

const USAGE = `usage: node prwatch.ts --pr <PR URL | OWNER/REPO#N> --role <role>
  [--author <login>] [--since <ISO 8601>] [--interval <sec>] [--timeout <sec>]`

export class UsageError extends Error {
  public constructor(message: string) {
    super(message)
    this.name = 'UsageError'
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const namedGroup = (pattern: RegExp, text: string, name: string): string | null => {
  const match = pattern.exec(text)
  if (match === null || !match.groups) {
    return null
  }
  const value = match.groups[name]
  if (typeof value !== 'string') {
    return null
  }
  return value
}

const matchPrRef = (input: string): RegExpExecArray | null =>
  PR_SHORTHAND_PATTERN.exec(input) ?? PR_URL_PATTERN.exec(input)

export const parsePrRef = (input: string): PrRef => {
  const match = matchPrRef(input)
  if (match === null || !match.groups) {
    throw new UsageError(`PR の指定が不正です: ${input}`)
  }
  const { num = '', owner = '', repo = '' } = match.groups
  if (!NAME_PATTERN.test(owner) || !NAME_PATTERN.test(repo)) {
    throw new UsageError(`PR の owner / repo 名が不正です: ${input}`)
  }
  const prNumber = Number(num)
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new UsageError(`PR 番号が不正です: ${input}`)
  }
  return { number: prNumber, owner, repo }
}

export const buildTrigger = (author: string, role: string): string => `@${author} ${role}`

interface Fence {
  char: string
  length: number
}

interface ScanState {
  fence: Fence | null
  inComment: boolean
}

const openFence = (line: string): Fence | null => {
  const marker = namedGroup(FENCE_OPEN_PATTERN, line, 'marker')
  if (marker === null) {
    return null
  }
  return { char: marker.charAt(0), length: marker.length }
}

const closesFence = (line: string, fence: Fence): boolean => {
  const marker = namedGroup(FENCE_CLOSE_PATTERN, line, 'marker')
  return marker !== null && marker.startsWith(fence.char) && marker.length >= fence.length
}

const opensComment = (line: string): boolean => {
  const start = line.lastIndexOf('<!--')
  return start !== -1 && !line.includes('-->', start + 4)
}

/** 開いている fence / HTML コメントの中の行なら状態を進めて true を返す */
const consumeHiddenLine = (state: ScanState, line: string): boolean => {
  if (state.fence !== null) {
    if (closesFence(line, state.fence)) {
      state.fence = null
    }
    return true
  }
  if (state.inComment) {
    state.inComment = !line.includes('-->')
    return true
  }
  return false
}

const isVisibleLine = (state: ScanState, line: string): boolean => {
  if (consumeHiddenLine(state, line)) {
    return false
  }
  state.fence = openFence(line)
  if (state.fence !== null) {
    return false
  }
  state.inComment = opensComment(line)
  return !INDENTED_CODE_PATTERN.test(line)
}

/** コードブロック (fence / インデント) と複数行の HTML コメントの外にある行だけを返す */
export const visibleLines = (body: string): string[] => {
  const state: ScanState = { fence: null, inComment: false }
  return body.split(/\r?\n/u).filter((line) => isVisibleLine(state, line))
}

// 日本語 IME で入力した全角スペース (U+3000) や連続空白を半角 1 つと同一視する
const normalizeSpace = (text: string): string => text.replaceAll(/\s+/gu, ' ').trim()

const isAddressLine = (line: string, author: string, role: string): boolean => {
  const [mention = '', name = ''] = normalizeSpace(line).split(' ')
  // login は大文字小文字を区別しないが、ロール名は完全一致で比較する
  return mention.toLowerCase() === `@${author.toLowerCase()}` && name === role
}

/**
 * 行頭 (先頭空白は無視) が `@<author> <role>` で、直後が空白か行末の行があれば true。
 * 引用 (`> `)・コードブロック・HTML コメント内・文中の言及は宛先として扱わない。
 */
export const isAddressedTo = (body: string, author: string, role: string): boolean =>
  visibleLines(body).some((line) => isAddressLine(line, author, role))

/** 空行を除いた最終行が `<!-- prwatch:msg from=<role> -->` ならその role を返す */
export const readSenderRole = (body: string): string | null => {
  const lastLine = body.split(/\r?\n/u).findLast((line) => line.trim() !== '')
  if (typeof lastLine !== 'string') {
    return null
  }
  return namedGroup(SENDER_LINE_PATTERN, lastLine, 'from')
}

export const isNewerThan = (createdAt: string, since: string): boolean =>
  Date.parse(createdAt) > Date.parse(since)

const readString = (record: Record<string, unknown>, key: string): string => {
  const value = record[key]
  if (typeof value === 'string') {
    return value
  }
  return ''
}

const readNumber = (record: Record<string, unknown>, key: string): number | null => {
  const value = record[key]
  if (typeof value === 'number') {
    return value
  }
  return null
}

const readUser = (raw: Record<string, unknown>): Record<string, unknown> => {
  if (isRecord(raw.user)) {
    return raw.user
  }
  return {}
}

const baseComment = (
  raw: Record<string, unknown>,
  id: number,
  createdAt: string
): Omit<PrComment, 'kind'> => {
  const user = readUser(raw)
  return {
    author: readString(user, 'login'),
    authorType: readString(user, 'type'),
    body: readString(raw, 'body'),
    createdAt,
    id,
    line: null,
    path: null,
    replyToId: null,
    url: readString(raw, 'html_url'),
  }
}

export const toIssueComment = (raw: unknown): PrComment | null => {
  if (!isRecord(raw)) {
    return null
  }
  const id = readNumber(raw, 'id')
  const createdAt = readString(raw, 'created_at')
  if (id === null || createdAt === '') {
    return null
  }
  return { ...baseComment(raw, id, createdAt), kind: 'issue_comment' }
}

/** submit 済み review の ID → submitted_at */
export type SubmittedReviews = ReadonlyMap<number, string>

// review の下書きで作ったコメントの created_at は下書き時刻なので、所属 review の submit 時刻で判定する。
// 所属 review が submit されていなければ (PENDING) 対象外にする。
const reviewCommentTime = (
  raw: Record<string, unknown>,
  submittedReviews: SubmittedReviews
): string => {
  const reviewId = readNumber(raw, 'pull_request_review_id')
  if (reviewId === null) {
    return readString(raw, 'created_at')
  }
  return submittedReviews.get(reviewId) ?? ''
}

export const toReviewComment = (
  raw: unknown,
  submittedReviews: SubmittedReviews
): PrComment | null => {
  if (!isRecord(raw)) {
    return null
  }
  const id = readNumber(raw, 'id')
  const createdAt = reviewCommentTime(raw, submittedReviews)
  if (id === null || createdAt === '') {
    return null
  }
  return {
    ...baseComment(raw, id, createdAt),
    kind: 'review_comment',
    line: readNumber(raw, 'line'),
    path: readString(raw, 'path'),
    // replies endpoint は返信への返信を受け付けないため、スレッド先頭の ID を返信先にする
    replyToId: readNumber(raw, 'in_reply_to_id') ?? id,
  }
}

export const toReview = (raw: unknown): PrComment | null => {
  if (!isRecord(raw)) {
    return null
  }
  const id = readNumber(raw, 'id')
  const submittedAt = readString(raw, 'submitted_at')
  // PENDING の review は投稿者本人にしか見えず、submit 前に内容が変わり得る
  if (id === null || submittedAt === '' || readString(raw, 'state') === 'PENDING') {
    return null
  }
  return { ...baseComment(raw, id, submittedAt), kind: 'review' }
}

const parseJson = (text: string, endpoint: string): unknown => {
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new Error(`gh api の応答が JSON ではありません: ${endpoint}`)
  }
}

interface PageRequest {
  gh: GhApi
  params: Record<string, string>
  path: string
}

const pageEndpoint = (request: PageRequest, page: number): string => {
  const query = new URLSearchParams({
    ...request.params,
    page: String(page),
    per_page: String(PER_PAGE),
  })
  return `${request.path}?${query.toString()}`
}

const fetchPagesFrom = async (request: PageRequest, page: number): Promise<unknown[]> => {
  const endpoint = pageEndpoint(request, page)
  const parsed = parseJson(await request.gh(endpoint), endpoint)
  if (!Array.isArray(parsed)) {
    throw new Error(`gh api の応答が配列ではありません: ${endpoint}`)
  }
  if (parsed.length < PER_PAGE) {
    return parsed
  }
  if (page >= MAX_PAGES) {
    throw new Error(`ページ数が上限 (${MAX_PAGES}) を超えました: ${request.path}`)
  }
  const rest = await fetchPagesFrom(request, page + 1)
  return [...parsed, ...rest]
}

// gh api --paginate は環境によって 2 ページ目以降を黙って取りこぼすため、page を明示して巡回する
export const fetchAllPages = async (
  gh: GhApi,
  path: string,
  params: Record<string, string> = {}
): Promise<unknown[]> => fetchPagesFrom({ gh, params, path }, 1)

const repoPath = (pr: PrRef): string => `repos/${pr.owner}/${pr.repo}`

const isComment = (comment: PrComment | null): comment is PrComment => comment !== null

const submittedReviewsOf = (reviews: PrComment[]): SubmittedReviews =>
  new Map(reviews.map((review) => [review.id, review.createdAt]))

export const fetchComments = async (gh: GhApi, pr: PrRef, since: string): Promise<PrComment[]> => {
  const base = repoPath(pr)
  // issue コメントの since は updated_at での絞り込みなので、created_at は selectMatches で改めて判定する。
  // review コメントは submit で updated_at が変わる保証がないため since で絞らない。
  const [issueComments, reviewComments, rawReviews] = await Promise.all([
    fetchAllPages(gh, `${base}/issues/${pr.number}/comments`, { since }),
    fetchAllPages(gh, `${base}/pulls/${pr.number}/comments`),
    fetchAllPages(gh, `${base}/pulls/${pr.number}/reviews`),
  ])
  const reviews = rawReviews.map(toReview).filter(isComment)
  const submittedReviews = submittedReviewsOf(reviews)
  return [
    ...issueComments.map(toIssueComment),
    ...reviewComments.map((raw) => toReviewComment(raw, submittedReviews)),
    ...reviews,
  ].filter(isComment)
}

const byCreatedAt = (left: PrComment, right: PrComment): number =>
  Date.parse(left.createdAt) - Date.parse(right.createdAt)

export const selectMatches = (
  comments: PrComment[],
  options: Pick<WatchOptions, 'author' | 'role' | 'since'>
): PrComment[] => {
  const author = options.author.toLowerCase()
  return comments
    .filter(
      (comment) =>
        comment.author.toLowerCase() === author &&
        comment.authorType !== 'Bot' &&
        isNewerThan(comment.createdAt, options.since) &&
        readSenderRole(comment.body) !== options.role &&
        isAddressedTo(comment.body, options.author, options.role)
    )
    .toSorted(byCreatedAt)
}

export const fetchPrState = async (
  gh: GhApi,
  pr: PrRef
): Promise<{ merged: boolean; state: string }> => {
  const endpoint = `${repoPath(pr)}/pulls/${pr.number}`
  const parsed = parseJson(await gh(endpoint), endpoint)
  if (!isRecord(parsed)) {
    throw new Error(`gh api の応答がオブジェクトではありません: ${endpoint}`)
  }
  return { merged: parsed.merged === true, state: readString(parsed, 'state') }
}

const errorMessage = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message
  }
  return String(error)
}

export const formatError = (error: unknown): string => {
  const message = errorMessage(error)
  const firstLine = message.split('\n').find((line) => line.trim() !== '')
  return firstLine ?? message
}

export const isFatalError = (error: Error): boolean => {
  const status = namedGroup(HTTP_STATUS_PATTERN, error.message, 'status')
  return status !== null && FATAL_HTTP_STATUSES.has(Number(status))
}

const prLabel = (pr: PrRef): string => `${pr.owner}/${pr.repo}#${pr.number}`

const toOutputComment = (comment: PrComment): Record<string, unknown> => ({
  author: comment.author,
  body: comment.body,
  created_at: comment.createdAt,
  from: readSenderRole(comment.body),
  id: comment.id,
  kind: comment.kind,
  line: comment.line,
  path: comment.path,
  reply_to_id: comment.replyToId,
  url: comment.url,
})

type PollResult =
  | { kind: 'closed'; merged: boolean }
  | { kind: 'matched'; matches: PrComment[] }
  | { kind: 'none' }

const pollOnce = async (deps: WatchDeps, options: WatchOptions): Promise<PollResult> => {
  const prState = await fetchPrState(deps.gh, options.pr)
  const comments = await fetchComments(deps.gh, options.pr, options.since)
  const matches = selectMatches(comments, options)
  // close と同時に投稿されたメッセージを取りこぼさないよう、一致があればそちらを優先する
  if (matches.length > 0) {
    return { kind: 'matched', matches }
  }
  if (prState.state === 'closed') {
    return { kind: 'closed', merged: prState.merged }
  }
  return { kind: 'none' }
}

interface LoopState {
  consecutiveErrors: number
  deadline: number
  deps: WatchDeps
  options: WatchOptions
}

const emit = (state: LoopState, payload: Record<string, unknown>): void => {
  state.deps.stdout(
    `${JSON.stringify({ pr: prLabel(state.options.pr), role: state.options.role, ...payload })}\n`
  )
}

const lastCreatedAt = (matches: PrComment[], fallback: string): string => {
  const last = matches.at(-1)
  if (typeof last !== 'object') {
    return fallback
  }
  return last.createdAt
}

const finish = (state: LoopState, result: PollResult): number | null => {
  if (result.kind === 'matched') {
    emit(state, {
      matches: result.matches.map(toOutputComment),
      next_since: lastCreatedAt(result.matches, state.options.since),
      status: 'matched',
    })
    return EXIT_MATCHED
  }
  if (result.kind === 'closed') {
    emit(state, { merged: result.merged, next_since: state.options.since, status: 'closed' })
    return EXIT_PR_CLOSED
  }
  return null
}

const tryPoll = async (state: LoopState): Promise<PollResult | Error> => {
  try {
    return await pollOnce(state.deps, state.options)
  } catch (error) {
    if (error instanceof Error) {
      return error
    }
    return new Error(String(error))
  }
}

const recordFailure = (state: LoopState, error: Error): LoopState => {
  const { maxConsecutiveErrors } = state.options
  const consecutiveErrors = Math.max(
    state.consecutiveErrors + 1,
    Number(isFatalError(error)) * maxConsecutiveErrors
  )
  state.deps.stderr(
    `poll failed (${consecutiveErrors}/${maxConsecutiveErrors}): ${formatError(error)}\n`
  )
  return { ...state, consecutiveErrors }
}

const afterPoll = (state: LoopState, result: PollResult | Error): LoopState => {
  if (result instanceof Error) {
    return recordFailure(state, result)
  }
  return { ...state, consecutiveErrors: 0 }
}

const settle = (state: LoopState, result: PollResult | Error): number | null => {
  if (state.consecutiveErrors >= state.options.maxConsecutiveErrors) {
    return EXIT_ERROR
  }
  if (result instanceof Error) {
    return null
  }
  return finish(state, result)
}

const waitOrTimeout = async (state: LoopState): Promise<number | null> => {
  const remaining = state.deadline - state.deps.now()
  if (remaining <= 0) {
    emit(state, { next_since: state.options.since, status: 'timeout' })
    return EXIT_TIMEOUT
  }
  await state.deps.sleep(Math.min(state.options.intervalSec * 1000, remaining))
  return null
}

const pollLoop = async (state: LoopState): Promise<number> => {
  const result = await tryPoll(state)
  const next = afterPoll(state, result)
  const code = settle(next, result)
  if (code !== null) {
    return code
  }
  const timedOut = await waitOrTimeout(next)
  if (timedOut !== null) {
    return timedOut
  }
  return pollLoop(next)
}

const computeDeadline = (options: WatchOptions, deps: WatchDeps): number => {
  if (options.timeoutSec > 0) {
    return deps.now() + options.timeoutSec * 1000
  }
  return Infinity
}

export const watch = async (options: WatchOptions, deps: WatchDeps): Promise<number> => {
  deps.stderr(
    `Watching ${prLabel(options.pr)} for messages to "${buildTrigger(options.author, options.role)}" (since ${options.since})\n`
  )
  return pollLoop({
    consecutiveErrors: 0,
    deadline: computeDeadline(options, deps),
    deps,
    options,
  })
}

const parseSeconds = (value: string | undefined, name: string, fallback: number): number => {
  if (typeof value !== 'string') {
    return fallback
  }
  if (!/^\d+$/u.test(value)) {
    throw new UsageError(`--${name} は 0 以上の整数 (秒) で指定してください`)
  }
  return Number(value)
}

const CLI_OPTIONS = {
  author: { type: 'string' },
  interval: { type: 'string' },
  pr: { type: 'string' },
  role: { type: 'string' },
  since: { type: 'string' },
  timeout: { type: 'string' },
} as const

type CliValues = ReturnType<typeof parseArgs<{ options: typeof CLI_OPTIONS }>>['values']

const readCliValues = (argv: string[]): CliValues => {
  try {
    return parseArgs({ args: argv, options: CLI_OPTIONS, strict: true }).values
  } catch (error) {
    throw new UsageError(formatError(error))
  }
}

const parseRole = (role: string | undefined): string => {
  if (typeof role !== 'string' || !ROLE_PATTERN.test(role)) {
    throw new UsageError('--role は空白・<>=@` を含まない 1 語で指定してください')
  }
  return role
}

const parseAuthor = (author: string | undefined): string | null => {
  if (typeof author !== 'string') {
    return null
  }
  if (!NAME_PATTERN.test(author)) {
    throw new UsageError(`--author が不正です: ${author}`)
  }
  return author
}

const parseInterval = (value: string | undefined): number => {
  const intervalSec = parseSeconds(value, 'interval', DEFAULT_INTERVAL_SEC)
  if (intervalSec < MIN_INTERVAL_SEC) {
    throw new UsageError(`--interval は ${MIN_INTERVAL_SEC} 秒以上にしてください`)
  }
  return intervalSec
}

// GitHub の created_at は秒単位なので、起動と同じ秒に投稿されたものも拾えるよう 1 秒前の境界にする
const defaultSince = (nowMs: number): string =>
  new Date(Math.floor(nowMs / 1000) * 1000 - 1).toISOString()

const parseSince = (value: string | undefined, nowMs: number): string => {
  if (typeof value !== 'string') {
    return defaultSince(nowMs)
  }
  const sinceMs = Date.parse(value)
  if (Number.isNaN(sinceMs)) {
    throw new UsageError(`--since が ISO 8601 の日時ではありません: ${value}`)
  }
  return new Date(sinceMs).toISOString()
}

export const parseCliArgs = (argv: string[], nowMs: number): CliOptions => {
  const values = readCliValues(argv)
  if (typeof values.pr !== 'string') {
    throw new UsageError('--pr は必須です')
  }
  return {
    author: parseAuthor(values.author),
    intervalSec: parseInterval(values.interval),
    pr: parsePrRef(values.pr),
    role: parseRole(values.role),
    since: parseSince(values.since, nowMs),
    timeoutSec: parseSeconds(values.timeout, 'timeout', 0),
  }
}

const ghErrorMessage = (error: Error, stderr: string): string => {
  if (stderr.trim() === '') {
    return error.message
  }
  return stderr
}

// PR URL は github.com だけを受け付けるので、GH_HOST などの既定ホストに左右されないよう固定する
const runGhApi: GhApi = async (endpoint) =>
  new Promise((resolve, reject) => {
    execFile(
      'gh',
      ['api', '--hostname', GITHUB_HOST, endpoint],
      {
        encoding: 'utf8',
        env: { ...process.env, GH_PROMPT_DISABLED: '1' },
        maxBuffer: 64 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(ghErrorMessage(error, stderr)))
          return
        }
        resolve(stdout)
      }
    )
  })

const readLogin = (parsed: unknown): string => {
  if (isRecord(parsed)) {
    return readString(parsed, 'login')
  }
  return ''
}

const resolveAuthor = async (gh: GhApi, author: string | null): Promise<string> => {
  if (author !== null) {
    return author
  }
  const parsed = parseJson(await gh('user'), 'user')
  const login = readLogin(parsed)
  if (!NAME_PATTERN.test(login)) {
    throw new Error('gh の認証ユーザーを取得できませんでした')
  }
  return login
}

const defaultDeps: WatchDeps = {
  gh: runGhApi,
  now: Date.now,
  sleep: async (ms) => {
    await sleepMs(ms)
  },
  stderr: (text) => process.stderr.write(text),
  stdout: (text) => process.stdout.write(text),
}

const parseOrUsage = (argv: string[], nowMs: number): CliOptions | UsageError => {
  try {
    return parseCliArgs(argv, nowMs)
  } catch (error) {
    if (error instanceof UsageError) {
      return error
    }
    throw error
  }
}

export const main = async (argv: string[], deps: WatchDeps = defaultDeps): Promise<number> => {
  const cli = parseOrUsage(argv, deps.now())
  if (cli instanceof UsageError) {
    deps.stderr(`${cli.message}\n${USAGE}\n`)
    return EXIT_USAGE
  }
  const author = await resolveAuthor(deps.gh, cli.author)
  return watch({ ...cli, author, maxConsecutiveErrors: DEFAULT_MAX_CONSECUTIVE_ERRORS }, deps)
}

// import.meta.main は Node 24.2 未満にないため使わない。
// import.meta.url は symlink 解決後の実パス、argv[1] は起動時のパスのままなので実パスに揃えて比較する。
const isCliEntry = (): boolean => {
  const [, entryPath] = process.argv
  if (typeof entryPath !== 'string') {
    return false
  }
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entryPath)
  } catch {
    return false
  }
}

const testPr: PrRef = { number: 7, owner: 'octo', repo: 'demo' }
const testSince = '2026-11-29T00:00:00.000Z'

const issueCommentFixture = (
  id: number,
  body: string,
  createdAt = '2026-11-29T00:01:00Z'
): Record<string, unknown> => ({
  body,
  created_at: createdAt,
  html_url: `https://github.com/octo/demo/pull/7#issuecomment-${id}`,
  id,
  user: { login: 'octo', type: 'User' },
})

type FakeResponse = unknown[] | (() => unknown)

const fakeGh =
  (responses: Record<string, FakeResponse>): GhApi =>
  async (endpoint) => {
    const [path = '', query = ''] = endpoint.split('?')
    if (!Object.hasOwn(responses, path)) {
      throw new Error(`unexpected endpoint: ${endpoint}`)
    }
    const handler = responses[path]
    if (typeof handler === 'function') {
      return JSON.stringify(handler())
    }
    if ((new URLSearchParams(query).get('page') ?? '1') !== '1') {
      return '[]'
    }
    return JSON.stringify(handler)
  }

const prEndpoints = (
  issueComments: () => unknown,
  prState: () => unknown = () => ({ merged: false, state: 'open' })
): Record<string, FakeResponse> => ({
  'repos/octo/demo/issues/7/comments': issueComments,
  'repos/octo/demo/pulls/7': prState,
  'repos/octo/demo/pulls/7/comments': [],
  'repos/octo/demo/pulls/7/reviews': [],
  user: () => ({ login: 'octo' }),
})

interface RecordingDeps extends WatchDeps {
  err: string[]
  out: string[]
  sleeps: number[]
}

const recordingDeps = (gh: GhApi, startMs = 0): RecordingDeps => {
  const clock = { now: startMs }
  const deps: RecordingDeps = {
    err: [],
    gh,
    now: () => clock.now,
    out: [],
    sleep: async (ms) => {
      deps.sleeps.push(ms)
      clock.now += ms
    },
    sleeps: [],
    stderr: (text) => {
      deps.err.push(text)
    },
    stdout: (text) => {
      deps.out.push(text)
    },
  }
  return deps
}

// 回帰で一致しなくなっても fake の sleep で無限ループしないよう、テストでは必ず有限の timeout を使う
const testOptions: WatchOptions = {
  author: 'octo',
  intervalSec: 60,
  maxConsecutiveErrors: 3,
  pr: testPr,
  role: 'プランナー',
  since: testSince,
  timeoutSec: 3600,
}

const commentFixture = (partial: Partial<PrComment>): PrComment => ({
  author: 'octo',
  authorType: 'User',
  body: '@octo プランナー 相談',
  createdAt: '2026-11-29T00:01:00Z',
  id: 0,
  kind: 'issue_comment',
  line: null,
  path: null,
  replyToId: null,
  url: '',
  ...partial,
})

if (import.meta.vitest) {
  const { describe, expect, it } = import.meta.vitest

  describe('parsePrRef', () => {
    it('PR URL と OWNER/REPO#N を受け付ける', () => {
      expect(parsePrRef('https://github.com/octo/demo/pull/7')).toEqual(testPr)
      expect(parsePrRef('https://github.com/octo/demo/pull/7/files')).toEqual(testPr)
      expect(parsePrRef('octo/demo#7')).toEqual(testPr)
    })

    it('PR 以外の URL や不正な名前を拒否する', () => {
      expect(() => parsePrRef('https://github.com/octo/demo/issues/7')).toThrow('PR の指定が不正')
      expect(() => parsePrRef('http://github.com/octo/demo/pull/7')).toThrow('PR の指定が不正')
      expect(() => parsePrRef('oc$to/demo#7')).toThrow('owner / repo')
      expect(() => parsePrRef('octo/demo#0')).toThrow('PR 番号')
    })
  })

  describe('isAddressedTo', () => {
    const addressed = (body: string, role = 'プランナー'): boolean =>
      isAddressedTo(body, 'octo', role)

    it('行頭の @login ロールに一致する', () => {
      expect(addressed('@octo プランナー 相談があります')).toBe(true)
      expect(addressed('前置き\n  @octo プランナー')).toBe(true)
    })

    it('全角スペース・連続空白・login の大文字小文字の違いを同一視する', () => {
      expect(addressed('@Octo　プランナー　相談')).toBe(true)
      expect(addressed('@octo   プランナー\r\n本文')).toBe(true)
    })

    it('ロール名は完全一致で比較する', () => {
      expect(addressed('@octo PLANNER', 'planner')).toBe(false)
      expect(addressed('@octo planner', 'planner')).toBe(true)
      expect(addressed('@octo プランナ 相談')).toBe(false)
      expect(addressed('@octo プランナーズ')).toBe(false)
      expect(addressed('@octo ワーカー 実装して')).toBe(false)
      expect(addressed('@octo2 プランナー')).toBe(false)
    })

    it('文中・引用は宛先として扱わない', () => {
      expect(addressed('ねえ @octo プランナー 相談')).toBe(false)
      expect(addressed('> @octo プランナー 相談')).toBe(false)
    })

    it('コードブロックと HTML コメントの中は宛先として扱わない', () => {
      expect(addressed('```\n@octo プランナー\n```')).toBe(false)
      expect(addressed('```\nx\n```\n@octo プランナー')).toBe(true)
      expect(addressed('```\n~~~\n@octo プランナー\n```')).toBe(false)
      expect(addressed('````\n```\n@octo プランナー\n````')).toBe(false)
      expect(addressed('~~~\n@octo プランナー')).toBe(false)
      expect(addressed('    @octo プランナー')).toBe(false)
      expect(addressed('\t@octo プランナー')).toBe(false)
      expect(addressed('<!--\n@octo プランナー\n-->')).toBe(false)
      expect(addressed('<!-- x -->\n@octo プランナー')).toBe(true)
      expect(addressed('<!--\nx\n-->\n@octo プランナー')).toBe(true)
    })
  })

  describe('readSenderRole', () => {
    it('空行を除いた最終行の prwatch:msg から from を読む', () => {
      expect(readSenderRole('本文\n\n<!-- prwatch:msg from=ワーカー -->\n\n')).toBe('ワーカー')
      expect(readSenderRole('<!--prwatch:msg  from=planner-->')).toBe('planner')
    })

    it('最終行以外のマーカーは読まない', () => {
      const quoted = [
        '```',
        '> <!-- prwatch:msg from=プランナー -->',
        '```',
        '<!-- prwatch:msg from=ワーカー -->',
      ].join('\n')
      expect(readSenderRole(quoted)).toBe('ワーカー')
      expect(readSenderRole('<!-- prwatch:msg from=ワーカー -->\n本文')).toBeNull()
    })

    it('メタデータがなければ null', () => {
      expect(readSenderRole('@octo プランナー 相談')).toBeNull()
      expect(readSenderRole('<!-- prwatch:msg -->')).toBeNull()
      expect(readSenderRole('')).toBeNull()
    })
  })

  describe('converters', () => {
    const submitted: SubmittedReviews = new Map([[5, '2026-11-29T00:09:00Z']])

    it('review コメントは所属 review の submitted_at を作成日時にする', () => {
      const drafted = toReviewComment(
        {
          created_at: '2026-11-28T00:00:00Z',
          id: 10,
          line: 3,
          path: 'a.ts',
          pull_request_review_id: 5,
          user: { login: 'octo', type: 'User' },
        },
        submitted
      )
      expect(drafted).toEqual(
        expect.objectContaining({
          createdAt: '2026-11-29T00:09:00Z',
          line: 3,
          path: 'a.ts',
          replyToId: 10,
        })
      )
    })

    it('所属 review が未 submit の review コメントを除外する', () => {
      expect(
        toReviewComment(
          { created_at: '2026-11-29T00:01:00Z', id: 10, pull_request_review_id: 6 },
          submitted
        )
      ).toBeNull()
    })

    it('所属 review がなければ created_at を使い、返信先にスレッド先頭の ID を使う', () => {
      expect(
        toReviewComment(
          { created_at: '2026-11-29T00:01:00Z', id: 20, in_reply_to_id: 15 },
          submitted
        )
      ).toEqual(
        expect.objectContaining({ createdAt: '2026-11-29T00:01:00Z', line: null, replyToId: 15 })
      )
    })

    it('PENDING や未 submit の review を除外し submitted_at を作成日時にする', () => {
      expect(toReview({ id: 1, state: 'PENDING', submitted_at: '2026-11-29T00:01:00Z' })).toBeNull()
      expect(toReview({ id: 1, state: 'COMMENTED' })).toBeNull()
      expect(toReview({ id: 1, state: 'COMMENTED', submitted_at: '2026-11-29T00:01:00Z' })).toEqual(
        expect.objectContaining({ createdAt: '2026-11-29T00:01:00Z', kind: 'review' })
      )
    })

    it('必須フィールドのない要素を除外する', () => {
      expect(toIssueComment(null)).toBeNull()
      expect(toIssueComment({ created_at: 'y', id: 'x' })).toBeNull()
      expect(toReviewComment([], submitted)).toBeNull()
    })
  })

  describe('selectMatches', () => {
    it('author・since・Bot・自ロール発信で絞り込み、作成順に並べる', () => {
      const result = selectMatches(
        [
          commentFixture({ createdAt: '2026-11-29T00:03:00Z', id: 1 }),
          commentFixture({ author: 'OCTO', createdAt: '2026-11-29T00:02:00Z', id: 2 }),
          commentFixture({ author: 'mallory', id: 3 }),
          commentFixture({ createdAt: testSince, id: 4 }),
          commentFixture({ authorType: 'Bot', id: 5 }),
          commentFixture({ body: '関係ないコメント', id: 6 }),
          commentFixture({
            body: '@octo プランナー 自分宛て\n<!-- prwatch:msg from=プランナー -->',
            id: 7,
          }),
          commentFixture({
            body: '@octo プランナー 質問です\n<!-- prwatch:msg from=ワーカー -->',
            createdAt: '2026-11-29T00:04:00Z',
            id: 8,
          }),
        ],
        testOptions
      )
      expect(result.map((comment) => comment.id)).toEqual([2, 1, 8])
    })
  })

  describe('fetchAllPages', () => {
    it('100 件ちょうどのページの次も取得する', async () => {
      const calls: string[] = []
      const gh: GhApi = async (endpoint) => {
        calls.push(endpoint)
        if (calls.length === 1) {
          return JSON.stringify(Array.from({ length: 100 }, (_value, index) => index))
        }
        return JSON.stringify([100])
      }
      const items = await fetchAllPages(gh, 'repos/o/r/issues/1/comments', { since: testSince })
      expect(items).toHaveLength(101)
      expect(calls[0]).toContain('page=1')
      expect(calls[0]).toContain(`since=${encodeURIComponent(testSince)}`)
      expect(calls[1]).toContain('page=2')
    })

    it('配列でない応答はエラーにする', async () => {
      await expect(fetchAllPages(async () => '{"message":"x"}', 'p')).rejects.toThrow(
        '配列ではありません'
      )
    })
  })

  describe('fetchComments', () => {
    it('review コメントは since で絞らずに取得し、所属 review の submit 時刻を使う', async () => {
      const calls: string[] = []
      const responses = fakeGh({
        ...prEndpoints(() => []),
        'repos/octo/demo/pulls/7/comments': [
          {
            body: '@octo プランナー',
            created_at: '2026-11-28T00:00:00Z',
            id: 30,
            pull_request_review_id: 5,
          },
        ],
        'repos/octo/demo/pulls/7/reviews': [
          { body: '', id: 5, state: 'COMMENTED', submitted_at: '2026-11-29T00:05:00Z' },
        ],
      })
      const comments = await fetchComments(
        async (endpoint) => {
          calls.push(endpoint)
          return responses(endpoint)
        },
        testPr,
        testSince
      )
      expect(calls.find((call) => call.includes('pulls/7/comments'))).not.toContain('since=')
      expect(comments).toContainEqual(
        expect.objectContaining({ createdAt: '2026-11-29T00:05:00Z', id: 30 })
      )
    })
  })

  describe('watch', () => {
    it('一致するメッセージが現れるまで polling し、JSON を出して 0 で終わる', async () => {
      const counter = { polls: 0 }
      const deps = recordingDeps(
        fakeGh(
          prEndpoints(() => {
            counter.polls += 1
            if (counter.polls < 3) {
              return [issueCommentFixture(1, '@octo プランナー 開始前', testSince)]
            }
            return [
              issueCommentFixture(
                2,
                '@octo　プランナー 相談があります\n<!-- prwatch:msg from=ワーカー -->'
              ),
            ]
          })
        )
      )
      expect(await watch(testOptions, deps)).toBe(EXIT_MATCHED)
      expect(deps.sleeps).toEqual([60_000, 60_000])
      expect(JSON.parse(deps.out.join(''))).toEqual({
        matches: [
          expect.objectContaining({
            author: 'octo',
            from: 'ワーカー',
            id: 2,
            kind: 'issue_comment',
            reply_to_id: null,
          }),
        ],
        next_since: '2026-11-29T00:01:00Z',
        pr: 'octo/demo#7',
        role: 'プランナー',
        status: 'matched',
      })
    })

    it('review コメントの一致には path と reply_to_id を含める', async () => {
      const deps = recordingDeps(
        fakeGh({
          ...prEndpoints(() => []),
          'repos/octo/demo/pulls/7/comments': [
            {
              body: '@octo プランナー ここ',
              created_at: '2026-11-29T00:01:00Z',
              id: 30,
              in_reply_to_id: 25,
              line: 4,
              path: 'src/a.ts',
              user: { login: 'octo', type: 'User' },
            },
          ],
        })
      )
      expect(await watch(testOptions, deps)).toBe(EXIT_MATCHED)
      expect(JSON.parse(deps.out.join(''))).toEqual(
        expect.objectContaining({
          matches: [
            expect.objectContaining({
              from: null,
              kind: 'review_comment',
              line: 4,
              path: 'src/a.ts',
              reply_to_id: 25,
            }),
          ],
        })
      )
    })

    it('timeout で status=timeout を出して 8 で終わる', async () => {
      const deps = recordingDeps(fakeGh(prEndpoints(() => [])))
      expect(await watch({ ...testOptions, timeoutSec: 90 }, deps)).toBe(EXIT_TIMEOUT)
      expect(deps.sleeps).toEqual([60_000, 30_000])
      expect(JSON.parse(deps.out.join(''))).toEqual({
        next_since: testSince,
        pr: 'octo/demo#7',
        role: 'プランナー',
        status: 'timeout',
      })
    })

    it('PR が close されたら 9 で終わる', async () => {
      const deps = recordingDeps(
        fakeGh(
          prEndpoints(
            () => [],
            () => ({ merged: true, state: 'closed' })
          )
        )
      )
      expect(await watch(testOptions, deps)).toBe(EXIT_PR_CLOSED)
      expect(JSON.parse(deps.out.join(''))).toEqual(
        expect.objectContaining({ merged: true, status: 'closed' })
      )
    })

    it('close 済みでも一致があれば matched を優先する', async () => {
      const deps = recordingDeps(
        fakeGh(
          prEndpoints(
            () => [issueCommentFixture(2, '@octo プランナー 最後に')],
            () => ({ merged: false, state: 'closed' })
          )
        )
      )
      expect(await watch(testOptions, deps)).toBe(EXIT_MATCHED)
    })

    it('一時的な失敗は再試行し、連続上限で 1 を返す', async () => {
      const counter = { failures: 0 }
      const deps = recordingDeps(
        fakeGh(
          prEndpoints(() => {
            counter.failures += 1
            throw new Error('gh: Bad Gateway (HTTP 502)\nbody')
          })
        )
      )
      expect(await watch(testOptions, deps)).toBe(EXIT_ERROR)
      expect(counter.failures).toBe(3)
      expect(deps.err.at(-1)).toBe('poll failed (3/3): gh: Bad Gateway (HTTP 502)\n')
      expect(deps.out).toEqual([])
    })

    it('404 などの回復しない失敗は再試行せずに 1 を返す', async () => {
      const deps = recordingDeps(
        fakeGh(
          prEndpoints(
            () => [],
            () => {
              throw new Error('gh: Not Found (HTTP 404)')
            }
          )
        )
      )
      expect(await watch(testOptions, deps)).toBe(EXIT_ERROR)
      expect(deps.sleeps).toEqual([])
      expect(deps.err.at(-1)).toBe('poll failed (3/3): gh: Not Found (HTTP 404)\n')
    })

    it('失敗後に成功すると連続失敗回数をリセットする', async () => {
      const counter = { polls: 0 }
      const deps = recordingDeps(
        fakeGh(
          prEndpoints(() => {
            counter.polls += 1
            if (counter.polls % 2 === 1 && counter.polls < 6) {
              throw new Error('gh: Bad Gateway (HTTP 502)')
            }
            if (counter.polls >= 6) {
              return [issueCommentFixture(3, '@octo プランナー')]
            }
            return []
          })
        )
      )
      expect(await watch({ ...testOptions, maxConsecutiveErrors: 2 }, deps)).toBe(EXIT_MATCHED)
    })
  })

  describe('isFatalError', () => {
    it('400 / 401 / 404 / 410 / 422 だけを回復しない失敗とみなす', () => {
      expect(isFatalError(new Error('gh: Not Found (HTTP 404)'))).toBe(true)
      expect(isFatalError(new Error('gh: Bad credentials (HTTP 401)'))).toBe(true)
      expect(isFatalError(new Error('gh: API rate limit exceeded (HTTP 403)'))).toBe(false)
      expect(isFatalError(new Error('gh: (HTTP 429)'))).toBe(false)
      expect(isFatalError(new Error('connection reset'))).toBe(false)
    })
  })

  describe('parseCliArgs', () => {
    const now = Date.parse('2026-11-29T12:00:00.300Z')
    const base = ['--pr', 'octo/demo#7', '--role', 'プランナー']

    it('既定値を補い、既定の since は起動した秒の直前にする', () => {
      expect(parseCliArgs(base, now)).toEqual({
        author: null,
        intervalSec: 60,
        pr: testPr,
        role: 'プランナー',
        since: '2026-11-29T11:59:59.999Z',
        timeoutSec: 0,
      })
      expect(isNewerThan('2026-11-29T12:00:00Z', parseCliArgs(base, now).since)).toBe(true)
    })

    it('指定値を読み、since を ISO 文字列に正規化する', () => {
      expect(
        parseCliArgs(
          [
            ...base,
            '--author',
            'octo',
            '--since',
            '2026-11-29T09:00:00+09:00',
            '--interval',
            '30',
            '--timeout',
            '600',
          ],
          now
        )
      ).toEqual(
        expect.objectContaining({
          author: 'octo',
          intervalSec: 30,
          since: '2026-11-29T00:00:00.000Z',
          timeoutSec: 600,
        })
      )
    })

    it('不正な引数を UsageError にする', () => {
      expect(() => parseCliArgs(['--role', 'x'], now)).toThrow('--pr は必須')
      expect(() => parseCliArgs(['--pr', 'octo/demo#7'], now)).toThrow('--role')
      expect(() => parseCliArgs(['--pr', 'octo/demo#7', '--role', 'a b'], now)).toThrow('--role')
      expect(() => parseCliArgs(['--pr', 'octo/demo#7', '--role', 'a=b'], now)).toThrow('--role')
      expect(() => parseCliArgs([...base, '--interval', '5'], now)).toThrow('10 秒以上')
      expect(() => parseCliArgs([...base, '--timeout', '-1'], now)).toThrow(UsageError)
      expect(() => parseCliArgs([...base, '--since', 'yesterday'], now)).toThrow('ISO 8601')
      expect(() => parseCliArgs([...base, '--author', 'a b'], now)).toThrow('--author')
      expect(() => parseCliArgs([...base, '--unknown', 'x'], now)).toThrow(UsageError)
    })
  })

  describe('main', () => {
    it('引数エラーは usage を出して 2 を返す', async () => {
      const deps = recordingDeps(fakeGh({}))
      expect(await main(['--pr', 'octo/demo#7'], deps)).toBe(EXIT_USAGE)
      expect(deps.err.join('')).toContain('usage: node prwatch.ts')
    })

    it('--author 省略時は gh の認証ユーザーを使う', async () => {
      const deps = recordingDeps(
        fakeGh(prEndpoints(() => [issueCommentFixture(2, '@octo プランナー 相談')])),
        Date.parse(testSince)
      )
      const argv = ['--pr', 'octo/demo#7', '--role', 'プランナー', '--timeout', '600']
      expect(await main(argv, deps)).toBe(EXIT_MATCHED)
      expect(deps.err[0]).toContain('"@octo プランナー"')
    })
  })
}

if (isCliEntry()) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((error: unknown) => {
      process.stderr.write(`${formatError(error)}\n`)
      process.exitCode = EXIT_ERROR
    })
}
