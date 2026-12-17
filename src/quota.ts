import { createHash } from 'node:crypto'
import { OmpCliError } from './omp-cli.ts'
import type {
  DecodedEnvelopeResult,
  EvaluatedEnvelope,
  EvaluatedLimit,
  EvaluatedReport,
  FractionAvailability,
  IdentityStatus,
  OmpLimitScope,
  OmpQuotaAmount,
  OmpQuotaLimit,
  OmpQuotaReport,
  OmpQuotaWindow,
  OmpReportEnvelope,
  OmpReportMetadata,
  OmpSkippedAccount,
  QuotaErrorInfo,
  ResetState,
  StatusBarSummary,
  StatusTone,
  ViewReportMetadata,
  ViewSkippedAccount,
  WeeklyBlockInfo
} from './types.ts'

const PIN_KEY_PATTERN = /^pin_v2_[0-9a-f]{64}$/
const FIVE_HOURS_MS = 5 * 3_600_000
const SEVEN_DAYS_MS = 7 * 24 * 3_600_000

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function clampFraction(value: number): number {
  if (value <= 0) return 0
  if (value >= 1) return 1
  return value
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function isValidPinKey(value: unknown): value is string {
  return typeof value === 'string' && PIN_KEY_PATTERN.test(value)
}

function decodeMetadata(raw: unknown): OmpReportMetadata | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isPlainObject(raw)) return undefined
  const out: OmpReportMetadata = {}
  const email = cleanString(raw.email)
  const accountId = cleanString(raw.accountId)
  const projectId = cleanString(raw.projectId)
  const orgId = cleanString(raw.orgId)
  const orgName = cleanString(raw.orgName)
  const subscriptionPlan = cleanString(raw.subscriptionPlan)
  const planType = cleanString(raw.planType)
  const credentialId = cleanString(raw.credentialId)
  if (email) out.email = email
  if (accountId) out.accountId = accountId
  if (projectId) out.projectId = projectId
  if (orgId) out.orgId = orgId
  if (orgName) out.orgName = orgName
  if (subscriptionPlan) out.subscriptionPlan = subscriptionPlan
  if (planType) out.planType = planType
  if (credentialId) out.credentialId = credentialId
  return out
}

function decodeScope(raw: unknown): OmpLimitScope | null {
  if (!isPlainObject(raw)) return null
  const provider = cleanString(raw.provider)
  const windowId = cleanString(raw.windowId)
  if (!provider || !windowId || typeof raw.shared !== 'boolean') {
    return null
  }
  const scope: OmpLimitScope = {
    provider,
    windowId,
    shared: raw.shared
  }
  const accountId = cleanString(raw.accountId)
  const projectId = cleanString(raw.projectId)
  const orgId = cleanString(raw.orgId)
  if (accountId) scope.accountId = accountId
  if (projectId) scope.projectId = projectId
  if (orgId) scope.orgId = orgId
  return scope
}

function decodeWindow(raw: unknown): OmpQuotaWindow | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isPlainObject(raw)) return undefined
  const win: OmpQuotaWindow = {}
  const id = cleanString(raw.id)
  const label = cleanString(raw.label)
  const resetLabel = cleanString(raw.resetLabel)
  const durationMs = finiteNumber(raw.durationMs)
  const resetsAt = finiteNumber(raw.resetsAt)
  if (id) win.id = id
  if (label) win.label = label
  if (resetLabel) win.resetLabel = resetLabel
  if (durationMs !== undefined && durationMs > 0) win.durationMs = durationMs
  if (resetsAt !== undefined) win.resetsAt = resetsAt
  return win
}

