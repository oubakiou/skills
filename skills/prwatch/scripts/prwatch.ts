/**
 * 1 つの PR の会話コメント・review・review コメントを gh api で polling し、
 * 行頭に `@<login> <宛先>` または自分のロール名が書かれたメッセージを検知したら JSON を 1 つ出力して終了する。
 * 投稿者は制限しないため、PR にコメントできる誰の投稿にも反応する。
 * 宛先が自分のロールかどうかは呼び出し元のエージェントが判断する。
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
  intervalSec: number
  login: string
  maxConsecutiveErrors: number
  pr: PrRef
  role: string
  seen: ReadonlySet<string>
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
  intervalSec: number
  login: string | null
  pr: PrRef
  role: string
  seen: ReadonlySet<string>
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
// 取得の完了順や API への反映遅れで後から見えるメッセージを拾うため、再開位置を巻き戻す幅
const RESUME_OVERLAP_MS = 5 * 60 * 1000
// 再試行しても結果が変わらない応答。403 / 429 は rate limit の可能性があるので含めない
const FATAL_HTTP_STATUSES = new Set([400, 401, 404, 410, 422])
const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/u
const ROLE_PATTERN = /^[^\s<>=@`]+$/u
const FENCE_OPEN_PATTERN = /^ {0,3}(?<marker>`{3,}|~{3,})/u
const FENCE_CLOSE_PATTERN = /^ {0,3}(?<marker>`{3,}|~{3,})\s*$/u
const INDENTED_CODE_PATTERN = /^(?: {4}|\t)/u
const SENDER_LINE_PATTERN = /^\s*<!--\s*prwatch:msg\s+from=(?<from>[^\s<>=]+)\s*-->\s*$/u
const SEEN_KEY_PATTERN = /^(?:issue_comment|review|review_comment):\d+$/u
const HTTP_STATUS_PATTERN = /HTTP (?<status>\d{3})/u
const PR_URL_PATTERN =
  /^https:\/\/github\.com\/(?<owner>[^/]+)\/(?<repo>[^/]+)\/pull\/(?<num>\d+)(?:[/?#].*)?$/u
const PR_SHORTHAND_PATTERN = /^(?<owner>[^/\s#]+)\/(?<repo>[^/\s#]+)#(?<num>\d+)$/u

const USAGE = `usage: node prwatch.ts --pr <PR URL | OWNER/REPO#N> --role <role>
  [--since <ISO 8601>] [--seen <kind:id,...>] [--login <login>] [--interval <sec>] [--timeout <sec>]`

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

// 全角の ＠ や英数字、全角スペース (U+3000)、連続空白の違いを吸収する
const normalizeText = (text: string): string =>
  text.normalize('NFKC').replaceAll(/\s+/gu, ' ').trim()

export interface AddressTarget {
  login: string
  role: string
}

const mentionedRole = (line: string, login: string): string | null => {
  const [mention = '', role = ''] = normalizeText(line).split(' ')
  if (mention.toLowerCase() !== `@${login.toLowerCase()}` || role === '') {
    return null
  }
  return role
}

// 「プランナーの案で…」のような普通の文と区別するため、ロール名の直後は空白・句読点・行末に限る。
// `.` と `:` は `planner.ts` や `worker:latest` と区別するため、さらに直後が空白か行末のときだけ認める
const BARE_ROLE_TAIL_PATTERN = /^(?:$|[\s、。,;!?]|[.:](?:$|\s))/u

/** `@<login>` を付けずに行頭へ自分のロール名を書いた行。表記の揺れは全角半角と大文字小文字だけ吸収する */
const bareRole = (line: string, role: string): string | null => {
  const normalizedLine = normalizeText(line).toLowerCase()
  const normalizedRole = normalizeText(role).toLowerCase()
  if (
    !normalizedLine.startsWith(normalizedRole) ||
    !BARE_ROLE_TAIL_PATTERN.test(normalizedLine.slice(normalizedRole.length))
  ) {
    return null
  }
  return role
}

