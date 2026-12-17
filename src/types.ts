export interface SyntheticReportMetadata {
  email?: string
  accountId?: string
  projectId?: string
  orgName?: string
  orgId?: string
  subscriptionPlan?: string
  planType?: string
}

export interface SyntheticQuotaWindow {
  resetsAt?: number
  durationLabel?: string
}

export interface SyntheticQuotaAmount {
  remainingFraction?: number
  usedFraction?: number
  used?: number
  limit?: number
  unit?: string
}

export interface SyntheticQuotaLimit {
  id: string
  label: string
  scope: string
  window?: SyntheticQuotaWindow
  amount: SyntheticQuotaAmount
}

export interface SyntheticQuotaReport {
  provider: string
  fetchedAt: number
  metadata?: SyntheticReportMetadata
  limits: SyntheticQuotaLimit[]
}

export interface SyntheticSkippedAccount {
  provider?: string
  label?: string
  reason: string
  metadata?: SyntheticReportMetadata
}

export interface SyntheticReportEnvelope {
  synthetic: true
  source: 'prototype-fixture'
  generatedAt: number
  reports: SyntheticQuotaReport[]
  accountsWithoutUsage: SyntheticSkippedAccount[]
  disabledCredentials: SyntheticSkippedAccount[]
}

export type IdentityStatus = 'ok' | 'missing' | 'ambiguous'

export type ResetState = 'has-reset' | 'missing-reset' | 'no-window'

export type FractionAvailability = 'zero' | 'available' | 'unavailable'

export interface EvaluatedLimit {
  id: string
  label: string
  scope: string
  remainingFraction: number | null
  availability: FractionAvailability
  used?: number
  limit?: number
  unit?: string
  resetState: ResetState
  resetsAt?: number
  durationLabel?: string
}

export interface EvaluatedReport {
  provider: string
  fetchedAt: number
  metadata: SyntheticReportMetadata
  pinKey: string | null
  identityStatus: IdentityStatus
  canPin: boolean
  isPinned: boolean
  lowestRemainingFraction: number | null
  limits: EvaluatedLimit[]
}

export type StatusTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export interface StatusBarSummary {
  text: string
  tooltip: string
  tone: StatusTone
  pinResolution: 'none' | 'resolved' | 'missing-target' | 'ambiguous-target'
}

export interface EvaluatedEnvelope {
  synthetic: true
  generatedAt: number
  reports: EvaluatedReport[]
  accountsWithoutUsage: SyntheticSkippedAccount[]
  disabledCredentials: SyntheticSkippedAccount[]
  pinnedKey: string | null
  statusBar: StatusBarSummary
}

export type SyntheticFixtureId = 'default' | 'reordered' | 'refreshed' | 'ambiguous'
