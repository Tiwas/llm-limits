import { spawn } from 'child_process'
import { createHmac, timingSafeEqual } from 'crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { homedir, userInfo } from 'os'
import { isAbsolute, join, parse as parsePath, resolve } from 'path'
import { Duplex } from 'stream'
import {
  BaseAgent,
  Client,
  createAgent,
  utils as sshUtils,
  type AgentAuthMethod,
  type ClientChannel,
  type ConnectConfig,
  type IdentityCallback,
  type KnownPublicKeys,
  type ParsedKey,
  type PublicKeyAuthMethod,
  type ServerHostKeyAlgorithm,
  type SignCallback,
  type SigningRequestOptions
} from 'ssh2'

export type CodexRemoteAccountId = 'a' | 'b'
export type CodexRemoteAccountStatus = 'connected' | 'authentication-required' | 'unavailable'

export interface CodexRemoteAccountUsage {
  id: CodexRemoteAccountId
  label: string
  status: CodexRemoteAccountStatus
  email: string | null
  plan: string | null
  percent: number
  used: number
  limit: number
  sessionPercent: number
  periodPercent: number
  sessionResetAt: string | null
  periodResetAt: string | null
  availableResetCredits: number | null
  ordinaryUsageAllowed: boolean | null
  error: string | null
}

export interface CodexRemoteUsage {
  source: 'devserver'
  host: 'devserver'
  accounts: CodexRemoteAccountUsage[]
}

export interface CodexRemoteAuthChallenge {
  accountId: CodexRemoteAccountId
  loginId: string
  verificationUrl: string
  userCode: string
}

export interface CodexRemoteAuthResult {
  accountId: CodexRemoteAccountId
  success: boolean
  error: string | null
}

export interface CodexRemoteLoginHandle {
  challenge: CodexRemoteAuthChallenge
  completion: Promise<CodexRemoteAuthResult>
  cancel: () => void
}

interface RemoteProfile {
  id: CodexRemoteAccountId
  label: string
  codexHome: string
}

interface SshTokenContext {
  hostAlias: string
  hostName: string
  port: number
  remoteUser: string
  localUser: string
  homeDir: string
}

interface ResolvedSshHostConfig {
  hostAlias: string
  hostName: string
  hostKeyAlias: string | null
  port: number
  user: string
  identityFiles: string[]
  identitiesOnly: boolean
  identityAgent: string | null
  knownHostsFiles: string[]
  proxyJump: string | null
  proxyCommand: string | null
}

interface ProxyJumpHopSpec {
  hostAlias: string
  user?: string
  port?: number
}

interface KnownHostVerificationSet {
  allowedKeys: Buffer[]
  revokedKeys: Buffer[]
  keyTypes: string[]
}

interface JsonRpcMessage {
  id?: number
  method?: string
  params?: unknown
  result?: unknown
  error?: { message?: string }
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer: NodeJS.Timeout
}

interface AccountReadResult {
  account?: {
    email?: unknown
    planType?: unknown
  } | null
}

interface RateLimitWindow {
  usedPercent?: unknown
  windowDurationMins?: unknown
  resetsAt?: unknown
}

interface RateLimitSnapshot {
  limitId?: unknown
  limitName?: unknown
  primary?: RateLimitWindow | null
  secondary?: RateLimitWindow | null
}

interface RateLimitsReadResult {
  ordinaryUsageAllowed?: unknown
  rateLimits?: RateLimitSnapshot | null
  rateLimitsByLimitId?: Record<string, RateLimitSnapshot | undefined> | null
  rateLimitResetCredits?: {
    availableCount?: unknown
  } | null
}

interface LoginStartResult {
  type?: unknown
  loginId?: unknown
  verificationUrl?: unknown
  userCode?: unknown
}

interface LoginCompletedNotification {
  loginId?: unknown
  success?: unknown
  error?: unknown
}

/**
 * Identifies errors returned by a valid Codex JSON-RPC response.
 */
class CodexRpcRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CodexRpcRequestError'
  }
}

const REMOTE_HOST = 'devserver'
const REMOTE_CODEX_BINARY = '$HOME/.codex/packages/standalone/current/bin/codex'
const SSH_CONNECT_TIMEOUT_MS = 5_000
const SSH_KEEPALIVE_INTERVAL_MS = 30_000
const SSH_KEEPALIVE_COUNT_MAX = 3
const RPC_TIMEOUT_MS = 12_000
const LOGIN_TIMEOUT_MS = 15 * 60 * 1000
const WINDOWS_SSH_AGENT_PIPE = '\\\\.\\pipe\\openssh-ssh-agent'

const REMOTE_PROFILES: Record<CodexRemoteAccountId, RemoteProfile> = {
  a: { id: 'a', label: 'A', codexHome: '$HOME/.codex-account-a' },
  b: { id: 'b', label: 'B', codexHome: '$HOME/.codex-account-b' }
}

/**
 * Converts an unknown error into a short message safe for logs and UI display.
 *
 * @param {unknown} error - Error value from SSH or the Codex app-server.
 * @returns {string} Sanitized single-line error text.
 *
 * Called by:
 *   - isAuthenticationError(), readRemoteAccount(), CodexRpcSession, beginDevserverCodexLogin()
 *
 * Calls:
 *   - None
 */
function sanitizeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error || 'Unknown error')
  return raw.replace(/[\r\n]+/g, ' ').trim().slice(0, 240) || 'Unknown error'
}

/**
 * Checks whether an app-server failure indicates missing or expired authentication.
 *
 * @param {unknown} error - Error returned by the remote account request.
 * @returns {boolean} True when reauthentication is the appropriate user action.
 *
 * Called by:
 *   - readRemoteAccount()
 *
 * Calls:
 *   - sanitizeErrorMessage()
 */
function isAuthenticationError(error: unknown): boolean {
  if (!(error instanceof CodexRpcRequestError)) return false
  return /auth|credential|expired|forbidden|login|token|unauthori[sz]ed|\b401\b|\b403\b/i.test(
    sanitizeErrorMessage(error)
  )
}

/**
 * Bounds a rate-limit percentage to the range supported by the monitor ring.
 *
 * @param {unknown} value - Raw percentage from the app-server response.
 * @returns {number} A finite percentage between zero and one hundred.
 *
 * Called by:
 *   - readRemoteAccount()
 *
 * Calls:
 *   - None
 */
function clampPercent(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 0
  return Math.min(100, Math.max(0, parsed))
}

/**
 * Converts a Unix timestamp from the app-server into an ISO timestamp.
 *
 * @param {unknown} value - Timestamp expressed in seconds.
 * @returns {string | null} ISO timestamp or null when unavailable.
 *
 * Called by:
 *   - readRemoteAccount()
 *
 * Calls:
 *   - None
 */
function normalizeResetAt(value: unknown): string | null {
  const seconds = Number(value)
  if (!Number.isFinite(seconds) || seconds <= 0) return null
  return new Date(seconds * 1000).toISOString()
}

/**
 * Expands supported OpenSSH `%` tokens in a single pass.
 *
 * @param {string} rawValue - Raw path or directive value that may contain `%` tokens.
 * @param {SshTokenContext} context - Resolved host, port, and user values.
 * @returns {string} Value with supported OpenSSH tokens expanded.
 *
 * Called by:
 *   - expandLocalSshPath()
 *
 * Calls:
 *   - None
 */
function expandSshTokens(rawValue: string, context: SshTokenContext): string {
  return rawValue.replace(/%(.)/g, (match, token: string) => {
    switch (token) {
      case '%':
        return '%'
      case 'd':
        return context.homeDir
      case 'h':
        return context.hostName
      case 'n':
        return context.hostAlias
      case 'p':
        return String(context.port)
      case 'r':
        return context.remoteUser
      case 'u':
        return context.localUser
      default:
        return match
    }
  })
}

/**
 * Expands OpenSSH tokens and leading `~` into an absolute local filesystem path.
 *
 * @param {string} rawPath - Path string from `~/.ssh/config`.
 * @param {string} sshDir - Base `~/.ssh` directory for relative paths.
 * @param {SshTokenContext} [tokenContext] - Optional resolved host/user context for `%` token expansion.
 * @returns {string} Resolved absolute path on the local host.
 *
 * Called by:
 *   - parseSshConfigFile(), resolveSshHostConfig()
 *
 * Calls:
 *   - expandSshTokens(), homedir(), resolve(), isAbsolute()
 */
function expandLocalSshPath(rawPath: string, sshDir: string, tokenContext?: SshTokenContext): string {
  const unquoted = rawPath.trim().replace(/^"(.*)"$/, '$1')
  const expanded = tokenContext ? expandSshTokens(unquoted, tokenContext) : unquoted
  const home = tokenContext?.homeDir ?? homedir()
  if (expanded === '~') return home
  if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    return join(home, expanded.slice(2))
  }
  return isAbsolute(expanded) ? expanded : resolve(sshDir, expanded)
}

/**
 * Tests a candidate host string against an OpenSSH glob pattern (`*` and `?`).
 *
 * @param {string} candidate - Lowercase host name or `[host]:port` string.
 * @param {string} pattern - Lowercase OpenSSH pattern without leading `!`.
 * @returns {boolean} True when the candidate matches the wildcard pattern.
 *
 * Called by:
 *   - matchesHostPatterns(), matchesKnownHostField()
 *
 * Calls:
 *   - None
 */