const addressedRole = (line: string, target: AddressTarget): string | null =>
  mentionedRole(line, target.login) ?? bareRole(line, target.role)

const isString = (value: string | null): value is string => value !== null

/**
 * 宛先の語を重複なく集める。対象は、行頭 (先頭空白は無視) が `@<login> <宛先>` の行と、
 * 行頭が自分のロール名の行。引用 (`> `)・コードブロック・HTML コメント内・文中の言及は宛先として扱わない。
 */
export const addressedRoles = (body: string, target: AddressTarget): string[] => [
  ...new Set(
    visibleLines(body)
      .map((line) => addressedRole(line, target))
      .filter(isString)
  ),
]

/** 空行を除いた最終行が `<!-- prwatch:msg from=<role> -->` ならその role を返す */
export const readSenderRole = (body: string): string | null => {
  const lastLine = body.split(/\r?\n/u).findLast((line) => line.trim() !== '')
  if (typeof lastLine !== 'string') {
    return null
  }
  return namedGroup(SENDER_LINE_PATTERN, lastLine, 'from')
}

const sameRole = (left: string, right: string): boolean =>
  normalizeText(left).toLowerCase() === normalizeText(right).toLowerCase()

export const isSentByRole = (body: string, role: string): boolean => {
  const sender = readSenderRole(body)
  return sender !== null && sameRole(sender, role)
}

export const isNewerThan = (createdAt: string, since: string): boolean =>
  Date.parse(createdAt) > Date.parse(since)

export const commentKey = (comment: Pick<PrComment, 'id' | 'kind'>): string =>
  `${comment.kind}:${comment.id}`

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
  options: Pick<WatchOptions, 'login' | 'role' | 'seen' | 'since'>
): PrComment[] =>
  comments
    .filter(
      (comment) =>
        isNewerThan(comment.createdAt, options.since) &&
        !options.seen.has(commentKey(comment)) &&
        !isSentByRole(comment.body, options.role) &&
        addressedRoles(comment.body, options).length > 0
    )
    .toSorted(byCreatedAt)

export interface ResumeCursor {
  nextSince: string
  seen: string[]
}

const laterOf = (left: string, right: string): string => {
  if (Date.parse(right) > Date.parse(left)) {
    return right
  }
  return left
}

export interface PollSnapshot {
  comments: PrComment[]
  matches: PrComment[]
  startedMs: number
}

/**
 * 再開位置を「poll 開始時刻から RESUME_OVERLAP_MS 前」(ただし元の since より前には戻さない) にし、
 * その範囲で処理済みのメッセージを seen として引き継ぐ。最新の一致時刻を再開位置にすると、
 * 別 endpoint の取得完了後に作られたそれより古いメッセージを永久に飛ばしてしまう。
 * seen から外すのは、今回取得できて作成日時が再開位置以前と確認できたものだけにする。
 * 取得できなかったもの (削除やページ巡回中のずれ) まで外すと、次の poll で再配信されるため。
 */
