import type {
  EvaluatedEnvelope,
  EvaluatedLimit,
  EvaluatedReport,
  FractionAvailability,
  IdentityStatus,
  ResetState,
  StatusBarSummary,
  StatusTone,
  SyntheticQuotaAmount,
  SyntheticQuotaReport,
  SyntheticQuotaWindow,
  SyntheticReportEnvelope,
  SyntheticReportMetadata
} from './types.ts'

function clampFraction(value: number): number {
  if (value <= 0) return 0
  if (value >= 1) return 1
  return value
}

function cleanString(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Computes a comparable remaining fraction in [0, 1] without ever comparing
 * incompatible raw units across limits or accounts.
 */
export function computeComparableRemainingFraction(amount: SyntheticQuotaAmount): number | null {
  if (typeof amount.remainingFraction === 'number' && Number.isFinite(amount.remainingFraction)) {
    return clampFraction(amount.remainingFraction)
  }
  if (typeof amount.usedFraction === 'number' && Number.isFinite(amount.usedFraction)) {
    return clampFraction(1 - amount.usedFraction)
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

export function evaluateResetState(window?: SyntheticQuotaWindow): {
  resetState: ResetState
  resetsAt?: number
  durationLabel?: string
} {
  if (!window) {
    return { resetState: 'no-window' }
  }
  const durationLabel = cleanString(window.durationLabel)
  if (typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt)) {
    return {
      resetState: 'has-reset',
      resetsAt: window.resetsAt,
      durationLabel
    }
  }
  return {
    resetState: 'missing-reset',
    durationLabel
  }
}

export function hasAnyIdentity(metadata?: SyntheticReportMetadata): boolean {
  if (!metadata) return false
  return Boolean(
    cleanString(metadata.accountId) ||
      cleanString(metadata.email) ||
      cleanString(metadata.orgId) ||
      cleanString(metadata.orgName) ||
      cleanString(metadata.projectId)
  )
}

/**
 * Builds a deterministic, unambiguous key from provider + identity/tenant qualifiers.
 * Returns null if the report has no identity qualifiers at all.
 */
export function buildStablePinKey(report: SyntheticQuotaReport): string | null {
  const provider = cleanString(report.provider)
  if (!provider || !hasAnyIdentity(report.metadata)) {
    return null
  }
  const meta = report.metadata ?? {}
  const tuple = [
    provider,
    cleanString(meta.accountId) ?? '',
    cleanString(meta.orgId) ?? '',
    cleanString(meta.projectId) ?? '',
    cleanString(meta.email) ?? '',
    cleanString(meta.orgName) ?? ''
  ]
  return JSON.stringify(tuple)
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

/**
 * Builds status-bar summary chrome.
 * Invariant: summary chrome NEVER includes personal/tenant identities
 * (email, accountId, orgId, orgName, projectId).
 */
export function buildStatusBarSummary(
  reports: readonly EvaluatedReport[],
  pinnedKey: string | null
): StatusBarSummary {
  if (pinnedKey === null) {
    return {
      text: `OMP Synthetic: ${reports.length} report${reports.length === 1 ? '' : 's'}`,
      tooltip:
        'OMP Quota (Synthetic prototype) — No account pinned. Click to refresh synthetic snapshot; open sidebar for details.',
      tone: 'neutral',
      pinResolution: 'none'
    }
  }

  const matches = reports.filter((r) => r.pinKey === pinnedKey)
  if (matches.length === 0) {
    return {
      text: 'OMP Synthetic: Pin missing',
      tooltip:
        'OMP Quota (Synthetic prototype) — Pinned account is not present in this synthetic snapshot. Click to refresh.',
      tone: 'warning',
      pinResolution: 'missing-target'
    }
  }

  if (matches.length > 1 || matches[0].identityStatus === 'ambiguous') {
    return {
      text: 'OMP Synthetic: Pin ambiguous',
      tooltip:
        'OMP Quota (Synthetic prototype) — Pinned identity is ambiguous in this snapshot and cannot be resolved. Click to refresh.',
      tone: 'warning',
      pinResolution: 'ambiguous-target'
    }
  }

  const pinned = matches[0]
  const lowest = pinned.lowestRemainingFraction
  if (lowest === null) {
    return {
      text: 'OMP Synthetic: Unavailable',
      tooltip:
        'OMP Quota (Synthetic prototype) — Pinned account has no comparable remaining fraction. Click to refresh.',
      tone: 'warning',
      pinResolution: 'resolved'
    }
  }

  return {
    text: `OMP Synthetic: ${formatPercent(lowest)}`,
    tooltip: `OMP Quota (Synthetic prototype) — Pinned account lowest comparable remaining: ${formatPercent(lowest)}. Click to refresh.`,
    tone: toneForFraction(lowest),
    pinResolution: 'resolved'
  }
}

export function evaluateEnvelope(
  envelope: SyntheticReportEnvelope,
  pinnedKey: string | null
): EvaluatedEnvelope {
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
      const reset = evaluateResetState(lim.window)
      const unit = cleanString(lim.amount.unit)
      const evaluatedLimit: EvaluatedLimit = {
        id: lim.id,
        label: lim.label,
        scope: lim.scope,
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
      if (unit !== undefined) {
        evaluatedLimit.unit = unit
      }
      if (reset.resetsAt !== undefined) {
        evaluatedLimit.resetsAt = reset.resetsAt
      }
      if (reset.durationLabel !== undefined) {
        evaluatedLimit.durationLabel = reset.durationLabel
      }
      return evaluatedLimit
    })

    const comparable = limits
      .map((l) => l.remainingFraction)
      .filter((v): v is number => v !== null)
    const lowestRemainingFraction =
      comparable.length > 0 ? Math.min(...comparable) : null

    return {
      provider: report.provider,
      fetchedAt: report.fetchedAt,
      metadata: report.metadata ?? {},
      pinKey,
      identityStatus,
      canPin,
      isPinned,
      lowestRemainingFraction,
      limits
    }
  })

  const statusBar = buildStatusBarSummary(evaluatedReports, pinnedKey)

  return {
    synthetic: true,
    generatedAt: envelope.generatedAt,
    reports: evaluatedReports,
    accountsWithoutUsage: envelope.accountsWithoutUsage,
    disabledCredentials: envelope.disabledCredentials,
    pinnedKey,
    statusBar
  }
}

export function canPinReport(envelope: SyntheticReportEnvelope, pinKey: string): boolean {
  const evaluated = evaluateEnvelope(envelope, null)
  return evaluated.reports.some((r) => r.pinKey === pinKey && r.canPin)
}