function matchesWildcard(candidate: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`).test(candidate)
}

/**
 * Evaluates an OpenSSH pattern list supporting positive and `!`-negated patterns.
 *
 * @param {string} candidate - String value to test.
 * @param {string[]} patterns - Pattern tokens from `Host`, `Match`, or `known_hosts`.
 * @param {boolean} [caseInsensitive=true] - Whether to compare case-insensitively.
 * @returns {boolean} True when at least one positive pattern matches and no negated pattern matches.
 *
 * Called by:
 *   - matchesHostPatterns(), evaluateSshMatchClause()
 *
 * Calls:
 *   - matchesWildcard()
 */
function matchesPatternList(candidate: string, patterns: string[], caseInsensitive = true): boolean {
  const normalizedCandidate = caseInsensitive ? candidate.toLowerCase() : candidate
  let matched = false

  for (const rawPattern of patterns) {
    const trimmed = rawPattern.trim()
    const pattern = caseInsensitive ? trimmed.toLowerCase() : trimmed
    if (!pattern) continue
    if (pattern.startsWith('!')) {
      if (matchesWildcard(normalizedCandidate, pattern.slice(1))) return false
      continue
    }
    if (matchesWildcard(normalizedCandidate, pattern)) {
      matched = true
    }
  }

  return matched
}

/**
 * Evaluates an OpenSSH host pattern list supporting positive and `!`-negated patterns.
 *
 * @param {string} candidate - Host alias or address to test.
 * @param {string[]} patterns - Pattern tokens from `Host` or `known_hosts`.
 * @returns {boolean} True when at least one positive pattern matches and no negated pattern matches.
 *
 * Called by:
 *   - parseSshConfigFile(), matchesKnownHostField()
 *
 * Calls:
 *   - matchesPatternList()
 */
function matchesHostPatterns(candidate: string, patterns: string[]): boolean {
  return matchesPatternList(candidate, patterns, true)
}

/**
 * Removes inline `#` comments outside double-quoted strings from an OpenSSH config line.
 *
 * @param {string} line - Raw line from an SSH config file.
 * @returns {string} Line text up to the first unquoted `#`.
 *
 * Called by:
 *   - parseSshConfigLine()
 *
 * Calls:
 *   - None
 */
function stripUnquotedSshComment(line: string): string {
  let inQuotes = false
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index]
    if (ch === '"') {
      inQuotes = !inQuotes
      continue
    }
    if (!inQuotes && ch === '#') {
      return line.slice(0, index)
    }
  }
  return line
}

/**
 * Splits an OpenSSH directive value into whitespace-separated tokens while preserving double-quoted text.
 *
 * @param {string} rawValue - Directive value after comment stripping.
 * @returns {string[]} Unquoted tokens in order.
 *
 * Called by:
 *   - parseSshConfigFile()
 *
 * Calls:
 *   - None
 */
function splitSshValueTokens(rawValue: string): string[] {
  const tokens: string[] = []
  let current = ''
  let inQuotes = false
  let hasToken = false

  for (let index = 0; index < rawValue.length; index += 1) {
    const ch = rawValue[index]
    if (ch === '"') {
      inQuotes = !inQuotes
      hasToken = true
      continue
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }

  if (hasToken) {
    tokens.push(current)
  }

  return tokens
}

/**
 * Splits an OpenSSH config line into a directive key and its comment-stripped value string.
 *
 * @param {string} line - Raw line from an SSH config file.
 * @returns {{ key: string; value: string } | null} Parsed key/value or null for comments/blank lines.
 *
 * Called by:
 *   - parseSshConfigFile()
 *
 * Calls:
 *   - stripUnquotedSshComment()
 */
function parseSshConfigLine(line: string): { key: string; value: string } | null {
  const trimmed = stripUnquotedSshComment(line).trim()
  if (!trimmed) return null

  const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/.exec(trimmed)
  if (!match) return null

  const value = match[2].trim()
  if (!value) return null

  return {
    key: match[1].toLowerCase(),
    value
  }
}

/**
 * Expands an OpenSSH `Include` pattern (supporting `*` and `?` wildcards across path segments)
 * into matching regular files sorted in lexical order.
 *
 * @param {string} rawPattern - Include path or glob pattern from an SSH config file.
 * @param {string} sshDir - Base `~/.ssh` directory for relative include paths.
 * @returns {string[]} Matching file paths in lexical order.
 *
 * Called by:
 *   - parseSshConfigFile()
 *
 * Calls:
 *   - expandLocalSshPath(), parsePath(), readdirSync(), statSync(), matchesWildcard()
 */
function expandSshIncludePaths(rawPattern: string, sshDir: string): string[] {
  const expanded = expandLocalSshPath(rawPattern, sshDir)
  if (!/[*?]/.test(expanded)) {
    try {
      return statSync(expanded).isFile() ? [expanded] : []
    } catch {
      return []
    }
  }

  const parsed = parsePath(expanded)
  const relativeRemainder = expanded.slice(parsed.root.length)
  const segments = relativeRemainder.split(/[\\/]+/).filter(Boolean)
  const caseInsensitive = process.platform === 'win32'

  let candidates: string[] = [parsed.root]
  for (const segment of segments) {
    const nextCandidates: string[] = []
    const hasWildcard = /[*?]/.test(segment)
    const normalizedPattern = caseInsensitive ? segment.toLowerCase() : segment

    for (const basePath of candidates) {
      if (!hasWildcard) {
        const directPath = join(basePath, segment)
        if (existsSync(directPath)) {
          nextCandidates.push(directPath)
        }
        continue
      }

      let entries: string[]
      try {
        entries = readdirSync(basePath)
      } catch {
        continue
      }

      entries.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
      for (const entry of entries) {
        if (entry.startsWith('.') && !segment.startsWith('.')) continue
        const candidateName = caseInsensitive ? entry.toLowerCase() : entry
        if (matchesWildcard(candidateName, normalizedPattern)) {
          nextCandidates.push(join(basePath, entry))
        }
      }
    }

    candidates = nextCandidates
    if (candidates.length === 0) break
  }

  return candidates
    .filter((candidate) => {
      try {
        return statSync(candidate).isFile()
      } catch {
        return false
      }
    })
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

/**
 * Expands `%%` and `%h` tokens inside an OpenSSH `HostName` value.
 *
 * @param {string} rawHostName - Raw `HostName` directive value.
 * @param {string} hostAlias - Original host alias.
 * @returns {string} Effective hostname for matching and connection.
 *
 * Called by:
 *   - parseSshConfigFile(), resolveSshHostConfig()
 *
 * Calls:
 *   - None
 */
function expandHostNameValue(rawHostName: string, hostAlias: string): string {
  return rawHostName.replace(/%(.)/g, (match, token: string) => {
    if (token === '%') return '%'
    if (token === 'h') return hostAlias
    return match
  })
}

/**
 * Evaluates an OpenSSH `Match` directive against the current resolved host and user context.
 * Supports `all`, `final`, `host`, `originalhost`, `user`, `localuser`, `!` negation, and `key=value` syntax.
 * Unsupported or shell-executing criteria (`canonical`, `exec`, etc.) safely evaluate to non-matching.
 *
 * @param {string[]} tokens - Parsed tokens following the `Match` keyword.
 * @param {{ hostAlias: string; hostName: string; remoteUser: string; localUser: string; finalPass: boolean }} context - Current match evaluation context.
 * @returns {{ matched: boolean; sawFinal: boolean }} Whether the block applies in this pass and whether `final` was present.
 *
 * Called by:
 *   - parseSshConfigFile()
 *
 * Calls:
 *   - matchesPatternList()
 */
function evaluateSshMatchClause(
  tokens: string[],
  context: {
    hostAlias: string
    hostName: string
    remoteUser: string
    localUser: string
    finalPass: boolean
  }
): { matched: boolean; sawFinal: boolean } {
  let sawFinal = false
  let sawCanonical = false
  let matched = true
  let sawCriterion = false

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    const eqIndex = token.indexOf('=')
    const rawKey = eqIndex !== -1 ? token.slice(0, eqIndex) : token
    const inlineValue = eqIndex !== -1 ? token.slice(eqIndex + 1) : undefined
    const negated = rawKey.startsWith('!')
    const key = (negated ? rawKey.slice(1) : rawKey).toLowerCase()

    if (key === 'final') {
      sawFinal = true
      continue
    }

    if (key === 'canonical') {
      sawCanonical = true
      continue
    }

    if (key === 'all') {
      sawCriterion = true
      if (negated) matched = false
      continue
    }

    const value = inlineValue !== undefined ? inlineValue : tokens[index + 1]
    if (inlineValue === undefined) {
      index += 1
    }
    if (value === undefined) {
      matched = false
      break
    }

    sawCriterion = true
    const patterns = value.split(',').filter(Boolean)

    let rawOk = false
    switch (key) {
      case 'host':
        rawOk = matchesPatternList(context.hostName, patterns, true)
        break
      case 'originalhost':
        rawOk = matchesPatternList(context.hostAlias, patterns, true)
        break
      case 'user':
        rawOk = matchesPatternList(context.remoteUser, patterns, false)
        break
      case 'localuser':
        rawOk = matchesPatternList(context.localUser, patterns, process.platform === 'win32')
        break
      default:
        // Do not execute external commands (`exec`) or guess unsupported predicates.
        matched = false
        continue
    }

    const criterionMatched = negated ? !rawOk : rawOk
    if (!criterionMatched) {
      matched = false
    }
  }

  if (sawCanonical || (!sawCriterion && !sawFinal)) {
    return { matched: false, sawFinal }
  }
  if (!context.finalPass && sawFinal) {
    return { matched: false, sawFinal: true }
  }

  return { matched, sawFinal }
}

/**
 * Parses an OpenSSH config file (including wildcard `Include` files and `Match` blocks) into first-match host options.
 * Uses an active call-stack set for include recursion protection so repeated non-cyclic includes re-evaluate in updated context.
 *
 * @param {string} filePath - Absolute path to the SSH config file.
 * @param {string} hostAlias - Fixed SSH host alias to resolve.
 * @param {string} sshDir - Base `~/.ssh` directory.
 * @param {Set<string>} activeStack - Active include call stack used to reject circular includes.
 * @param {{ hostName?: string; hostKeyAlias?: string; port?: number; user?: string; identitiesOnly?: boolean; identityAgent?: string; proxyJump?: string; identityFiles: string[]; knownHostsFiles?: string[]; globalKnownHostsFiles?: string[]; sawFinalMatch: boolean }} state - Accumulated OpenSSH options.
 * @param {{ localUser: string; userOverride?: string; finalPass: boolean; inheritedMatch?: boolean }} options - Pass and user evaluation options.
 * @returns {void}
 *
 * Called by:
 *   - resolveSshHostConfig(), parseSshConfigFile() (recursively for Include)
 *
 * Calls:
 *   - existsSync(), readFileSync(), parseSshConfigLine(), splitSshValueTokens(), matchesHostPatterns(), evaluateSshMatchClause(), expandHostNameValue(), expandSshIncludePaths()
 */
function parseSshConfigFile(
  filePath: string,
  hostAlias: string,
  includeBaseDir: string,
  activeStack: Set<string>,
  state: {
    hostName?: string
    hostKeyAlias?: string
    port?: number
    user?: string
    identitiesOnly?: boolean
    identityAgent?: string
    proxyJump?: string
    proxyCommand?: string
    identityFiles: string[]
    knownHostsFiles?: string[]
    globalKnownHostsFiles?: string[]
    sawFinalMatch: boolean
  },
  options: {
    localUser: string
    userOverride?: string
    finalPass: boolean
    inheritedMatch?: boolean
  }
): void {
  const normalizedFile = resolve(filePath)
  if (activeStack.size >= 16 || activeStack.has(normalizedFile) || !existsSync(normalizedFile)) return
  activeStack.add(normalizedFile)

  try {
    let contents = ''
    try {
      contents = readFileSync(normalizedFile, 'utf8')
    } catch {
      return
    }

    let activeBlockMatches = options.inheritedMatch ?? true

    for (const rawLine of contents.split(/\r?\n/)) {
      const parsed = parseSshConfigLine(rawLine)
      if (!parsed) continue

      const tokens = splitSshValueTokens(parsed.value)
      if (tokens.length === 0) continue

      if (parsed.key === 'host') {
        const hostTarget =
          options.finalPass && state.hostName
            ? expandHostNameValue(state.hostName, hostAlias)
            : hostAlias
        activeBlockMatches = matchesHostPatterns(hostTarget, tokens)
        continue
      }

      if (parsed.key === 'match') {
        const currentHostName = state.hostName ? expandHostNameValue(state.hostName, hostAlias) : hostAlias
        const currentRemoteUser = options.userOverride ?? state.user ?? options.localUser
        const evaluation = evaluateSshMatchClause(tokens, {
          hostAlias,
          hostName: currentHostName,
          remoteUser: currentRemoteUser,
          localUser: options.localUser,
          finalPass: options.finalPass
        })
        if (evaluation.sawFinal) {
          state.sawFinalMatch = true
        }
        activeBlockMatches = evaluation.matched
        continue
      }

      if (!activeBlockMatches) continue

      switch (parsed.key) {
        case 'include': {
          for (const target of tokens) {
            for (const includeFile of expandSshIncludePaths(target, includeBaseDir)) {
              parseSshConfigFile(includeFile, hostAlias, includeBaseDir, activeStack, state, {
                ...options,
                inheritedMatch: activeBlockMatches
              })
            }
          }
          break
        }
        case 'hostname':
          if (!state.hostName) state.hostName = tokens[0]
          break
        case 'hostkeyalias':
          if (!state.hostKeyAlias) state.hostKeyAlias = tokens[0]
          break
        case 'user':
          if (!state.user) state.user = tokens[0]
          break
        case 'port': {
          if (state.port === undefined) {
            const parsedPort = Number.parseInt(tokens[0], 10)
            if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
              state.port = parsedPort
            }
          }
          break
        }
        case 'identitiesonly':
          if (state.identitiesOnly === undefined) {
            state.identitiesOnly = tokens[0].toLowerCase() === 'yes'
          }
          break
        case 'identityagent':
          if (state.identityAgent === undefined) {
            state.identityAgent = tokens[0]
          }
          break
        case 'proxyjump':
          if (state.proxyJump === undefined && state.proxyCommand === undefined) {
            state.proxyJump = tokens[0]
          }
          break
        case 'proxycommand':
          if (state.proxyCommand === undefined && state.proxyJump === undefined) {
            state.proxyCommand = parsed.value
          }
          break
        case 'identityfile':
          state.identityFiles.push(tokens[0])
          break
        case 'userknownhostsfile':
          if (state.knownHostsFiles === undefined) {
            state.knownHostsFiles = tokens.filter((knownPath) => knownPath.toLowerCase() !== 'none')
          }
          break
        case 'globalknownhostsfile':
          if (state.globalKnownHostsFiles === undefined) {
            state.globalKnownHostsFiles = tokens.filter((knownPath) => knownPath.toLowerCase() !== 'none')
          }
          break
        default:
          break
      }
    }
  } finally {
    activeStack.delete(normalizedFile)
  }
}