export const nextCursor = (
  options: Pick<WatchOptions, 'seen' | 'since'>,
  { comments, matches, startedMs }: PollSnapshot
): ResumeCursor => {
  const nextSince = laterOf(options.since, new Date(startedMs - RESUME_OVERLAP_MS).toISOString())
  const settled = new Set(
    comments.filter((comment) => !isNewerThan(comment.createdAt, nextSince)).map(commentKey)
  )
  const seen = [...options.seen, ...matches.map(commentKey)].filter((key) => !settled.has(key))
  return { nextSince, seen: [...new Set(seen)].toSorted() }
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

const toOutputComment =
  (target: AddressTarget) =>
  (comment: PrComment): Record<string, unknown> => ({
    addressed_roles: addressedRoles(comment.body, target),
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
  | { cursor: ResumeCursor; kind: 'matched'; matches: PrComment[] }
  | { kind: 'none' }

const pollOnce = async (deps: WatchDeps, options: WatchOptions): Promise<PollResult> => {
  const startedMs = deps.now()
  const prState = await fetchPrState(deps.gh, options.pr)
  const comments = await fetchComments(deps.gh, options.pr, options.since)
  const matches = selectMatches(comments, options)
  // close と同時に投稿されたメッセージを取りこぼさないよう、一致があればそちらを優先する
  if (matches.length > 0) {
    return {
      cursor: nextCursor(options, { comments, matches, startedMs }),
      kind: 'matched',
      matches,
    }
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

const unchangedCursor = (options: WatchOptions): Record<string, unknown> => ({
  next_since: options.since,
  seen: [...options.seen].toSorted(),
})

const finish = (state: LoopState, result: PollResult): number | null => {
  if (result.kind === 'matched') {
    emit(state, {
      matches: result.matches.map(toOutputComment(state.options)),
      next_since: result.cursor.nextSince,
      seen: result.cursor.seen,
      status: 'matched',
    })
    return EXIT_MATCHED
  }
  if (result.kind === 'closed') {
    emit(state, { merged: result.merged, ...unchangedCursor(state.options), status: 'closed' })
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
    emit(state, { ...unchangedCursor(state.options), status: 'timeout' })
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

export const startupWarning = (options: Pick<WatchOptions, 'login' | 'pr' | 'role'>): string =>
  `注意: ${prLabel(options.pr)} にコメントできるすべてのアカウントの投稿に反応します。` +
  `行頭に "@${options.login} <ロール>" または "${options.role}" と書けば、本人以外 (他のユーザーや Devin などの Bot) でもこの watcher を起動できます。\n`

export const watch = async (options: WatchOptions, deps: WatchDeps): Promise<number> => {
  deps.stderr(startupWarning(options))
  deps.stderr(
    `Watching ${prLabel(options.pr)} as ${options.role} for messages addressed "@${options.login} ..." or "${options.role} ..." (since ${options.since}, seen ${options.seen.size})\n`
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
  interval: { type: 'string' },
  login: { type: 'string' },
  pr: { type: 'string' },
  role: { type: 'string' },
  seen: { type: 'string' },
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

const parseLogin = (login: string | undefined): string | null => {
  if (typeof login !== 'string') {
    return null
  }
  if (!NAME_PATTERN.test(login)) {
    throw new UsageError(`--login が不正です: ${login}`)
  }
  return login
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

const parseSeen = (value: string | undefined): ReadonlySet<string> => {
  if (typeof value !== 'string') {
    return new Set()
  }
  const keys = value.split(',').filter((key) => key !== '')
  const invalid = keys.find((key) => !SEEN_KEY_PATTERN.test(key))
  if (typeof invalid === 'string') {
    throw new UsageError(`--seen の要素が不正です (kind:id の形式): ${invalid}`)
  }
  return new Set(keys)
}

export const parseCliArgs = (argv: string[], nowMs: number): CliOptions => {
  const values = readCliValues(argv)
  if (typeof values.pr !== 'string') {
    throw new UsageError('--pr は必須です')
  }
  return {
    intervalSec: parseInterval(values.interval),
    login: parseLogin(values.login),
    pr: parsePrRef(values.pr),
    role: parseRole(values.role),
    seen: parseSeen(values.seen),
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

const fetchAuthenticatedLogin = async (gh: GhApi): Promise<string> => {
  const parsed = parseJson(await gh('user'), 'user')
  const authenticated = readLogin(parsed)
  if (!NAME_PATTERN.test(authenticated)) {
    throw new Error('応答に login がありません')
  }
  return authenticated
}

// GitHub App のトークン (Devin や GitHub Actions など) では GET /user が 403 になり、認証ユーザーを決められない。
// 推測で補うと別人宛ての呼びかけを待ち続けるため、--login の指定を求める引数エラーにする。
const resolveLogin = async (gh: GhApi, login: string | null): Promise<string | UsageError> => {
  if (login !== null) {
    return login
  }
  try {
    return await fetchAuthenticatedLogin(gh)
  } catch (error) {
    return new UsageError(
      `gh の認証ユーザーを取得できませんでした (${formatError(error)})。` +
        'GitHub App のトークン (Devin や GitHub Actions など) では取得できないため、' +
        '--login <呼びかけに使う login> を指定してください'
    )
  }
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
  const login = await resolveLogin(deps.gh, cli.login)
  if (login instanceof UsageError) {
    deps.stderr(`${login.message}\n${USAGE}\n`)
    return EXIT_USAGE
  }
  return watch({ ...cli, login, maxConsecutiveErrors: DEFAULT_MAX_CONSECUTIVE_ERRORS }, deps)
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

const resolveFake = (handler: FakeResponse, params: URLSearchParams): unknown => {
  if (typeof handler === 'function') {
    return handler()
  }
  if ((params.get('page') ?? '1') !== '1') {
    return []
  }
  return handler
}

const updatedAtOf = (item: Record<string, unknown>): string =>
  readString(item, 'updated_at') || readString(item, 'created_at')

// GitHub と同じく、issue コメントの since は updated_at で絞る
const applyIssueSince = (value: unknown, since: string | null): unknown => {
  if (since === null || !Array.isArray(value)) {
    return value
  }
  return value.filter(
    (item) => !isRecord(item) || Date.parse(updatedAtOf(item)) >= Date.parse(since)
  )
}

const fakeGh =
  (responses: Record<string, FakeResponse>): GhApi =>
  async (endpoint) => {
    const [path = '', query = ''] = endpoint.split('?')
    if (!Object.hasOwn(responses, path)) {
      throw new Error(`unexpected endpoint: ${endpoint}`)
    }
    const params = new URLSearchParams(query)
    const value = resolveFake(responses[path], params)
    if (path.endsWith('/issues/7/comments')) {
      return JSON.stringify(applyIssueSince(value, params.get('since')))
    }
    return JSON.stringify(value)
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
  intervalSec: 60,
  login: 'octo',
  maxConsecutiveErrors: 3,
  pr: testPr,
  role: 'プランナー',
  seen: new Set(),
  since: testSince,
  timeoutSec: 3600,
}

const commentFixture = (partial: Partial<PrComment>): PrComment => ({
  author: 'octo',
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

// review の取得が会話コメントの取得より後に終わり、その間に会話コメントが作られた状況を再現する
const lateIssueCommentFixture = (): { gh: GhApi; issueComments: { list: unknown[] } } => {
  const issueComments: { list: unknown[] } = { list: [] }
  const review = {
    body: '@octo プランナー review から',
    id: 5,
    state: 'COMMENTED',
    submitted_at: '2026-11-29T00:06:00Z',
    user: { login: 'octo', type: 'User' },
  }
  const gh = fakeGh({
    ...prEndpoints(() => issueComments.list),
    'repos/octo/demo/pulls/7/reviews': [review],
  })
  return { gh, issueComments }
}

const testTarget: AddressTarget = { login: 'octo', role: 'プランナー' }

const isAddressed = (body: string): boolean => addressedRoles(body, testTarget).length > 0

const parseOutput = (deps: RecordingDeps): unknown => JSON.parse(deps.out.join(''))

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

  describe('addressedRoles', () => {
    it('行頭の @login に続く宛先の語を重複なく集める', () => {
      expect(addressedRoles('@octo プランナー 相談があります', testTarget)).toEqual(['プランナー'])
      expect(
        addressedRoles('前置き\n  @octo planner\n@octo ワーカー\n@octo planner', testTarget)
      ).toEqual(['planner', 'ワーカー'])
    })

    it('全角・半角、全角スペース、連続空白、login の大文字小文字を吸収する', () => {
      expect(addressedRoles('＠Ｏｃｔｏ　ﾌﾟﾗﾝﾅｰ　相談', testTarget)).toEqual(['プランナー'])
      expect(addressedRoles('@octo   Planner\r\n本文', { ...testTarget, login: 'OCTO' })).toEqual([
        'Planner',
      ])
    })

    it('@login なしで行頭に自分のロール名を書いた行も対象にする', () => {
      expect(addressedRoles('プランナー 相談させて', testTarget)).toEqual(['プランナー'])
      expect(addressedRoles('前置き\n  ﾌﾟﾗﾝﾅｰ、相談させて', testTarget)).toEqual(['プランナー'])
      expect(addressedRoles('プランナー', testTarget)).toEqual(['プランナー'])
      const planner = { ...testTarget, role: 'planner' }
      expect(addressedRoles('PLANNER: help', planner)).toEqual(['planner'])
      expect(addressedRoles('Ｐｌａｎｎｅｒ！ help', planner)).toEqual(['planner'])
    })

    it('@login なしの行は自分のロール名で始まり、直後が空白・句読点・行末のときだけ対象にする', () => {
      expect(isAddressed('プランナーの案でいいと思う')).toBe(false)
      expect(isAddressed('プランナーズ 相談')).toBe(false)
      expect(isAddressed('ワーカー 実装して')).toBe(false)
      expect(isAddressed('planner 相談させて')).toBe(false)
      expect(isAddressed('相談させて')).toBe(false)
      expect(isAddressed('> プランナー 相談させて')).toBe(false)
      expect(isAddressed('```\nプランナー 相談させて\n```')).toBe(false)
      expect(isAddressed('プランナー（相談）')).toBe(false)
      expect(isAddressed('- プランナー 相談させて')).toBe(false)
    })

    it('ロール名の直後の句読点を受け付け、. と : は直後が空白か行末のときだけ受け付ける', () => {
      expect(isAddressed('プランナー。相談させて')).toBe(true)
      expect(isAddressed('プランナー，相談させて')).toBe(true)
      expect(isAddressed('プランナー; 相談させて')).toBe(true)
      const planner = { ...testTarget, role: 'planner' }
      expect(addressedRoles('planner. help', planner)).toEqual(['planner'])
      expect(addressedRoles('planner:', planner)).toEqual(['planner'])
      expect(addressedRoles('planner.ts を直した', planner)).toEqual([])
      expect(addressedRoles('planner::run()', planner)).toEqual([])
    })

    it('宛先の語がない行・別の login・文中・引用は対象外', () => {
      expect(isAddressed('@octo')).toBe(false)
      expect(isAddressed('@octo2 プランナー')).toBe(false)
      expect(isAddressed('ねえ @octo プランナー 相談')).toBe(false)
      expect(isAddressed('> @octo プランナー 相談')).toBe(false)
    })

    it('コードブロックと HTML コメントの中は対象外', () => {
      expect(isAddressed('```\n@octo プランナー\n```')).toBe(false)
      expect(isAddressed('```\nx\n```\n@octo プランナー')).toBe(true)
      expect(isAddressed('```\n~~~\n@octo プランナー\n```')).toBe(false)
      expect(isAddressed('````\n```\n@octo プランナー\n````')).toBe(false)
      expect(isAddressed('~~~\n@octo プランナー')).toBe(false)
      expect(isAddressed('    @octo プランナー')).toBe(false)
      expect(isAddressed('\t@octo プランナー')).toBe(false)
      expect(isAddressed('<!--\n@octo プランナー\n-->')).toBe(false)
      expect(isAddressed('<!-- x -->\n@octo プランナー')).toBe(true)
      expect(isAddressed('<!--\nx\n-->\n@octo プランナー')).toBe(true)
    })
  })

  describe('readSenderRole / isSentByRole', () => {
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

    it('送り手のロールは全角・半角と大文字小文字を吸収して比べる', () => {
      expect(isSentByRole('x\n<!-- prwatch:msg from=Planner -->', 'planner')).toBe(true)
      expect(isSentByRole('x\n<!-- prwatch:msg from=ﾌﾟﾗﾝﾅｰ -->', 'プランナー')).toBe(true)
      expect(isSentByRole('x\n<!-- prwatch:msg from=ワーカー -->', 'プランナー')).toBe(false)
      expect(isSentByRole('@octo プランナー', 'プランナー')).toBe(false)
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
    it('since・seen・自ロール発信・宛先の有無で絞り込み、投稿者は問わずに作成順に並べる', () => {
      const result = selectMatches(
        [
          commentFixture({ createdAt: '2026-11-29T00:03:00Z', id: 1 }),
          commentFixture({ author: 'mallory', createdAt: '2026-11-29T00:02:00Z', id: 2 }),
          commentFixture({
            author: 'devin-ai-integration[bot]',
            createdAt: '2026-11-29T00:02:30Z',
            id: 3,
          }),
          commentFixture({ createdAt: testSince, id: 4 }),
          commentFixture({ body: '@someone プランナー 別の login 宛て', id: 5 }),
          commentFixture({ body: '関係ないコメント', id: 6 }),
          commentFixture({
            body: '@octo ワーカー 自分が送った依頼\n<!-- prwatch:msg from=プランナー -->',
            id: 7,
          }),
          commentFixture({
            body: '@octo planner 質問です\n<!-- prwatch:msg from=ワーカー -->',
            createdAt: '2026-11-29T00:04:00Z',
            id: 8,
          }),
          commentFixture({
            body: '@octo ワーカー 実装して',
            createdAt: '2026-11-29T00:05:00Z',
            id: 9,
          }),
          commentFixture({ id: 10 }),
          commentFixture({
            body: 'プランナー 相談させて',
            createdAt: '2026-11-29T00:06:00Z',
            id: 11,
          }),
          commentFixture({ body: 'ワーカー 実装して', createdAt: '2026-11-29T00:06:00Z', id: 12 }),
          commentFixture({
            body: 'プランナー (Claude Code)\n<!-- prwatch:msg from=プランナー -->',
            createdAt: '2026-11-29T00:06:00Z',
            id: 13,
          }),
        ],
        { ...testOptions, seen: new Set(['issue_comment:10']) }
      )
      expect(result.map((comment) => comment.id)).toEqual([2, 3, 1, 8, 9, 11])
    })
  })

  describe('nextCursor', () => {
    const startedMs = Date.parse('2026-11-29T00:10:00Z')
    const comments = [
      commentFixture({ createdAt: '2026-11-29T00:04:00Z', id: 1 }),
      commentFixture({ createdAt: '2026-11-29T00:06:00Z', id: 2 }),
      commentFixture({ createdAt: '2026-11-29T00:07:00Z', id: 3 }),
      commentFixture({ createdAt: '2026-11-29T00:08:00Z', id: 4 }),
    ]

    it('poll 開始の 5 分前を再開位置にし、再開位置以前と確認できた処理済みを seen から外す', () => {
      const [, second, third] = comments
      expect(
        nextCursor(
          { seen: new Set(['issue_comment:1', 'issue_comment:3']), since: testSince },
          { comments, matches: [second, third], startedMs }
        )
      ).toEqual({
        nextSince: '2026-11-29T00:05:00.000Z',
        seen: ['issue_comment:2', 'issue_comment:3'],
      })
    })

    it('今回取得できなかった処理済みは seen に残す', () => {
      expect(
        nextCursor(
          { seen: new Set(['review:99']), since: testSince },
          { comments, matches: [], startedMs }
        )
      ).toEqual({ nextSince: '2026-11-29T00:05:00.000Z', seen: ['review:99'] })
    })

    it('元の since より前には戻さない', () => {
      const since = '2026-11-29T00:07:30.000Z'
      expect(
        nextCursor({ seen: new Set(), since }, { comments, matches: comments.slice(3), startedMs })
      ).toEqual({ nextSince: since, seen: ['issue_comment:4'] })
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
    it('宛先付きのメッセージが現れるまで polling し、JSON を出して 0 で終わる', async () => {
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
                '@octo　planner 相談があります\n<!-- prwatch:msg from=ワーカー -->'
              ),
            ]
          })
        )
      )
      expect(await watch(testOptions, deps)).toBe(EXIT_MATCHED)
      expect(deps.sleeps).toEqual([60_000, 60_000])
      expect(parseOutput(deps)).toEqual({
        matches: [
          expect.objectContaining({
            addressed_roles: ['planner'],
            author: 'octo',
            from: 'ワーカー',
            id: 2,
            kind: 'issue_comment',
            reply_to_id: null,
          }),
        ],
        next_since: testSince,
        pr: 'octo/demo#7',
        role: 'プランナー',
        seen: ['issue_comment:2'],
        status: 'matched',
      })
    })

    it('別 endpoint の取得後に作られた古いメッセージも、再開後に拾う', async () => {
      const { gh, issueComments } = lateIssueCommentFixture()
      const first = recordingDeps(gh, Date.parse('2026-11-29T00:06:10Z'))
      expect(await watch(testOptions, first)).toBe(EXIT_MATCHED)
      expect(parseOutput(first)).toEqual(
        expect.objectContaining({ next_since: '2026-11-29T00:01:10.000Z', seen: ['review:5'] })
      )

      issueComments.list = [
        issueCommentFixture(9, '@octo プランナー 遅れて見えた', '2026-11-29T00:05:30Z'),
      ]
      const second = recordingDeps(gh, Date.parse('2026-11-29T00:07:10Z'))
      const resumed = {
        ...testOptions,
        seen: new Set(['review:5']),
        since: '2026-11-29T00:01:10.000Z',
      }
      expect(await watch(resumed, second)).toBe(EXIT_MATCHED)
      expect(parseOutput(second)).toEqual(
        expect.objectContaining({
          matches: [expect.objectContaining({ id: 9, kind: 'issue_comment' })],
          seen: ['issue_comment:9', 'review:5'],
        })
      )
    })

    it('@login なしでロール名を書いた一致は addressed_roles に --role の値を出す', async () => {
      const deps = recordingDeps(
        fakeGh(prEndpoints(() => [issueCommentFixture(2, 'ﾌﾟﾗﾝﾅｰ、相談させて')]))
      )
      expect(await watch(testOptions, deps)).toBe(EXIT_MATCHED)
      expect(parseOutput(deps)).toEqual(
        expect.objectContaining({
          matches: [expect.objectContaining({ addressed_roles: ['プランナー'], id: 2 })],
        })
      )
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
      expect(parseOutput(deps)).toEqual(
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

    it('timeout で status=timeout を出して 8 で終わり、再開位置は変えない', async () => {
      const deps = recordingDeps(fakeGh(prEndpoints(() => [])))
      const options = { ...testOptions, seen: new Set(['review:1']), timeoutSec: 90 }
      expect(await watch(options, deps)).toBe(EXIT_TIMEOUT)
      expect(deps.sleeps).toEqual([60_000, 30_000])
      expect(parseOutput(deps)).toEqual({
        next_since: testSince,
        pr: 'octo/demo#7',
        role: 'プランナー',
        seen: ['review:1'],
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
      expect(parseOutput(deps)).toEqual(expect.objectContaining({ merged: true, status: 'closed' }))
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
        intervalSec: 60,
        login: null,
        pr: testPr,
        role: 'プランナー',
        seen: new Set(),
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
            '--login',
            'octo',
            '--since',
            '2026-11-29T09:00:00+09:00',
            '--seen',
            'issue_comment:1,review:2,review_comment:3',
            '--interval',
            '30',
            '--timeout',
            '600',
          ],
          now
        )
      ).toEqual(
        expect.objectContaining({
          intervalSec: 30,
          login: 'octo',
          seen: new Set(['issue_comment:1', 'review:2', 'review_comment:3']),
          since: '2026-11-29T00:00:00.000Z',
          timeoutSec: 600,
        })
      )
      expect(parseCliArgs([...base, '--seen', ''], now).seen).toEqual(new Set())
    })

    it('不正な引数を UsageError にする', () => {
      expect(() => parseCliArgs(['--role', 'x'], now)).toThrow('--pr は必須')
      expect(() => parseCliArgs(['--pr', 'octo/demo#7'], now)).toThrow('--role')
      expect(() => parseCliArgs(['--pr', 'octo/demo#7', '--role', 'a b'], now)).toThrow('--role')
      expect(() => parseCliArgs(['--pr', 'octo/demo#7', '--role', 'a=b'], now)).toThrow('--role')
      expect(() => parseCliArgs([...base, '--interval', '5'], now)).toThrow('10 秒以上')
      expect(() => parseCliArgs([...base, '--timeout', '-1'], now)).toThrow(UsageError)
      expect(() => parseCliArgs([...base, '--since', 'yesterday'], now)).toThrow('ISO 8601')
      expect(() => parseCliArgs([...base, '--seen', 'issue:1'], now)).toThrow('--seen')
      expect(() => parseCliArgs([...base, '--unknown', 'x'], now)).toThrow(UsageError)
    })

    it('不正な --login と、廃止した --author を UsageError にする', () => {
      expect(() => parseCliArgs([...base, '--login', 'a b'], now)).toThrow('--login')
      expect(() => parseCliArgs([...base, '--author', 'octo'], now)).toThrow(UsageError)
    })
  })

  describe('main', () => {
    it('gh api user が使えないトークンでは --login を求める引数エラーにする', async () => {
      const deps = recordingDeps(async (endpoint) => {
        if (endpoint === 'user') {
          throw new Error('gh: Resource not accessible by integration (HTTP 403)')
        }
        throw new Error(`unexpected endpoint: ${endpoint}`)
      })
      expect(await main(['--pr', 'octo/demo#7', '--role', 'プランナー'], deps)).toBe(EXIT_USAGE)
      expect(deps.err.join('')).toContain('(gh: Resource not accessible by integration (HTTP 403))')
      expect(deps.err.join('')).toContain('--login <呼びかけに使う login> を指定してください')
      expect(deps.out).toEqual([])
    })

    it('--login を指定すれば gh api user を呼ばない', async () => {
      const calls: string[] = []
      const gh = fakeGh(prEndpoints(() => [issueCommentFixture(2, '@octo プランナー 相談')]))
      const deps = recordingDeps(async (endpoint) => {
        calls.push(endpoint)
        return gh(endpoint)
      }, Date.parse(testSince))
      const argv = [
        '--pr',
        'octo/demo#7',
        '--role',
        'プランナー',
        '--login',
        'octo',
        '--timeout',
        '600',
      ]
      expect(await main(argv, deps)).toBe(EXIT_MATCHED)
      expect(calls).not.toContain('user')
    })

    it('引数エラーは usage を出して 2 を返す', async () => {
      const deps = recordingDeps(fakeGh({}))
      expect(await main(['--pr', 'octo/demo#7'], deps)).toBe(EXIT_USAGE)
      expect(deps.err.join('')).toContain('usage: node prwatch.ts')
    })

    it('--login 省略時は gh の認証ユーザーを使い、起動時に注意文言を出す', async () => {
      const deps = recordingDeps(
        fakeGh(prEndpoints(() => [issueCommentFixture(2, '@octo プランナー 相談')])),
        Date.parse(testSince)
      )
      const argv = ['--pr', 'octo/demo#7', '--role', 'プランナー', '--timeout', '600']
      expect(await main(argv, deps)).toBe(EXIT_MATCHED)
      expect(deps.err[0]).toBe(startupWarning({ login: 'octo', pr: testPr, role: 'プランナー' }))
      expect(deps.err[0]).toContain('"プランナー"')
      expect(deps.err[0]).toContain('すべてのアカウントの投稿に反応します')
      expect(deps.err[1]).toContain('"@octo ..."')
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