function decodeAmount(raw: unknown): OmpQuotaAmount | null {
  if (!isPlainObject(raw)) return null
  const amount: OmpQuotaAmount = {}
  const used = finiteNumber(raw.used)
  const limit = finiteNumber(raw.limit)
  const remaining = finiteNumber(raw.remaining)
  const usedFraction = finiteNumber(raw.usedFraction)
  const remainingFraction = finiteNumber(raw.remainingFraction)
  const unit = cleanString(raw.unit)
  if (used !== undefined) amount.used = used
  if (limit !== undefined) amount.limit = limit
  if (remaining !== undefined) amount.remaining = remaining
  if (usedFraction !== undefined) amount.usedFraction = usedFraction
  if (remainingFraction !== undefined) amount.remainingFraction = remainingFraction
  if (unit) amount.unit = unit
  return amount
}

function decodeLimit(raw: unknown): OmpQuotaLimit | null {
  if (!isPlainObject(raw)) return null
  const id = cleanString(raw.id)
  const label = cleanString(raw.label)
  const status = cleanString(raw.status)
  const scope = decodeScope(raw.scope)
  const amount = decodeAmount(raw.amount)
  if (!id || !label || !status || !scope || !amount) {
    return null
  }
  const limit: OmpQuotaLimit = {
    id,
    label,
    scope,
    amount,
    status
  }
  if (raw.window !== undefined && raw.window !== null) {
    if (!isPlainObject(raw.window)) return null
    limit.window = decodeWindow(raw.window)
  }
  const confidence = cleanString(raw.confidence)
  if (confidence) limit.confidence = confidence
  return limit
}

function decodeReport(raw: unknown): OmpQuotaReport | null {
  if (!isPlainObject(raw)) return null
  const provider = cleanString(raw.provider)
  const fetchedAt = finiteNumber(raw.fetchedAt)
  if (!provider || fetchedAt === undefined || fetchedAt < 0 || !Array.isArray(raw.limits)) {
    return null
  }
  if (raw.metadata !== undefined && raw.metadata !== null && !isPlainObject(raw.metadata)) {
    return null
  }
  const limits: OmpQuotaLimit[] = []
  for (const rawLimit of raw.limits) {
    const decoded = decodeLimit(rawLimit)
    if (!decoded) {
      return null
    }
    limits.push(decoded)
  }
  return {
    provider,
    fetchedAt,
    metadata: decodeMetadata(raw.metadata),
    limits
  }
}

function decodeSkippedList(raw: unknown): OmpSkippedAccount[] | null {
  if (!Array.isArray(raw)) return null
  const out: OmpSkippedAccount[] = []
  for (const item of raw) {
    if (!isPlainObject(item)) continue
    out.push({
      provider: cleanString(item.provider),
      label: cleanString(item.label),
      reason: cleanString(item.reason),
      metadata: decodeMetadata(item.metadata)
    })
  }
  return out
}

/**
 * Decodes unknown JSON from `omp usage --json --no-extensions`.
 * Discards top-level aggregate `capacity`, marks `partial` if any individual
 * report is invalid, and throws `invalid_schema` on malformed envelopes.
 */
export function decodeOmpEnvelope(rawJson: string): DecodedEnvelopeResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    throw new OmpCliError('invalid_schema', 'OMP usage output is not valid JSON.')
  }

  if (!isPlainObject(parsed)) {
    throw new OmpCliError('invalid_schema', 'OMP usage output must be a JSON object.')
  }

  const generatedAt = finiteNumber(parsed.generatedAt)
  if (generatedAt === undefined || generatedAt < 0 || !Array.isArray(parsed.reports)) {
    throw new OmpCliError('invalid_schema', 'OMP usage output is missing required envelope fields.')
  }

  const accountsWithoutUsage = decodeSkippedList(parsed.accountsWithoutUsage)
  const disabledCredentials = decodeSkippedList(parsed.disabledCredentials)
  if (!accountsWithoutUsage || !disabledCredentials) {
    throw new OmpCliError('invalid_schema', 'OMP usage output has invalid account status lists.')
  }

  let orgPolicyRejectedAccounts: OmpSkippedAccount[] = []
  if (parsed.orgPolicyRejectedAccounts !== undefined) {
    const decoded = decodeSkippedList(parsed.orgPolicyRejectedAccounts)
    if (!decoded) {
      throw new OmpCliError('invalid_schema', 'OMP usage output has invalid orgPolicyRejectedAccounts.')
    }
    orgPolicyRejectedAccounts = decoded
  }

  const reports: OmpQuotaReport[] = []
  let invalidReportCount = 0
  for (const rawReport of parsed.reports) {
    const decoded = decodeReport(rawReport)
    if (decoded) {
      reports.push(decoded)
    } else {
      invalidReportCount += 1
    }
  }

  if (parsed.reports.length > 0 && reports.length === 0) {
    throw new OmpCliError('invalid_schema', 'All quota reports in OMP usage output were invalid.')
  }

  return {
    envelope: {
      generatedAt,
      reports,
      accountsWithoutUsage,
      disabledCredentials,
      orgPolicyRejectedAccounts
    },
    partial: invalidReportCount > 0,
    invalidReportCount
  }
}