/**
 * Resolves connection parameters for an SSH host alias from `~/.ssh/config`.
 *
 * @param {string} hostAlias - SSH host alias such as `devserver` or a jump-host alias.
 * @param {{ user?: string; port?: number }} [overrides] - Explicit user/port overrides from a `ProxyJump` hop.
 * @returns {ResolvedSshHostConfig} Effective host, port, user, keys, proxy jump, and known_hosts paths.
 *
 * Called by:
 *   - resolveSshJumpChain()
 *
 * Calls:
 *   - homedir(), userInfo(), parseSshConfigFile(), expandHostNameValue(), expandLocalSshPath()
 */
function resolveSshHostConfig(
  hostAlias: string,
  overrides?: { user?: string; port?: number }
): ResolvedSshHostConfig {
  const homeDir = homedir()
  const sshDir = join(homeDir, '.ssh')
  const systemSshDir =
    process.platform === 'win32'
      ? join(process.env.ProgramData || 'C:\\ProgramData', 'ssh')
      : '/etc/ssh'

  let localUser = ''
  try {
    localUser = userInfo().username
  } catch {
    localUser = process.env.USERNAME || process.env.USER || ''
  }

  const state: {
    hostName?: string
    hostKeyAlias?: string
    port?: number
    user?: string
    identitiesOnly?: boolean
    identityAgent?: string
    proxyJump?: string
    proxyCommand?: string
    identityFiles: string[]
    knownHostsFiles?: string[]
    globalKnownHostsFiles?: string[]
    sawFinalMatch: boolean
  } = {
    identityFiles: [],
    sawFinalMatch: false
  }

  const userConfigPath = join(sshDir, 'config')
  const systemConfigPath = join(systemSshDir, 'ssh_config')
  const runPass = (finalPass: boolean): void => {
    parseSshConfigFile(userConfigPath, hostAlias, sshDir, new Set<string>(), state, {
      localUser,
      userOverride: overrides?.user,
      finalPass
    })
    parseSshConfigFile(systemConfigPath, hostAlias, systemSshDir, new Set<string>(), state, {
      localUser,
      userOverride: overrides?.user,
      finalPass
    })
  }

  runPass(false)
  if (state.sawFinalMatch) {
    runPass(true)
  }

  const hostName = state.hostName ? expandHostNameValue(state.hostName, hostAlias) : hostAlias
  const port = overrides?.port ?? state.port ?? 22
  const remoteUser = overrides?.user ?? state.user ?? localUser
  const tokenContext: SshTokenContext = {
    hostAlias,
    hostName,
    port,
    remoteUser,
    localUser,
    homeDir
  }

  const expandedIdentityFiles = state.identityFiles.map((rawPath) =>
    expandLocalSshPath(rawPath, sshDir, tokenContext)
  )
  const defaultIdentityFiles = [
    join(sshDir, 'id_ed25519'),
    join(sshDir, 'id_ecdsa'),
    join(sshDir, 'id_rsa')
  ]
  const identitiesOnly = state.identitiesOnly === true
  const identityFiles =
    identitiesOnly && expandedIdentityFiles.length > 0
      ? expandedIdentityFiles
      : [...expandedIdentityFiles, ...defaultIdentityFiles]

  const userKnownHostsFiles =
    state.knownHostsFiles !== undefined
      ? state.knownHostsFiles.map((rawPath) => expandLocalSshPath(rawPath, sshDir, tokenContext))
      : [join(sshDir, 'known_hosts'), join(sshDir, 'known_hosts2')]
  const globalKnownHostsFiles =
    state.globalKnownHostsFiles !== undefined
      ? state.globalKnownHostsFiles.map((rawPath) => expandLocalSshPath(rawPath, systemSshDir, tokenContext))
      : [join(systemSshDir, 'ssh_known_hosts'), join(systemSshDir, 'ssh_known_hosts2')]
  const knownHostsFiles = [...userKnownHostsFiles, ...globalKnownHostsFiles]

  let resolvedIdentityAgent: string | null = null
  if (state.identityAgent) {
    const lowerAgent = state.identityAgent.toLowerCase()
    if (lowerAgent === 'none' || lowerAgent === 'ssh_auth_sock' || state.identityAgent.startsWith('\\\\.\\pipe\\')) {
      resolvedIdentityAgent = state.identityAgent
    } else {
      resolvedIdentityAgent = expandLocalSshPath(state.identityAgent, sshDir, tokenContext)
    }
  }

  const resolvedProxyCommand =
    state.proxyCommand && state.proxyCommand.trim().toLowerCase() !== 'none'
      ? expandSshTokens(state.proxyCommand.trim(), tokenContext)
      : null

  return {
    hostAlias,
    hostName,
    hostKeyAlias: state.hostKeyAlias ?? null,
    port,
    user: remoteUser,
    identityFiles: Array.from(new Set(identityFiles)),
    identitiesOnly,
    identityAgent: resolvedIdentityAgent,
    knownHostsFiles: Array.from(new Set(knownHostsFiles)),
    proxyJump: state.proxyJump ?? null,
    proxyCommand: resolvedProxyCommand
  }
}

/**
 * Parses one `[ssh://][user@]host[:port]` jump-host specification from a `ProxyJump` directive.
 *
 * @param {string} rawHop - Single jump-host hop string.
 * @returns {ProxyJumpHopSpec} Parsed host alias and optional user/port overrides.
 *
 * Called by:
 *   - resolveSshJumpChain()
 *
 * Calls:
 *   - None
 */
function parseProxyJumpHop(rawHop: string): ProxyJumpHopSpec {
  let remaining = rawHop.trim()
  if (remaining.toLowerCase().startsWith('ssh://')) {
    remaining = remaining.slice(6)
  }

  let user: string | undefined
  const atIndex = remaining.indexOf('@')
  if (atIndex !== -1) {
    const candidateUser = remaining.slice(0, atIndex).trim()
    if (candidateUser) user = candidateUser
    remaining = remaining.slice(atIndex + 1)
  }

  let hostAlias = remaining
  let port: number | undefined

  if (remaining.startsWith('[')) {
    const closeBracket = remaining.indexOf(']')
    if (closeBracket === -1) {
      throw new Error(`Invalid ProxyJump host specification: ${rawHop}`)
    }
    hostAlias = remaining.slice(1, closeBracket).trim()
    const portSuffix = remaining.slice(closeBracket + 1)
    if (portSuffix.startsWith(':')) {
      const parsedPort = Number.parseInt(portSuffix.slice(1), 10)
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        throw new Error(`Invalid ProxyJump port in specification: ${rawHop}`)
      }
      port = parsedPort
    }
  } else {
    const firstColon = remaining.indexOf(':')
    const lastColon = remaining.lastIndexOf(':')
    if (firstColon !== -1 && firstColon === lastColon) {
      hostAlias = remaining.slice(0, firstColon).trim()
      const parsedPort = Number.parseInt(remaining.slice(firstColon + 1), 10)
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        throw new Error(`Invalid ProxyJump port in specification: ${rawHop}`)
      }
      port = parsedPort
    }
  }

  if (!hostAlias) {
    throw new Error(`Invalid ProxyJump host specification: ${rawHop}`)
  }

  return { hostAlias, user, port }
}

