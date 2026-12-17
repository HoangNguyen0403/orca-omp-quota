export interface OmpReportMetadata {
  email?: string
  accountId?: string
  projectId?: string
  orgId?: string
  orgName?: string
  subscriptionPlan?: string
  planType?: string
  credentialId?: string
}

export interface OmpLimitScope {
  provider: string
  windowId: string
  shared: boolean
  accountId?: string
  projectId?: string
  orgId?: string
}

export interface OmpQuotaWindow {
  id?: string
  label?: string
  durationMs?: number
  resetsAt?: number
  resetLabel?: string
}

export interface OmpQuotaAmount {
  used?: number
  limit?: number
  remaining?: number
  usedFraction?: number
  remainingFraction?: number
  unit?: string
}

export interface OmpQuotaLimit {
  id: string
  label: string
  scope: OmpLimitScope
  window?: OmpQuotaWindow
  amount: OmpQuotaAmount
  status: string
  confidence?: string
  notes?: string[]
}

export interface OmpQuotaReport {
  provider: string
  fetchedAt: number
  metadata?: OmpReportMetadata
  limits: OmpQuotaLimit[]
}

export interface OmpSkippedAccount {
  provider?: string
  label?: string
  reason?: string
  metadata?: OmpReportMetadata
}

export interface OmpReportEnvelope {
  generatedAt: number
  reports: OmpQuotaReport[]
  accountsWithoutUsage: OmpSkippedAccount[]
  disabledCredentials: OmpSkippedAccount[]
  orgPolicyRejectedAccounts?: OmpSkippedAccount[]
}

export type OmpFetchErrorCode =
  | 'missing_binary'
  | 'timeout'
  | 'output_limit'
  | 'nonzero_exit'
  | 'invalid_schema'

export interface QuotaErrorInfo {
  code: OmpFetchErrorCode
  message: string
}

export type IdentityStatus = 'ok' | 'missing' | 'ambiguous'

export type ResetState = 'has-reset' | 'missing-reset' | 'no-window'

export type FractionAvailability = 'zero' | 'available' | 'unavailable'

export interface ViewReportMetadata {
  email?: string
  accountId?: string
  projectId?: string
  orgId?: string
  orgName?: string
  subscriptionPlan?: string
  planType?: string
}

export interface ViewSkippedAccount {
  provider?: string
  label?: string
  category: 'no-usage' | 'disabled' | 'org-policy'
}

export interface EvaluatedLimit {
  id: string
  label: string
  scopeLabel: string
  windowId?: string
  sharedScope?: boolean
  status: string
  remainingFraction: number | null
  availability: FractionAvailability
  used?: number
  limit?: number
  remaining?: number
  unit?: string
  resetState: ResetState
  resetsAt?: number
  resetPassed?: boolean
  windowLabel?: string
  resetLabel?: string
  durationMs?: number
}

export interface WeeklyBlockInfo {
  blocked: boolean
  weeklyLimitLabel: string
  weeklyResetsAt?: number
  weeklyResetLabel?: string
}

export interface EvaluatedReport {
  provider: string
  fetchedAt: number
  metadata: ViewReportMetadata
  pinKey: string | null
  identityStatus: IdentityStatus
  canPin: boolean
  isPinned: boolean
  lowestRemainingFraction: number | null
  weeklyBlock: WeeklyBlockInfo | null
  limits: EvaluatedLimit[]
}

export type StatusTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export interface StatusBarSummary {
  text: string
  tooltip: string
  tone: StatusTone
  pinResolution: 'none' | 'resolved' | 'missing-target' | 'ambiguous-target' | 'unloaded' | 'error'
}

export interface EvaluatedEnvelope {
  generatedAt: number
  partial: boolean
  invalidReportCount: number
  reports: EvaluatedReport[]
  accountsWithoutUsage: ViewSkippedAccount[]
  disabledCredentials: ViewSkippedAccount[]
  orgPolicyRejectedAccounts: ViewSkippedAccount[]
  pinnedKey: string | null
  statusBar: StatusBarSummary
}

export interface DecodedEnvelopeResult {
  envelope: OmpReportEnvelope
  partial: boolean
  invalidReportCount: number
}