/**
 * Computes a comparable remaining fraction in [0, 1] without comparing
 * incompatible raw units across limits or accounts.
 */
export function computeComparableRemainingFraction(amount: OmpQuotaAmount): number | null {
  if (typeof amount.remainingFraction === 'number' && Number.isFinite(amount.remainingFraction)) {
    return clampFraction(amount.remainingFraction)
  }
  if (typeof amount.usedFraction === 'number' && Number.isFinite(amount.usedFraction)) {
    return clampFraction(1 - amount.usedFraction)
  }
  if (
    typeof amount.remaining === 'number' &&
    Number.isFinite(amount.remaining) &&
    typeof amount.limit === 'number' &&
    Number.isFinite(amount.limit) &&
    amount.limit > 0
  ) {
    return clampFraction(amount.remaining / amount.limit)
  }
  if (
    typeof amount.used === 'number' &&
    Number.isFinite(amount.used) &&
    typeof amount.limit === 'number' &&
    Number.isFinite(amount.limit) &&
    amount.limit > 0
  ) {
    return clampFraction(1 - amount.used / amount.limit)
  }
  return null
}

export function classifyAvailability(remainingFraction: number | null): FractionAvailability {
  if (remainingFraction === null) return 'unavailable'
  if (remainingFraction === 0) return 'zero'
  return 'available'
}

export function evaluateResetState(
  window?: OmpQuotaWindow,
  referenceNow = Date.now()
): {
  resetState: ResetState
  resetsAt?: number
  resetPassed?: boolean
  windowLabel?: string
  resetLabel?: string
  durationMs?: number
} {
  if (!window) {
    return { resetState: 'no-window' }
  }
  const windowLabel = cleanString(window.label)
  const resetLabel = cleanString(window.resetLabel)
  const durationMs =
    typeof window.durationMs === 'number' && Number.isFinite(window.durationMs) && window.durationMs > 0
      ? window.durationMs
      : undefined
  if (typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt)) {
    return {
      resetState: 'has-reset',
      resetsAt: window.resetsAt,
      resetPassed: window.resetsAt <= referenceNow,
      windowLabel,
      resetLabel,
      durationMs
    }
  }
  return {
    resetState: 'missing-reset',
    windowLabel,
    resetLabel,
    durationMs
  }
}

export function hasAnyIdentity(metadata?: OmpReportMetadata): boolean {
  if (!metadata) return false
  return Boolean(
    cleanString(metadata.accountId) ||
      cleanString(metadata.email) ||
      cleanString(metadata.orgId) ||
      cleanString(metadata.orgName) ||
      cleanString(metadata.projectId) ||
      cleanString(metadata.credentialId)
  )
}

/**
 * Builds an opaque SHA-256 digest pin key from provider + authoritative
 * account/tenant/identity/credential qualifiers. Never returns raw identities.
 */