/**
 * Resolves the full ordered SSH hop chain for a target host, honoring `ProxyJump` directives.
 *
 * @param {string} targetAlias - Target SSH alias such as `devserver`.
 * @param {Set<string>} [visitedAliases] - Visited host aliases used to reject circular jump chains.
 * @param {{ user?: string; port?: number }} [overrides] - Optional user/port overrides for the target hop.
 * @returns {ResolvedSshHostConfig[]} Ordered hop list ending with the target host.
 *
 * Called by:
 *   - DevserverSshPool.connectNewClient(), resolveSshJumpChain() (recursively for nested jump hosts)
 *
 * Calls:
 *   - resolveSshHostConfig(), parseProxyJumpHop()
 */
function resolveSshJumpChain(
  targetAlias: string,
  visitedAliases: Set<string> = new Set<string>(),
  overrides?: { user?: string; port?: number }
): ResolvedSshHostConfig[] {
  const normalizedAlias = targetAlias.toLowerCase()
  if (visitedAliases.has(normalizedAlias)) {
    throw new Error(`Circular ProxyJump configuration detected for ${targetAlias}`)
  }
  if (visitedAliases.size >= 8) {
    throw new Error('ProxyJump chain exceeds maximum supported depth')
  }

  const nextVisited = new Set(visitedAliases)
  nextVisited.add(normalizedAlias)

  const targetConfig = resolveSshHostConfig(targetAlias, overrides)
  if (!targetConfig.proxyJump || targetConfig.proxyJump.toLowerCase() === 'none') {
    return [targetConfig]
  }

  const rawHops = targetConfig.proxyJump
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)

  if (rawHops.length === 0) {
    return [targetConfig]
  }

  const chain: ResolvedSshHostConfig[] = []
  for (let index = 0; index < rawHops.length; index += 1) {
    const hopSpec = parseProxyJumpHop(rawHops[index])
    if (index === 0) {
      chain.push(...resolveSshJumpChain(hopSpec.hostAlias, nextVisited, { user: hopSpec.user, port: hopSpec.port }))
    } else {
      const normalizedHop = hopSpec.hostAlias.toLowerCase()
      if (nextVisited.has(normalizedHop)) {
        throw new Error(`Circular ProxyJump configuration detected for ${hopSpec.hostAlias}`)
      }
      nextVisited.add(normalizedHop)
      chain.push(resolveSshHostConfig(hopSpec.hostAlias, { user: hopSpec.user, port: hopSpec.port }))
    }
  }

  chain.push(targetConfig)
  return chain
}

/**
 * Checks whether an OpenSSH `known_hosts` host field matches any candidate host identifier.
 * Supports plain names, `[host]:port`, wildcard lists, and hashed `|1|<salt>|<hash>` entries.
 *
 * @param {string} hostField - Hostnames field from a `known_hosts` line.
 * @param {string[]} candidates - Normalized host identifiers for the current connection.
 * @returns {boolean} True when the line applies to the target host.
 *
 * Called by:
 *   - loadKnownHostKeys()
 *
 * Calls:
 *   - createHmac(), timingSafeEqual(), matchesHostPatterns()
 */
function matchesKnownHostField(hostField: string, candidates: string[]): boolean {
  if (hostField.startsWith('|1|')) {
    const parts = hostField.split('|')
    if (parts.length !== 4) return false
    const salt = Buffer.from(parts[2], 'base64')
    const expectedHash = Buffer.from(parts[3], 'base64')
    if (salt.length === 0 || expectedHash.length === 0) return false

    return candidates.some((candidate) => {
      const digest = createHmac('sha1', salt).update(candidate).digest()
      return digest.length === expectedHash.length && timingSafeEqual(digest, expectedHash)
    })
  }

  const patterns = hostField.split(',').filter(Boolean)
  return candidates.some((candidate) => matchesHostPatterns(candidate, patterns))
}

/**
 * Loads matching allowed and revoked SSH host keys for a target host from `known_hosts` files.
 *
 * @param {ResolvedSshHostConfig} config - Resolved SSH host configuration.
 * @returns {KnownHostVerificationSet} Allowed keys, revoked keys, and known key types.
 *
 * Called by:
 *   - DevserverSshPool.createConnectConfig()
 *
 * Calls:
 *   - existsSync(), readFileSync(), matchesKnownHostField()
 */
function loadKnownHostKeys(config: ResolvedSshHostConfig): KnownHostVerificationSet {
  const hostNames = config.hostKeyAlias
    ? [config.hostKeyAlias.toLowerCase()]
    : Array.from(new Set([config.hostName.toLowerCase(), config.hostAlias.toLowerCase()]))
  const candidates =
    config.hostKeyAlias
      ? hostNames
      : config.port === 22
        ? [...hostNames, ...hostNames.map((name) => `[${name}]:22`)]
        : hostNames.map((name) => `[${name}]:${config.port}`)

  const allowedKeys: Buffer[] = []
  const revokedKeys: Buffer[] = []
  const keyTypes = new Set<string>()

  for (const filePath of config.knownHostsFiles) {
    if (!existsSync(filePath)) continue
    let contents = ''
    try {
      contents = readFileSync(filePath, 'utf8')
    } catch {
      continue
    }

    for (const rawLine of contents.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#')) continue

      const tokens = line.split(/\s+/)
      let marker: string | null = null
      let offset = 0
      if (tokens[0]?.startsWith('@')) {
        marker = tokens[0].toLowerCase()
        offset = 1
      }

      const hostField = tokens[offset]
      const keyType = tokens[offset + 1]
      const keyBase64 = tokens[offset + 2]
      if (!hostField || !keyType || !keyBase64) continue
      if (marker === '@cert-authority') continue
      if (!matchesKnownHostField(hostField, candidates)) continue

      const keyBlob = Buffer.from(keyBase64, 'base64')
      if (keyBlob.length === 0) continue

      if (marker === '@revoked') {
        revokedKeys.push(keyBlob)
        continue
      }

      allowedKeys.push(keyBlob)
      keyTypes.add(keyType)
    }
  }

  return {
    allowedKeys,
    revokedKeys,
    keyTypes: Array.from(keyTypes)
  }
}

/**
 * Verifies a server host key against the preloaded `known_hosts` key set in constant time.
 *
 * @param {Buffer} serverKey - Raw SSH public key blob sent during handshake.
 * @param {KnownHostVerificationSet} knownKeys - Allowed and revoked keys for this host.
 * @returns {boolean} True only when the server key is explicitly known and not revoked.
 *
 * Called by:
 *   - DevserverSshPool.createConnectConfig()
 *
 * Calls:
 *   - timingSafeEqual()
 */
function verifyKnownHostKey(serverKey: Buffer, knownKeys: KnownHostVerificationSet): boolean {
  const matches = (candidate: Buffer): boolean =>
    candidate.length === serverKey.length && timingSafeEqual(candidate, serverKey)

  if (knownKeys.revokedKeys.some(matches)) return false
  return knownKeys.allowedKeys.some(matches)
}

/**
 * Expands `known_hosts` key types into `ssh2` `serverHostKey` algorithm names in preferred order.
 *
 * @param {string[]} knownKeyTypes - Key types found for the host in `known_hosts`.
 * @returns {ServerHostKeyAlgorithm[] | undefined} Ordered serverHostKey algorithm list or undefined for ssh2 defaults.
 *
 * Called by:
 *   - DevserverSshPool.createConnectConfig()
 *
 * Calls:
 *   - None
 */
function buildServerHostKeyAlgorithms(knownKeyTypes: string[]): ServerHostKeyAlgorithm[] | undefined {
  if (knownKeyTypes.length === 0) return undefined

  const supportedOrder: ServerHostKeyAlgorithm[] = [
    'ssh-ed25519',
    'ecdsa-sha2-nistp256',
    'ecdsa-sha2-nistp384',
    'ecdsa-sha2-nistp521',
    'rsa-sha2-512',
    'rsa-sha2-256',
    'ssh-rsa'
  ]
  const expanded = new Set<string>()
  for (const keyType of knownKeyTypes) {
    if (keyType === 'ssh-rsa') {
      expanded.add('rsa-sha2-512')
      expanded.add('rsa-sha2-256')
      expanded.add('ssh-rsa')
    } else {
      expanded.add(keyType)
    }
  }

  const ordered = supportedOrder.filter((algorithm) => expanded.has(algorithm))
  return ordered.length > 0 ? ordered : undefined
}

/**
 * Extracts unencrypted SSH public key blobs from an OpenSSH v1 private key file header
 * so encrypted keys can still be matched against SSH agent identities even without a `.pub` file.
 *
 * @param {Buffer} rawKey - Raw contents of an OpenSSH private key file.
 * @returns {Buffer[]} Extracted public key blobs in wire format.
 *
 * Called by:
 *   - collectIdentityPublicKeys()
 *
 * Calls:
 *   - None
 */
function extractOpenSshHeaderPublicKeys(rawKey: Buffer): Buffer[] {
  const lines = rawKey.toString('utf8').split(/\r?\n/).map((line) => line.trim())
  const beginIndex = lines.findIndex(
    (line) => line.startsWith('-----') && line.endsWith('-----') && line.includes('OPENSSH') && line.includes('BEGIN')
  )
  if (beginIndex === -1) return []
  const endIndex = lines.findIndex(
    (line, index) =>
      index > beginIndex && line.startsWith('-----') && line.endsWith('-----') && line.includes('END')
  )
  if (endIndex === -1) return []

  const decoded = Buffer.from(lines.slice(beginIndex + 1, endIndex).join(''), 'base64')
  const magic = Buffer.from('openssh-key-v1\0', 'ascii')
  if (decoded.length < magic.length || !decoded.subarray(0, magic.length).equals(magic)) {
    return []
  }

  let offset = magic.length
  const readLengthPrefixed = (): Buffer | null => {
    if (offset + 4 > decoded.length) return null
    const length = decoded.readUInt32BE(offset)
    offset += 4
    if (offset + length > decoded.length) return null
    const slice = decoded.subarray(offset, offset + length)
    offset += length
    return slice
  }

  // Skip ciphername, kdfname, and kdfoptions.
  if (!readLengthPrefixed() || !readLengthPrefixed() || !readLengthPrefixed()) {
    return []
  }

  if (offset + 4 > decoded.length) return []
  const keyCount = decoded.readUInt32BE(offset)
  offset += 4
  if (keyCount === 0 || keyCount > 16) return []

  const publicKeys: Buffer[] = []
  for (let index = 0; index < keyCount; index += 1) {
    const pubBlob = readLengthPrefixed()
    if (!pubBlob) break
    if (pubBlob.length > 0) publicKeys.push(Buffer.from(pubBlob))
  }
  return publicKeys
}

