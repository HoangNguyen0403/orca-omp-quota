import type {
  SyntheticFixtureId,
  SyntheticQuotaReport,
  SyntheticReportEnvelope
} from './types.ts'

const BASE_EPOCH = 1_797_490_000_000
const ONE_HOUR_MS = 3_600_000

function createBaseReports(now: number, bumpOffset = 0): SyntheticQuotaReport[] {
  const delta = bumpOffset * 0.05
  const clamped = (v: number) => Math.max(0, Math.min(1, Number((v - delta).toFixed(2))))

  const reqRem = clamped(0.72)
  const reqLimit = 1000
  const reqUsed = Math.round((1 - reqRem) * reqLimit)

  const tokRem = clamped(0.45)
  const tokLimit = 100000
  const tokUsed = Math.round((1 - tokRem) * tokLimit)

  const betaRem = clamped(0.85)
  const betaLimit = 100
  const betaUsed = Math.round((1 - betaRem) * betaLimit)

  return [
    // 1. Provider A, Account 1 (shared email, qualifier acct-north / org-north)
    {
      provider: 'provider-alpha.example.test',
      fetchedAt: now,
      metadata: {
        email: 'shared.team@alpha.example.test',
        accountId: 'acct-north-101',
        orgId: 'org-north',
        orgName: 'North Research Org',
        projectId: 'proj-north-1',
        subscriptionPlan: 'Synthetic Pro',
        planType: 'team'
      },
      limits: [
        {
          id: 'req-hourly',
          label: 'Hourly Requests',
          scope: 'account',
          window: { resetsAt: now + 2 * ONE_HOUR_MS, durationLabel: '1h' },
          amount: {
            remainingFraction: reqRem,
            used: reqUsed,
            limit: reqLimit,
            unit: 'requests'
          }
        },
        {
          id: 'tok-daily',
          label: 'Daily Token Pool',
          scope: 'project',
          // Window present, but resetsAt intentionally omitted (missing reset)
          window: { durationLabel: '24h' },
          amount: {
            remainingFraction: tokRem,
            used: tokUsed,
            limit: tokLimit,
            unit: 'tokens'
          }
        }
      ]
    },
    // 2. Provider A, Account 2 (same email, independent IDs/qualifiers, real 0% remaining)
    {
      provider: 'provider-alpha.example.test',
      fetchedAt: now,
      metadata: {
        email: 'shared.team@alpha.example.test',
        accountId: 'acct-south-202',
        orgId: 'org-south',
        orgName: 'South Systems Org',
        projectId: 'proj-south-9',
        subscriptionPlan: 'Synthetic Enterprise',
        planType: 'org'
      },
      limits: [
        {
          id: 'compute-burst',
          label: 'Burst Compute',
          scope: 'organization',
          window: { resetsAt: now + 4 * ONE_HOUR_MS, durationLabel: '5h' },
          amount: {
            // Real 0% remaining (must NOT be treated as unavailable)
            remainingFraction: 0,
            usedFraction: 1,
            used: 500,
            limit: 500,
            unit: 'compute-units'
          }
        },
        {
          id: 'unmetered-probe',
          label: 'Telemetry Probe',
          scope: 'account',
          // No window at all, and unavailable amount
          amount: {
            unit: 'events'
          }
        }
      ]
    },
    // 3. Provider B, Account with NO identity metadata
    {
      provider: 'provider-beta.example.test',
      fetchedAt: now,
      limits: [
        {
          id: 'beta-credits',
          label: 'Session Credits',
          scope: 'session',
          window: { resetsAt: now + 6 * ONE_HOUR_MS, durationLabel: '12h' },
          amount: {
            used: 20,
            limit: 100,
            unit: 'credits'
          }
        }
      ]
    },
    // 4. Provider B, Identified Account
    {
      provider: 'provider-beta.example.test',
      fetchedAt: now,
      metadata: {
        email: 'operator@beta.example.test',
        accountId: 'beta-op-404',
        planType: 'individual'
      },
      limits: [
        {
          id: 'beta-requests',
          label: 'Standard Quota',
          scope: 'account',
          window: { resetsAt: now + ONE_HOUR_MS, durationLabel: '1h' },
          amount: {
            remainingFraction: betaRem,
            used: betaUsed,
            limit: betaLimit,
            unit: 'requests'
          }
        }
      ]
    }
  ]
}

/**
 * Prototype-only synthetic fixture generator.
 * Never reads local credentials, OMP CLI, or network endpoints.
 */
export function buildSyntheticEnvelope(
  fixtureId: SyntheticFixtureId,
  now = BASE_EPOCH,
  refreshCount = 0
): SyntheticReportEnvelope {
  const baseReports = createBaseReports(now, refreshCount)

  let reports = baseReports
  if (fixtureId === 'reordered') {
    reports = [baseReports[3], baseReports[1], baseReports[0], baseReports[2]]
  } else if (fixtureId === 'ambiguous') {
    // Two records with identical provider + identity qualifiers -> ambiguous, unpinnable
    const dupA: SyntheticQuotaReport = {
      provider: 'provider-alpha.example.test',
      fetchedAt: now,
      metadata: {
        email: 'duplicate@alpha.example.test',
        accountId: 'acct-dup-999'
      },
      limits: [
        {
          id: 'dup-limit-a',
          label: 'Shared Pool A',
          scope: 'account',
          window: { resetsAt: now + ONE_HOUR_MS },
          amount: { remainingFraction: 0.6, unit: 'requests' }
        }
      ]
    }
    const dupB: SyntheticQuotaReport = {
      provider: 'provider-alpha.example.test',
      fetchedAt: now,
      metadata: {
        email: 'duplicate@alpha.example.test',
        accountId: 'acct-dup-999'
      },
      limits: [
        {
          id: 'dup-limit-b',
          label: 'Shared Pool B',
          scope: 'account',
          window: { resetsAt: now + 2 * ONE_HOUR_MS },
          amount: { remainingFraction: 0.25, unit: 'requests' }
        }
      ]
    }
    reports = [dupA, dupB, ...baseReports]
  }

  return {
    synthetic: true,
    source: 'prototype-fixture',
    generatedAt: now,
    reports,
    accountsWithoutUsage: [
      {
        provider: 'provider-beta.example.test',
        label: 'sandbox-idle.example.test',
        reason: 'No synthetic usage records in current window',
        metadata: { email: 'idle@beta.example.test', accountId: 'beta-idle-01' }
      }
    ],
    disabledCredentials: [
      {
        provider: 'provider-gamma.example.test',
        label: 'revoked-token.example.test',
        reason: 'Synthetic credential marked disabled',
        metadata: { accountId: 'gamma-disabled-02' }
      }
    ]
  }
}