export function buildStablePinKey(report: OmpQuotaReport): string | null {
  const provider = cleanString(report.provider)
  if (!provider || !hasAnyIdentity(report.metadata)) {
    return null
  }
  const meta = report.metadata ?? {}
  const orgId = cleanString(meta.orgId) ?? ''
  const tuple = [
    provider,
    cleanString(meta.accountId) ?? '',
    orgId,
    cleanString(meta.projectId) ?? '',
    cleanString(meta.email) ?? '',
    orgId ? '' : (cleanString(meta.orgName) ?? ''),
    cleanString(meta.credentialId) ?? ''
  ]
  const digest = createHash('sha256').update(JSON.stringify(tuple)).digest('hex')
  return `pin_v2_${digest}`
}

function toViewMetadata(meta?: OmpReportMetadata): ViewReportMetadata {
  if (!meta) return {}
  const out: ViewReportMetadata = {}
  if (meta.email) out.email = meta.email
  if (meta.accountId) out.accountId = meta.accountId
  if (meta.projectId) out.projectId = meta.projectId
  if (meta.orgId) out.orgId = meta.orgId
  if (meta.orgName) out.orgName = meta.orgName
  if (meta.subscriptionPlan) out.subscriptionPlan = meta.subscriptionPlan
  if (meta.planType) out.planType = meta.planType
  return out
}

function toViewSkippedList(
  items: readonly OmpSkippedAccount[],
  category: ViewSkippedAccount['category']
): ViewSkippedAccount[] {
  return items.map((item) => {
    const out: ViewSkippedAccount = { category }
    if (item.provider) out.provider = item.provider
    if (item.label) out.label = item.label
    return out
  })
}

function isFiveHourLimit(limit: EvaluatedLimit): boolean {
  if (limit.windowId === '5h' || limit.durationMs === FIVE_HOURS_MS) return true
  return /\b5\s*h\b/i.test(`${limit.id} ${limit.label} ${limit.windowLabel ?? ''}`)
}

function isWeeklyLimit(limit: EvaluatedLimit): boolean {
  if (limit.windowId === '7d' || limit.windowId === 'weekly' || limit.durationMs === SEVEN_DAYS_MS) {
    return true
  }
  return /\b(7\s*d|weekly)\b/i.test(`${limit.id} ${limit.label} ${limit.windowLabel ?? ''}`)
}

function detectWeeklyBlock(limits: readonly EvaluatedLimit[]): WeeklyBlockInfo | null {
  const fiveHour = limits.find(isFiveHourLimit)
  const weekly = limits.find(isWeeklyLimit)
  if (!fiveHour || !weekly) return null
  const weeklyExhausted =
    weekly.availability === 'zero' ||
    weekly.remainingFraction === 0 ||
    weekly.status.toLowerCase() === 'exhausted'
  if (!weeklyExhausted) return null
  return {
    blocked: true,
    weeklyLimitLabel: weekly.label,
    weeklyResetsAt: weekly.resetsAt,
    weeklyResetLabel: weekly.resetLabel
  }
}

function formatPercent(fraction: number): string {
  return `${Math.round(fraction * 100)}%`
}

function toneForFraction(fraction: number | null): StatusTone {
  if (fraction === null) return 'warning'
  if (fraction === 0) return 'danger'
  if (fraction <= 0.2) return 'warning'
  return 'success'
}

export interface StatusBarOptions {
  hasSnapshot: boolean
  stale: boolean
  lastError: QuotaErrorInfo | null
}

/**
 * Builds generic status-bar summary chrome.
 * Invariant: summary chrome NEVER includes personal/tenant identities,
 * paths, raw stderr, or arbitrary upstream reasons.
 */