/**
 * Extracts public key blobs associated with one configured `IdentityFile` path
 * from the file itself (including OpenSSH private key headers) and its companion `.pub` file.
 *
 * @param {string} keyPath - Expanded `IdentityFile` path.
 * @param {Buffer | null} rawKey - Pre-read file contents when the primary file exists.
 * @returns {Buffer[]} Public key blobs for matching against SSH agent identities.
 *
 * Called by:
 *   - resolveSshAuthMethods()
 *
 * Calls:
 *   - existsSync(), readFileSync(), sshUtils.parseKey(), extractOpenSshHeaderPublicKeys()
 */
function collectIdentityPublicKeys(keyPath: string, rawKey: Buffer | null): Buffer[] {
  const blobs: Buffer[] = []
  const addBlob = (blob: Buffer): void => {
    if (blob.length === 0) return
    if (blobs.some((existing) => existing.length === blob.length && timingSafeEqual(existing, blob))) return
    blobs.push(blob)
  }

  if (rawKey) {
    const parsed = sshUtils.parseKey(rawKey)
    if (!(parsed instanceof Error)) {
      addBlob(parsed.getPublicSSH())
    } else {
      for (const headerKey of extractOpenSshHeaderPublicKeys(rawKey)) {
        addBlob(headerKey)
      }
    }
  }

  const companionPubPath = keyPath.endsWith('.pub') ? null : `${keyPath}.pub`
  if (companionPubPath && existsSync(companionPubPath)) {
    try {
      const parsedPub = sshUtils.parseKey(readFileSync(companionPubPath))
      if (!(parsedPub instanceof Error)) {
        addBlob(parsedPub.getPublicSSH())
      }
    } catch {
      // Ignore unreadable companion .pub files.
    }
  }

  return blobs
}

/**
 * Extracts the wire-format SSH public key blob from an identity entry returned by an `ssh2` agent.
 * Handles raw buffers/strings, `ParsedKey`, and nested `{ pubKey }` `PublicKeyEntry` wrappers.
 *
 * @param {unknown} entry - Identity entry from `BaseAgent.getIdentities()`.
 * @returns {Buffer | null} Wire-format public key blob or null when unparseable.
 *
 * Called by:
 *   - FilteredSshAgent.getIdentities()
 *
 * Calls:
 *   - sshUtils.parseKey()
 */
function extractAgentKeyBlob(entry: unknown): Buffer | null {
  let current: unknown = entry
  for (let depth = 0; depth < 3 && typeof current === 'object' && current !== null && 'pubKey' in current; depth += 1) {
    current = (current as { pubKey: unknown }).pubKey
  }
  if (typeof current === 'object' && current !== null && 'getPublicSSH' in current) {
    return (current as ParsedKey).getPublicSSH()
  }
  if (typeof current === 'string' || Buffer.isBuffer(current)) {
    const parsed = sshUtils.parseKey(current)
    return parsed instanceof Error ? null : parsed.getPublicSSH()
  }
  return null
}

/**
 * Wraps an `ssh2` SSH agent so `IdentitiesOnly yes` exposes only keys matching configured `IdentityFile`s.
 */
class FilteredSshAgent extends BaseAgent {
  constructor(
    private readonly delegate: BaseAgent,
    private readonly allowedPublicKeys: Buffer[]
  ) {
    super()
  }

  /**
   * Retrieves identities from the underlying agent filtered to configured public keys in priority order.
   *
   * @param {IdentityCallback} cb - Callback receiving matched identities or an agent error.
   * @returns {void}
   *
   * Called by:
   *   - ssh2 AgentContext during authentication
   *
   * Calls:
   *   - delegate.getIdentities(), extractAgentKeyBlob(), timingSafeEqual()
   */
  getIdentities(cb: IdentityCallback): void {
    this.delegate.getIdentities((error, keys) => {
      if (error || !Array.isArray(keys)) {
        cb(error ?? new Error('Failed to retrieve identities from SSH agent'))
        return
      }

      const matched: KnownPublicKeys = []
      for (const allowedBlob of this.allowedPublicKeys) {
        for (const candidate of keys) {
          const candidateBlob = extractAgentKeyBlob(candidate)
          if (candidateBlob && candidateBlob.length === allowedBlob.length && timingSafeEqual(candidateBlob, allowedBlob)) {
            matched.push(candidate)
            break
          }
        }
      }

      cb(null, matched)
    })
  }

  /**
   * Delegates signing requests for an already-filtered identity to the underlying SSH agent.
   *
   * @param {string | Buffer | ParsedKey} pubKey - Selected identity key.
   * @param {Buffer} data - Payload to sign.
   * @param {SigningRequestOptions | SignCallback} optionsOrCb - Optional signing flags or callback.
   * @param {SignCallback} [cb] - Callback when signing options are provided.
   * @returns {void}
   *
   * Called by:
   *   - ssh2 AgentContext during authentication
   *
   * Calls:
   *   - delegate.sign()
   */
  sign(pubKey: string | Buffer | ParsedKey, data: Buffer, options: SigningRequestOptions, cb?: SignCallback): void
  sign(pubKey: string | Buffer | ParsedKey, data: Buffer, cb: SignCallback): void
  sign(
    pubKey: string | Buffer | ParsedKey,
    data: Buffer,
    optionsOrCb: SigningRequestOptions | SignCallback,
    cb?: SignCallback
  ): void {
    if (typeof optionsOrCb === 'function') {
      this.delegate.sign(pubKey, data, optionsOrCb)
      return
    }
    this.delegate.sign(pubKey, data, optionsOrCb, cb)
  }
}

/**
 * Collects all readable unencrypted private key identities followed by the enabled SSH agent
 * so `ssh2` tries every candidate in order if earlier keys are rejected by the server.
 * When `IdentitiesOnly yes` is configured, restricts agent identities to configured `IdentityFile`s.
 *
 * @param {ResolvedSshHostConfig} config - Resolved SSH host configuration.
 * @returns {(PublicKeyAuthMethod | AgentAuthMethod)[]} Ordered non-interactive authentication methods for `ssh2`.
 *
 * Called by:
 *   - DevserverSshPool.createConnectConfig()
 *
 * Calls:
 *   - existsSync(), readFileSync(), sshUtils.parseKey(), collectIdentityPublicKeys(), createAgent(), expandLocalSshPath(), homedir()
 */
function resolveSshAuthMethods(
  config: ResolvedSshHostConfig
): (PublicKeyAuthMethod | AgentAuthMethod)[] {
  const methods: (PublicKeyAuthMethod | AgentAuthMethod)[] = []
  const allowedAgentPublicKeys: Buffer[] = []
  let sawEncryptedKey = false

  const addAllowedAgentKey = (blob: Buffer): void => {
    if (allowedAgentPublicKeys.some((existing) => existing.length === blob.length && timingSafeEqual(existing, blob))) {
      return
    }
    allowedAgentPublicKeys.push(blob)
  }

  for (const keyPath of config.identityFiles) {
    let rawKey: Buffer | null = null
    if (existsSync(keyPath)) {
      try {
        rawKey = readFileSync(keyPath)
      } catch {
        rawKey = null
      }
    }

    let addedDirectPrivateKey = false
    if (rawKey) {
      const parsed = sshUtils.parseKey(rawKey)
      if (parsed instanceof Error) {
        if (/encrypted|passphrase/i.test(parsed.message)) {
          sawEncryptedKey = true
        }
      } else if (parsed.isPrivateKey()) {
        methods.push({
          type: 'publickey',
          username: config.user,
          key: parsed
        })
        addedDirectPrivateKey = true
      }
    }

    if (config.identitiesOnly && !addedDirectPrivateKey) {
      for (const pubBlob of collectIdentityPublicKeys(keyPath, rawKey)) {
        addAllowedAgentKey(pubBlob)
      }
    }
  }

  let agentTarget: string | undefined
  const agentDisabled = config.identityAgent?.toLowerCase() === 'none'
  if (!agentDisabled) {
    if (config.identityAgent && config.identityAgent.toLowerCase() !== 'ssh_auth_sock') {
      agentTarget = config.identityAgent.startsWith('\\\\.\\pipe\\')
        ? config.identityAgent
        : expandLocalSshPath(config.identityAgent, join(homedir(), '.ssh'))
    } else if (process.env.SSH_AUTH_SOCK) {
      agentTarget = process.env.SSH_AUTH_SOCK
    } else if (process.platform === 'win32') {
      agentTarget = WINDOWS_SSH_AGENT_PIPE
    }
  }

  if (agentTarget) {
    if (config.identitiesOnly) {
      if (allowedAgentPublicKeys.length > 0) {
        methods.push({
          type: 'agent',
          username: config.user,
          agent: new FilteredSshAgent(createAgent(agentTarget), allowedAgentPublicKeys)
        })
      }
    } else {
      methods.push({
        type: 'agent',
        username: config.user,
        agent: agentTarget
      })
    }
  }

  if (methods.length === 0) {
    throw new Error(
      sawEncryptedKey
        ? `SSH key for ${config.hostAlias} requires a passphrase or running ssh-agent`
        : `No readable SSH identity key found for ${config.hostAlias}`
    )
  }

  return methods
}

/**
 * Selects the primary Codex quota snapshot from a multi-limit response.
 *
 * @param {RateLimitsReadResult['rateLimitsByLimitId']} limits - Limits keyed by backend limit ID.
 * @param {RateLimitSnapshot | null | undefined} fallback - Backward-compatible single snapshot.
 * @returns {RateLimitSnapshot | null} Main Codex snapshot when present.
 *
 * Called by:
 *   - readRemoteAccount()
 *
 * Calls:
 *   - None
 */
function selectCodexSnapshot(
  limits: RateLimitsReadResult['rateLimitsByLimitId'],
  fallback: RateLimitSnapshot | null | undefined
): RateLimitSnapshot | null {
  if (!limits || typeof limits !== 'object') return fallback ?? null
  if (limits.codex) return limits.codex
  const snapshots = Object.values(limits).filter((value): value is RateLimitSnapshot => Boolean(value))
  return snapshots.find((snapshot) => snapshot.limitName == null) ?? snapshots[0] ?? fallback ?? null
}

/**
 * Orders quota windows so the shorter window is shown as session and the longer as period.
 *
 * @param {RateLimitSnapshot} snapshot - Main Codex rate-limit snapshot.
 * @returns {{ session: RateLimitWindow; period: RateLimitWindow } | null} Display windows.
 *
 * Called by:
 *   - readRemoteAccount()
 *
 * Calls:
 *   - None
 */
function selectDisplayWindows(
  snapshot: RateLimitSnapshot
): { session: RateLimitWindow; period: RateLimitWindow } | null {
  const windows = [snapshot.primary, snapshot.secondary]
    .filter((value): value is RateLimitWindow => Boolean(value))
    .sort((left, right) => Number(left.windowDurationMins || 0) - Number(right.windowDurationMins || 0))

  if (windows.length === 0) return null
  return { session: windows[0], period: windows[windows.length - 1] }
}

/**
 * Creates a fixed account result for an unavailable or unauthenticated remote profile.
 *
 * @param {RemoteProfile} profile - Fixed account profile.
 * @param {CodexRemoteAccountStatus} status - Failure category for the UI.
 * @param {string} error - User-facing failure detail.
 * @returns {CodexRemoteAccountUsage} Normalized account result.
 *
 * Called by:
 *   - readRemoteAccount()
 *
 * Calls:
 *   - None
 */
function createFailureResult(
  profile: RemoteProfile,
  status: CodexRemoteAccountStatus,
  error: string
): CodexRemoteAccountUsage {
  return {
    id: profile.id,
    label: profile.label,
    status,
    email: null,
    plan: null,
    percent: 0,
    used: 0,
    limit: 100,
    sessionPercent: 0,
    periodPercent: 0,
    sessionResetAt: null,
    periodResetAt: null,
    availableResetCredits: null,
    ordinaryUsageAllowed: null,
    error
  }
}

/**
 * Launches a user-configured OpenSSH `ProxyCommand` hidden (`windowsHide: true`) and adapts its
 * stdio streams into a `Duplex` socket suitable for `ssh2`'s `ConnectConfig.sock`.
 * Only invoked when the local SSH config explicitly specifies a non-`none` `ProxyCommand`.
 *
 * @param {string} command - Token-expanded `ProxyCommand` from `~/.ssh/config`.
 * @returns {{ sock: Duplex; close: () => void }} Duplex transport stream and teardown callback.
 *
 * Called by:
 *   - DevserverSshPool.connectNewClient()
 *
 * Calls:
 *   - spawn(), sanitizeErrorMessage()
 */
function createProxyCommandTransport(command: string): { sock: Duplex; close: () => void } {
  const executable = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : '/bin/sh'
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command]
  const child = spawn(executable, args, {
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe']
  })

  let closed = false
  const closeChild = (): void => {
    if (closed) return
    closed = true
    try {
      child.stdin.end()
    } catch {
      // Ignore stdin teardown errors.
    }
    try {
      child.kill()
    } catch {
      // Ignore process kill errors.
    }
  }

  let stderrTail = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderrTail = `${stderrTail}${chunk}`.slice(-500)
  })

  const sock = new Duplex({
    read() {
      child.stdout.resume()
    },
    write(chunk, encoding, callback) {
      if (!child.stdin.writable) {
        callback(new Error('ProxyCommand stdin is closed'))
        return
      }
      child.stdin.write(chunk, encoding, callback)
    },
    final(callback) {
      child.stdin.end(() => callback())
    },
    destroy(error, callback) {
      closeChild()
      callback(error)
    }
  })

  child.stdout.on('data', (chunk: Buffer) => {
    if (!sock.push(chunk)) {
      child.stdout.pause()
    }
  })
  child.stdout.on('end', () => {
    if (!sock.destroyed && !sock.readableEnded) {
      sock.push(null)
    }
  })
  child.stdin.on('error', (error) => {
    sock.destroy(error)
  })
  child.on('error', (error) => {
    sock.destroy(error)
  })
  child.on('close', (code) => {
    if (code && code !== 0 && !closed) {
      const detail = sanitizeErrorMessage(stderrTail)
      sock.destroy(
        new Error(detail === 'Unknown error' ? `ProxyCommand exited with code ${code}` : detail)
      )
      return
    }
    if (!sock.destroyed && !sock.readableEnded) {
      sock.push(null)
    }
  })

  return { sock, close: closeChild }
}

/**
 * Manages one pooled, persistent native Node.js SSH connection to `devserver`.
 * Multiplexes isolated `codex app-server` exec channels without spawning OS processes.
 */
class DevserverSshPool {
  private client: Client | null = null
  private jumpClients: Client[] = []
  private proxyCleanups: Array<() => void> = []
  private ready = false
  private connecting: Promise<Client> | null = null
  private connectionEpoch = 0

  /**
   * Opens an SSH exec channel on the pooled connection, reconnecting once if a cached socket went stale.
   *
   * @param {string} command - Fixed remote command string to execute.
   * @returns {Promise<ClientChannel>} Connected SSH exec channel.
   *
   * Called by:
   *   - CodexRpcSession.launch()
   *
   * Calls:
   *   - acquireClient(), execOnClient(), evictClient()
   */
  async openExecChannel(command: string): Promise<ClientChannel> {
    const hadReadyClient = Boolean(this.client && this.ready)
    const client = await this.acquireClient()

    try {
      return await this.execOnClient(client, command)
    } catch (error) {
      if (!hadReadyClient) throw error
      this.evictClient(client)
      const freshClient = await this.acquireClient()
      return this.execOnClient(freshClient, command)
    }
  }

  /**
   * Closes the pooled SSH connection cleanly.
   *
   * @returns {void}
   *
   * Called by:
   *   - closeDevserverCodexConnections()
   *
   * Calls:
   *   - evictClient()
   */
  close(): void {
    this.connectionEpoch += 1
    this.connecting = null
    if (this.client) {
      this.evictClient(this.client)
    }
  }

  /**
   * Returns the ready pooled SSH client or establishes a single shared connection.
   *
   * @returns {Promise<Client>} Ready ssh2 Client instance.
   *
   * Called by:
   *   - openExecChannel()
   *
   * Calls:
   *   - connectNewClient()
   */
  private acquireClient(): Promise<Client> {
    if (this.client && this.ready) {
      return Promise.resolve(this.client)
    }
    if (this.connecting) {
      return this.connecting
    }

    const promise = this.connectNewClient().finally(() => {
      if (this.connecting === promise) {
        this.connecting = null
      }
    })
    this.connecting = promise
    return promise
  }

  /**
   * Builds a verified `ssh2` ConnectConfig for one hop from its resolved SSH settings and `known_hosts`.
   *
   * @param {ResolvedSshHostConfig} resolved - Resolved SSH configuration for this hop.
   * @param {ClientChannel} [sock] - Optional forwarded channel from a preceding `ProxyJump` hop.
   * @returns {ConnectConfig} Verified connection configuration for `ssh2`.
   *
   * Called by:
   *   - connectSingleClient()
   *
   * Calls:
   *   - loadKnownHostKeys(), resolveSshAuthMethods(), buildServerHostKeyAlgorithms(), verifyKnownHostKey()
   */
  private createConnectConfig(resolved: ResolvedSshHostConfig, sock?: Duplex): ConnectConfig {
    const knownKeys = loadKnownHostKeys(resolved)
    if (knownKeys.allowedKeys.length === 0) {
      throw new Error(`No trusted SSH host key found in known_hosts for ${resolved.hostAlias} (${resolved.hostName})`)
    }

    const authMethods = resolveSshAuthMethods(resolved)
    const serverHostKey = buildServerHostKeyAlgorithms(knownKeys.keyTypes)

    return {
      ...(sock ? { sock } : { host: resolved.hostName, port: resolved.port }),
      username: resolved.user,
      authHandler: authMethods,
      readyTimeout: SSH_CONNECT_TIMEOUT_MS,
      keepaliveInterval: SSH_KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: SSH_KEEPALIVE_COUNT_MAX,
      hostVerifier: (key: Buffer) => verifyKnownHostKey(key, knownKeys),
      ...(serverHostKey ? { algorithms: { serverHostKey } } : {})
    }
  }

  /**
   * Connects a single SSH hop (directly or over a forwarded jump-host stream).
   *
   * @param {ResolvedSshHostConfig} resolved - Resolved SSH configuration for the hop.
   * @param {number} epoch - Connection pool epoch to detect concurrent teardown.
   * @param {ClientChannel} [sock] - Optional forwarded channel from the previous jump hop.
   * @returns {Promise<Client>} Ready ssh2 Client instance for this hop.
   *
   * Called by:
   *   - connectNewClient()
   *
   * Calls:
   *   - createConnectConfig()
   */
  private connectSingleClient(
    resolved: ResolvedSshHostConfig,
    epoch: number,
    sock?: Duplex
  ): Promise<Client> {
    let config: ConnectConfig
    try {
      config = this.createConnectConfig(resolved, sock)
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(sanitizeErrorMessage(error)))
    }