export function buildStatusBarSummary(
  reports: readonly EvaluatedReport[],
  pinnedKey: string | null,
  options: StatusBarOptions = { hasSnapshot: true, stale: false, lastError: null }
): StatusBarSummary {
  if (!options.hasSnapshot) {
    if (options.lastError) {
      const shortLabel = options.lastError.code === 'missing_binary' ? 'Missing binary' : 'Error'
      return {
        text: `OMP: ${shortLabel}`,
        tooltip: `OMP Quota — ${options.lastError.message} Click to retry.`,
        tone: options.lastError.code === 'missing_binary' ? 'warning' : 'danger',
        pinResolution: 'error'
      }
    }
    return {
      text: 'OMP: --',
      tooltip: 'OMP Quota — Click to refresh; open details in sidebar.',
      tone: 'neutral',
      pinResolution: 'unloaded'
    }
  }

  const staleSuffix = options.stale ? ' (Stale)' : ''
  const staleNote = options.stale ? ' Snapshot is stale after last refresh error.' : ''

  if (pinnedKey === null) {
    return {
      text: `OMP: ${reports.length} report${reports.length === 1 ? '' : 's'}${staleSuffix}`,
      tooltip: `OMP Quota — No account pinned.${staleNote} Click to refresh; open sidebar for details.`,
      tone: options.stale ? 'warning' : 'neutral',
      pinResolution: 'none'
    }
  }

  const matches = reports.filter((r) => r.pinKey === pinnedKey)
  if (matches.length === 0) {
    return {
      text: `OMP: Pin missing${staleSuffix}`,
      tooltip: `OMP Quota — Pinned account is not present in this snapshot.${staleNote} Click to refresh.`,
      tone: 'warning',
      pinResolution: 'missing-target'
    }
  }

  if (matches.length > 1 || matches[0].identityStatus === 'ambiguous') {
    return {
      text: `OMP: Pin ambiguous${staleSuffix}`,
      tooltip: `OMP Quota — Pinned identity is ambiguous in this snapshot and cannot be resolved.${staleNote} Click to refresh.`,
      tone: 'warning',
      pinResolution: 'ambiguous-target'
    }
  }

  const pinned = matches[0]
  const lowest = pinned.lowestRemainingFraction
  const blocked = Boolean(pinned.weeklyBlock?.blocked)

  if (blocked) {
    const pctPrefix = lowest === 0 ? '0% ' : ''
    const statusLabel = options.stale ? `(${pctPrefix}Blocked, Stale)` : lowest === 0 ? '0% (Blocked)' : 'Blocked'
    const text = lowest === 0 && !options.stale ? 'OMP: 0% (Blocked)' : `OMP: ${statusLabel}`
    return {
      text,
      tooltip: `OMP Quota — Pinned account weekly limit is exhausted (blocks usage).${staleNote} Click to refresh.`,
      tone: 'danger',
      pinResolution: 'resolved'
    }
  }

  if (lowest === null) {
    return {
      text: `OMP: Unavailable${staleSuffix}`,
      tooltip: `OMP Quota — Pinned account has no comparable remaining fraction.${staleNote} Click to refresh.`,
      tone: 'warning',
      pinResolution: 'resolved'
    }
  }

  const baseTone = toneForFraction(lowest)
  const tone: StatusTone =
    options.stale && baseTone === 'success' ? 'warning' : baseTone

  return {
    text: `OMP: ${formatPercent(lowest)}${staleSuffix}`,
    tooltip: `OMP Quota — Pinned account lowest comparable remaining: ${formatPercent(lowest)}.${staleNote} Click to refresh.`,
    tone,
    pinResolution: 'resolved'
  }
}