    return new Promise<Client>((resolveClient, rejectClient) => {
      const client = new Client()
      let settled = false

      const failBeforeReady = (error: Error): void => {
        if (settled) return
        settled = true
        try {
          client.end()
        } catch {
          // Ignore cleanup errors on failed handshakes.
        }
        rejectClient(error)
      }

      client.once('ready', () => {
        if (settled || epoch !== this.connectionEpoch) {
          failBeforeReady(new Error('SSH connection pool closed'))
          return
        }
        settled = true
        resolveClient(client)
      })

      client.on('error', (error) => {
        failBeforeReady(error)
      })

      client.on('close', () => {
        failBeforeReady(new Error(`SSH connection to ${resolved.hostAlias} closed before handshake completed`))
      })

      try {
        client.connect(config)
      } catch (error) {
        failBeforeReady(error instanceof Error ? error : new Error(sanitizeErrorMessage(error)))
      }
    })
  }

  /**
   * Opens a forwarded TCP stream from a connected jump host to the next hop in a `ProxyJump` chain.
   *
   * @param {Client} jumpClient - Connected jump-host SSH client.
   * @param {string} dstHost - Next hop hostname or IP.
   * @param {number} dstPort - Next hop TCP port.
   * @returns {Promise<ClientChannel>} Forwarded duplex stream for `ssh2`'s `sock` option.
   *
   * Called by:
   *   - connectNewClient()
   *
   * Calls:
   *   - jumpClient.forwardOut()
   */
  private forwardToNextHop(jumpClient: Client, dstHost: string, dstPort: number): Promise<ClientChannel> {
    return new Promise<ClientChannel>((resolveStream, rejectStream) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        rejectStream(new Error(`Timed out forwarding SSH jump connection to ${dstHost}:${dstPort}`))
      }, SSH_CONNECT_TIMEOUT_MS)

      try {
        jumpClient.forwardOut('127.0.0.1', 0, dstHost, dstPort, (error, stream) => {
          clearTimeout(timer)
          if (settled) {
            stream?.close()
            return
          }
          settled = true
          if (error || !stream) {
            rejectStream(error ?? new Error(`Failed to forward SSH jump connection to ${dstHost}:${dstPort}`))
            return
          }
          resolveStream(stream)
        })
      } catch (error) {
        clearTimeout(timer)
        if (!settled) {
          settled = true
          rejectStream(error instanceof Error ? error : new Error(sanitizeErrorMessage(error)))
        }
      }
    })
  }

  /**
   * Establishes a new `ssh2` connection (following any configured `ProxyJump` chain) and wires lifecycle handlers.
   *
   * @returns {Promise<Client>} Resolves once the target SSH authentication and handshake succeed.
   *
   * Called by:
   *   - acquireClient()
   *
   * Calls:
   *   - resolveSshJumpChain(), connectSingleClient(), forwardToNextHop(), closeClients(), evictClient()
   */
  private async connectNewClient(): Promise<Client> {
    const epoch = this.connectionEpoch
    const chain = resolveSshJumpChain(REMOTE_HOST)
    const openedClients: Client[] = []
    const openedProxies: Array<() => void> = []

    try {
      const firstHop = chain[0]
      let firstSock: Duplex | undefined
      if (firstHop.proxyCommand) {
        const proxyTransport = createProxyCommandTransport(firstHop.proxyCommand)
        openedProxies.push(proxyTransport.close)
        firstSock = proxyTransport.sock
      }

      let currentClient = await this.connectSingleClient(firstHop, epoch, firstSock)
      openedClients.push(currentClient)

      for (let index = 1; index < chain.length; index += 1) {
        if (epoch !== this.connectionEpoch) {
          throw new Error('SSH connection pool closed')
        }
        const nextHop = chain[index]
        const forwardedSock = await this.forwardToNextHop(currentClient, nextHop.hostName, nextHop.port)
        try {
          currentClient = await this.connectSingleClient(nextHop, epoch, forwardedSock)
        } catch (error) {
          try {
            forwardedSock.close()
          } catch {
            // Ignore cleanup errors on failed jump streams.
          }
          throw error
        }
        openedClients.push(currentClient)
      }

      if (epoch !== this.connectionEpoch) {
        throw new Error('SSH connection pool closed')
      }

      const targetClient = openedClients[openedClients.length - 1]
      const intermediateClients = openedClients.slice(0, -1)
      this.client = targetClient
      this.jumpClients = intermediateClients
      this.proxyCleanups = openedProxies
      this.ready = true

      const onChainDisconnect = (): void => {
        if (this.client === targetClient) {
          this.evictClient(targetClient)
        }
      }

      for (const hopClient of openedClients) {
        hopClient.on('error', onChainDisconnect)
        hopClient.on('close', onChainDisconnect)
        hopClient.on('end', onChainDisconnect)
      }

      return targetClient
    } catch (error) {
      this.closeClients(openedClients)
      this.runCleanups(openedProxies)
      throw error
    }
  }

  /**
   * Runs `client.exec()` with a timeout guard and returns the opened `ClientChannel`.
   *
   * @param {Client} client - Ready ssh2 client.
   * @param {string} command - Fixed remote command string.
   * @returns {Promise<ClientChannel>} Connected SSH exec channel.
   *
   * Called by:
   *   - openExecChannel()
   *
   * Calls:
   *   - client.exec()
   */
  private execOnClient(client: Client, command: string): Promise<ClientChannel> {
    return new Promise<ClientChannel>((resolveChannel, rejectChannel) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        rejectChannel(new Error(`Timed out opening remote SSH channel on ${REMOTE_HOST}`))
      }, SSH_CONNECT_TIMEOUT_MS)

      try {
        client.exec(command, (error, channel) => {
          clearTimeout(timer)
          if (settled) {
            channel?.close()
            return
          }
          settled = true
          if (error || !channel) {
            rejectChannel(error ?? new Error('Failed to open remote SSH channel'))
            return
          }
          resolveChannel(channel)
        })
      } catch (error) {
        clearTimeout(timer)
        if (!settled) {
          settled = true
          rejectChannel(error instanceof Error ? error : new Error(sanitizeErrorMessage(error)))
        }
      }
    })
  }

  /**
   * Safely ends an array of SSH clients in reverse hop order (target first, then jump hosts).
   *
   * @param {Client[]} clients - Clients to close.
   * @returns {void}
   *
   * Called by:
   *   - connectNewClient(), evictClient()
   *
   * Calls:
   *   - client.end()
   */
  private closeClients(clients: Client[]): void {
    for (let index = clients.length - 1; index >= 0; index -= 1) {
      try {
        clients[index].end()
      } catch {
        // Ignore errors while tearing down stale SSH clients.
      }
    }
  }

  /**
   * Executes proxy teardown callbacks safely.
   *
   * @param {Array<() => void>} cleanups - Cleanup callbacks for any active ProxyCommand processes.
   * @returns {void}
   *
   * Called by:
   *   - connectNewClient(), evictClient()
   *
   * Calls:
   *   - Each cleanup callback
   */
  private runCleanups(cleanups: Array<() => void>): void {
    for (const cleanup of cleanups) {
      try {
        cleanup()
      } catch {
        // Ignore teardown errors on proxy processes.
      }
    }
  }

  /**
   * Removes and closes a specific SSH client instance along with any associated jump-host clients.
   *
   * @param {Client} client - Target client to evict from the pool.
   * @returns {void}
   *
   * Called by:
   *   - openExecChannel(), close(), connectNewClient() disconnect handlers
   *
   * Calls:
   *   - closeClients(), runCleanups()
   */
  private evictClient(client: Client): void {
    if (this.client === client) {
      const chainToClose = [...this.jumpClients, client]
      const cleanupsToRun = this.proxyCleanups
      this.client = null
      this.jumpClients = []
      this.proxyCleanups = []
      this.ready = false
      this.closeClients(chainToClose)
      this.runCleanups(cleanupsToRun)
      return
    }
    this.closeClients([client])
  }
}

const sshPool = new DevserverSshPool()

/**
 * Maintains one newline-delimited JSON-RPC session over an isolated `ssh2` exec channel.
 */
class CodexRpcSession {
  private channel: ClientChannel | null = null
  private stdoutBuffer = ''
  private stderrBuffer = ''
  private exitCode: number | null = null
  private nextId = 1
  private pending = new Map<number, PendingRequest>()
  private notificationListeners = new Set<(message: JsonRpcMessage) => void>()
  private closeListeners = new Set<(error: Error) => void>()
  private closed = false

  constructor(private readonly profile: RemoteProfile) {}

  /**
   * Starts the remote app-server and completes its initialization handshake.
   *
   * @returns {Promise<void>} Resolves when the session accepts requests.
   *
   * Called by:
   *   - readRemoteAccount(), beginDevserverCodexLogin()
   *
   * Calls:
   *   - launch(), request(), notify()
   */
  async initialize(): Promise<void> {
    await this.launch()
    await this.request('initialize', {
      clientInfo: { name: 'llm-limits', version: '1' }
    })
    this.notify('initialized', {})
  }

  /**
   * Sends a JSON-RPC request and waits for the matching response.
   *
   * @template T
   * @param {string} method - Codex app-server method.
   * @param {unknown} params - JSON-serializable request parameters.
   * @returns {Promise<T>} Parsed method result.
   *
   * Called by:
   *   - initialize(), readRemoteAccount(), beginDevserverCodexLogin()
   *
   * Calls:
   *   - channel.write()
   */
  request<T>(method: string, params?: unknown): Promise<T> {
    if (!this.channel || this.closed || !this.channel.writable) {
      return Promise.reject(new Error('Remote Codex session is not available'))
    }

    const id = this.nextId
    this.nextId += 1

    return new Promise<T>((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectRequest(new Error(`Timed out while waiting for ${method}`))
      }, RPC_TIMEOUT_MS)

      this.pending.set(id, {
        resolve: (value) => resolveRequest(value as T),
        reject: rejectRequest,
        timer
      })

      this.channel?.write(`${JSON.stringify({ id, method, params })}\n`)
    })
  }

  /**
   * Subscribes to app-server notifications such as login completion.
   *
   * @param {(message: JsonRpcMessage) => void} listener - Notification callback.
   * @returns {() => void} Unsubscribe callback.
   *
   * Called by:
   *   - beginDevserverCodexLogin()
   *
   * Calls:
   *   - None
   */
  onNotification(listener: (message: JsonRpcMessage) => void): () => void {
    this.notificationListeners.add(listener)
    return () => this.notificationListeners.delete(listener)
  }

  /**
   * Subscribes to unexpected SSH channel or app-server termination.
   *
   * @param {(error: Error) => void} listener - Close callback.
   * @returns {() => void} Unsubscribe callback.
   *
   * Called by:
   *   - beginDevserverCodexLogin()
   *
   * Calls:
   *   - None
   */
  onClose(listener: (error: Error) => void): () => void {
    this.closeListeners.add(listener)
    return () => this.closeListeners.delete(listener)
  }

  /**
   * Ends the isolated SSH exec channel, which closes its remote app-server while keeping the SSH pool alive.
   *
   * @returns {void}
   *
   * Called by:
   *   - readRemoteAccount(), beginDevserverCodexLogin()
   *
   * Calls:
   *   - fail(), channel.end(), channel.signal(), channel.close()
   */
  close(): void {
    if (this.closed) return
    this.fail(new Error('Remote Codex session closed'))
    if (!this.channel) return
    try {
      this.channel.end()
    } catch {
      // Ignore write-after-end during channel teardown.
    }
    try {
      this.channel.signal('TERM')
    } catch {
      // Ignore servers that do not accept SSH signal requests.
    }
    try {
      this.channel.close()
    } catch {
      // Ignore already-closed channels.
    }
  }

  /**
   * Opens a fixed `exec` channel for the selected remote profile on the pooled SSH client.
   *
   * @returns {Promise<void>} Resolves after the remote channel opens.
   *
   * Called by:
   *   - initialize()
   *
   * Calls:
   *   - sshPool.openExecChannel()
   */
  private async launch(): Promise<void> {
    const remoteCommand = `CODEX_HOME=${this.profile.codexHome} exec ${REMOTE_CODEX_BINARY} app-server --stdio`
    const channel = await sshPool.openExecChannel(remoteCommand)
    this.channel = channel

    channel.setEncoding('utf8')
    channel.stderr.setEncoding('utf8')
    channel.on('data', (chunk: string | Buffer) => this.handleStdout(String(chunk)))
    channel.stderr.on('data', (chunk: string | Buffer) => {
      this.stderrBuffer = `${this.stderrBuffer}${String(chunk)}`.slice(-2_000)
    })
    channel.on('exit', (code: number | null) => {
      if (typeof code === 'number') this.exitCode = code
    })
    channel.on('error', (error: Error) => this.handleTransportError(error))
    channel.on('close', () => this.handleClose(this.exitCode))
  }

  /**
   * Writes a JSON-RPC notification to the active app-server session.
   *
   * @param {string} method - Notification method.
   * @param {unknown} params - JSON-serializable notification parameters.
   * @returns {void}
   *
   * Called by:
   *   - initialize()
   *
   * Calls:
   *   - channel.write()
   */
  private notify(method: string, params: unknown): void {
    this.channel?.write(`${JSON.stringify({ method, params })}\n`)
  }

  /**
   * Splits streamed stdout into complete JSON lines and parses each message.
   *
   * @param {string} chunk - New stdout text from the SSH channel.
   * @returns {void}
   *
   * Called by:
   *   - launch() data listener
   *
   * Calls:
   *   - handleMessage()
   */
  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk
    const lines = this.stdoutBuffer.split(/\r?\n/)
    this.stdoutBuffer = lines.pop() ?? ''

    for (const line of lines) {
      if (!line.trim()) continue
      try {
        this.handleMessage(JSON.parse(line) as JsonRpcMessage)
      } catch {
        // Ignore non-protocol output without echoing it, because remote output is untrusted.
      }
    }
  }

  /**
   * Routes a parsed JSON-RPC response or notification to its listener.
   *
   * @param {JsonRpcMessage} message - Parsed app-server message.
   * @returns {void}
   *
   * Called by:
   *   - handleStdout()
   *
   * Calls:
   *   - Pending request callbacks and notification listeners
   */
  private handleMessage(message: JsonRpcMessage): void {
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id)
      if (!pending) return
      clearTimeout(pending.timer)
      this.pending.delete(message.id)
      if (message.error) {
        pending.reject(new CodexRpcRequestError(message.error.message || 'Remote Codex request failed'))
      } else {
        pending.resolve(message.result)
      }
      return
    }

    if (message.method) {
      for (const listener of this.notificationListeners) listener(message)
    }
  }

  /**
   * Rejects pending work and reports an unexpected remote channel exit.
   *
   * @param {number | null} code - Remote process exit code when available.
   * @returns {void}
   *
   * Called by:
   *   - launch() close listener
   *
   * Calls:
   *   - sanitizeErrorMessage(), fail()
   */
  private handleClose(code: number | null): void {
    const detail = sanitizeErrorMessage(this.stderrBuffer)
    const error = new Error(
      detail === 'Unknown error' ? `Remote Codex session closed with code ${code ?? 'unknown'}` : detail
    )

    this.fail(error)
  }

  /**
   * Converts SSH channel stream errors into an ordinary unavailable-account result.
   *
   * @param {Error} error - Error emitted by the SSH exec channel.
   * @returns {void}
   *
   * Called by:
   *   - launch() error listener
   *
   * Calls:
   *   - sanitizeErrorMessage(), fail(), channel.close()
   */
  private handleTransportError(error: Error): void {
    this.fail(new Error(sanitizeErrorMessage(error)))
    try {
      this.channel?.close()
    } catch {
      // Ignore cleanup errors on failed channels.
    }
  }

  /**
   * Rejects pending requests and notifies listeners exactly once for a failed session.
   *
   * @param {Error} error - Sanitized session failure.
   * @returns {void}
   *
   * Called by:
   *   - close(), handleClose(), handleTransportError()
   *
   * Calls:
   *   - Pending reject callbacks and close listeners
   */
  private fail(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()

    if (this.closed) return
    this.closed = true
    for (const listener of this.closeListeners) listener(error)
  }
}

/**
 * Reads one devserver account without refreshing tokens or changing the shared auth link.
 *
 * @param {RemoteProfile} profile - Fixed account A or B profile.
 * @returns {Promise<CodexRemoteAccountUsage>} Normalized identity, quota, and reset-credit data.
 *
 * Called by:
 *   - getDevserverCodexUsage()
 *
 * Calls:
 *   - CodexRpcSession.initialize(), CodexRpcSession.request(), selectCodexSnapshot(), selectDisplayWindows()
 */
async function readRemoteAccount(profile: RemoteProfile): Promise<CodexRemoteAccountUsage> {
  const session = new CodexRpcSession(profile)

  try {
    await session.initialize()
    const accountResult = await session.request<AccountReadResult>('account/read', { refreshToken: false })
    const account = accountResult?.account
    if (!account) {
      return createFailureResult(profile, 'authentication-required', 'Account login is missing or expired')
    }

    let rateLimits: RateLimitsReadResult
    try {
      rateLimits = await session.request<RateLimitsReadResult>('account/rateLimits/read')
    } catch (error) {
      const status = isAuthenticationError(error) ? 'authentication-required' : 'unavailable'
      const failure = createFailureResult(profile, status, sanitizeErrorMessage(error))
      failure.email = typeof account.email === 'string' ? account.email : null
      failure.plan = typeof account.planType === 'string' ? account.planType : null
      return failure
    }

    const snapshot = selectCodexSnapshot(rateLimits.rateLimitsByLimitId, rateLimits.rateLimits)
    const windows = snapshot ? selectDisplayWindows(snapshot) : null
    if (!windows) {
      const failure = createFailureResult(profile, 'unavailable', 'Quota data is unavailable')
      failure.email = typeof account.email === 'string' ? account.email : null
      failure.plan = typeof account.planType === 'string' ? account.planType : null
      return failure
    }

    const sessionPercent = clampPercent(windows.session.usedPercent)
    const periodPercent = clampPercent(windows.period.usedPercent)
    const resetCount = Number(rateLimits.rateLimitResetCredits?.availableCount)

    return {
      id: profile.id,
      label: profile.label,
      status: 'connected',
      email: typeof account.email === 'string' ? account.email : null,
      plan: typeof account.planType === 'string' ? account.planType : null,
      percent: sessionPercent,
      used: sessionPercent,
      limit: 100,
      sessionPercent,
      periodPercent,
      sessionResetAt: normalizeResetAt(windows.session.resetsAt),
      periodResetAt: normalizeResetAt(windows.period.resetsAt),
      availableResetCredits: Number.isFinite(resetCount) ? Math.max(0, Math.trunc(resetCount)) : null,
      ordinaryUsageAllowed:
        typeof rateLimits.ordinaryUsageAllowed === 'boolean' ? rateLimits.ordinaryUsageAllowed : null,
      error: null
    }
  } catch (error) {
    const status = isAuthenticationError(error) ? 'authentication-required' : 'unavailable'
    return createFailureResult(profile, status, sanitizeErrorMessage(error))
  } finally {
    session.close()
  }
}

/**
 * Reads both fixed devserver accounts in parallel through isolated app-server sessions.
 *
 * @returns {Promise<CodexRemoteUsage>} Account A/B quota snapshot for the renderer.
 *
 * Called by:
 *   - pollUsage() in src/main/index.ts
 *
 * Calls:
 *   - readRemoteAccount()
 */
export async function getDevserverCodexUsage(): Promise<CodexRemoteUsage> {
  const accounts = await Promise.all([
    readRemoteAccount(REMOTE_PROFILES.a),
    readRemoteAccount(REMOTE_PROFILES.b)
  ])
  return { source: 'devserver', host: REMOTE_HOST, accounts }
}

/**
 * Closes the pooled native SSH connection to `devserver`.
 *
 * @returns {void}
 *
 * Called by:
 *   - before-quit handler and settings toggle in src/main/index.ts
 *
 * Calls:
 *   - sshPool.close()
 */
export function closeDevserverCodexConnections(): void {
  sshPool.close()
}

/**
 * Starts a device-code login against the isolated auth directory for account A or B.
 *
 * @param {CodexRemoteAccountId} accountId - Fixed remote profile identifier.
 * @returns {Promise<CodexRemoteLoginHandle>} Challenge details and asynchronous completion handle.
 *
 * Called by:
 *   - startCodexReauthentication() in src/main/index.ts
 *
 * Calls:
 *   - CodexRpcSession.initialize(), CodexRpcSession.request()
 */
export async function beginDevserverCodexLogin(
  accountId: CodexRemoteAccountId
): Promise<CodexRemoteLoginHandle> {
  const profile = REMOTE_PROFILES[accountId]
  const session = new CodexRpcSession(profile)
  try {
    await session.initialize()
  } catch (error) {
    session.close()
    throw error
  }

  let activeLoginId = ''
  let settled = false
  let timeout: NodeJS.Timeout | null = null
  let resolveCompletion: (result: CodexRemoteAuthResult) => void = () => {}

  const completion = new Promise<CodexRemoteAuthResult>((resolve) => {
    resolveCompletion = resolve
  })

  const finish = (result: CodexRemoteAuthResult): void => {
    if (settled) return
    settled = true
    if (timeout) clearTimeout(timeout)
    session.close()
    resolveCompletion(result)
  }

  session.onNotification((message) => {
    if (message.method !== 'account/login/completed') return
    const params = (message.params || {}) as LoginCompletedNotification
    if (params.loginId !== activeLoginId) return
    finish({
      accountId,
      success: params.success === true,
      error: typeof params.error === 'string' ? params.error : null
    })
  })

  session.onClose((error) => {
    finish({ accountId, success: false, error: sanitizeErrorMessage(error) })
  })

  try {
    const response = await session.request<LoginStartResult>('account/login/start', {
      type: 'chatgptDeviceCode'
    })

    if (
      response.type !== 'chatgptDeviceCode' ||
      typeof response.loginId !== 'string' ||
      typeof response.verificationUrl !== 'string' ||
      typeof response.userCode !== 'string'
    ) {
      throw new Error('Codex did not return a device-code login challenge')
    }

    activeLoginId = response.loginId
    timeout = setTimeout(() => {
      finish({ accountId, success: false, error: 'The authentication request expired' })
    }, LOGIN_TIMEOUT_MS)

    return {
      challenge: {
        accountId,
        loginId: response.loginId,
        verificationUrl: response.verificationUrl,
        userCode: response.userCode
      },
      completion,
      cancel: () => finish({ accountId, success: false, error: 'Authentication was cancelled' })
    }
  } catch (error) {
    session.close()
    throw error
  }
}