export function evaluateEnvelope(
  decoded: DecodedEnvelopeResult,
  pinnedKey: string | null,
  options: { stale?: boolean; lastError?: QuotaErrorInfo | null; now?: number } = {}
): EvaluatedEnvelope {
  const { envelope, partial, invalidReportCount } = decoded
  const now = options.now ?? Date.now()

  const keyCounts = new Map<string, number>()
  const rawKeys = envelope.reports.map((report) => buildStablePinKey(report))
  for (const key of rawKeys) {
    if (key !== null) {
      keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1)
    }
  }

  const evaluatedReports: EvaluatedReport[] = envelope.reports.map((report, idx) => {
    const pinKey = rawKeys[idx]
    let identityStatus: IdentityStatus = 'ok'
    if (pinKey === null) {
      identityStatus = 'missing'
    } else if ((keyCounts.get(pinKey) ?? 0) > 1) {
      identityStatus = 'ambiguous'
    }

    const canPin = identityStatus === 'ok' && pinKey !== null
    const isPinned = canPin && pinnedKey !== null && pinKey === pinnedKey

    const limits: EvaluatedLimit[] = report.limits.map((lim) => {
      const remainingFraction = computeComparableRemainingFraction(lim.amount)
      const availability = classifyAvailability(remainingFraction)
      const reset = evaluateResetState(lim.window, now)
      const unit = cleanString(lim.amount.unit)
      const evaluatedLimit: EvaluatedLimit = {
        id: lim.id,
        label: lim.label,
        scopeLabel: lim.scope.shared ? `${lim.scope.windowId} · shared` : lim.scope.windowId,
        windowId: lim.scope.windowId,
        sharedScope: lim.scope.shared,
        status: lim.status,
        remainingFraction,
        availability,
        resetState: reset.resetState
      }
      if (typeof lim.amount.used === 'number' && Number.isFinite(lim.amount.used)) {
        evaluatedLimit.used = lim.amount.used
      }
      if (typeof lim.amount.limit === 'number' && Number.isFinite(lim.amount.limit)) {
        evaluatedLimit.limit = lim.amount.limit
      }
      if (typeof lim.amount.remaining === 'number' && Number.isFinite(lim.amount.remaining)) {
        evaluatedLimit.remaining = lim.amount.remaining
      }
      if (unit !== undefined) {
        evaluatedLimit.unit = unit
      }
      if (reset.resetsAt !== undefined) {
        evaluatedLimit.resetsAt = reset.resetsAt
      }
      if (reset.resetPassed !== undefined) {
        evaluatedLimit.resetPassed = reset.resetPassed
      }
      if (reset.windowLabel !== undefined) {
        evaluatedLimit.windowLabel = reset.windowLabel
      }
      if (reset.resetLabel !== undefined) {
        evaluatedLimit.resetLabel = reset.resetLabel
      }
      if (reset.durationMs !== undefined) {
        evaluatedLimit.durationMs = reset.durationMs
      }
      return evaluatedLimit
    })

    const comparable = limits
      .map((l) => l.remainingFraction)
      .filter((v): v is number => v !== null)
    const lowestRemainingFraction =
      comparable.length > 0 ? Math.min(...comparable) : null
    const weeklyBlock = detectWeeklyBlock(limits)

    return {
      provider: report.provider,
      fetchedAt: report.fetchedAt,
      metadata: toViewMetadata(report.metadata),
      pinKey,
      identityStatus,
      canPin,
      isPinned,
      lowestRemainingFraction,
      weeklyBlock,
      limits
    }
  })

  const statusBar = buildStatusBarSummary(evaluatedReports, pinnedKey, {
    hasSnapshot: true,
    stale: Boolean(options.stale),
    lastError: options.lastError ?? null
  })

  return {
    generatedAt: envelope.generatedAt,
    partial,
    invalidReportCount,
    reports: evaluatedReports,
    accountsWithoutUsage: toViewSkippedList(envelope.accountsWithoutUsage, 'no-usage'),
    disabledCredentials: toViewSkippedList(envelope.disabledCredentials, 'disabled'),
    orgPolicyRejectedAccounts: toViewSkippedList(
      envelope.orgPolicyRejectedAccounts ?? [],
      'org-policy'
    ),
    pinnedKey,
    statusBar
  }
}

export function canPinReport(decoded: DecodedEnvelopeResult, pinKey: string): boolean {
  if (!isValidPinKey(pinKey)) return false
  const evaluated = evaluateEnvelope(decoded, null)
  return evaluated.reports.some((r) => r.pinKey === pinKey && r.canPin)
}
