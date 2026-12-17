import { chmod, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { OmpQuotaReport, OmpReportEnvelope } from './types.ts'

export const BASE_EPOCH = 1_797_490_000_000
const ONE_HOUR_MS = 3_600_000

export interface RealisticFixtureOptions {
  now?: number
  refreshCount?: number
  includeAmbiguous?: boolean
  includeInvalidReport?: boolean
  includePassedReset?: boolean
}

/**
 * Test-only realistic OMP `usage --json --no-extensions` envelope generator.
 * Never imported by production worker or panel code.
 */
export function buildRealisticOmpRawEnvelope(
  options: RealisticFixtureOptions = {}
): OmpReportEnvelope & { capacity: unknown; reports: unknown[] } {
  const now = options.now ?? BASE_EPOCH
  const refreshCount = options.refreshCount ?? 0
  const delta = refreshCount * 0.05
  const clamped = (v: number) => Math.max(0, Math.min(1, Number((v - delta).toFixed(2))))

  const codex1Rem5h = clamped(0.72)
  const codex1Rem7d = clamped(0.45)

  const reports: unknown[] = [
    // 1. Codex Row 1: shared accountId & orgId, distinct email & credentialId
    {
      provider: 'openai-codex',
      fetchedAt: now - 10_000,
      metadata: {
        email: 'alice@example.test',
        accountId: 'codex-shared-acct',
        orgId: 'org-shared-1',
        orgName: 'Shared Workspace',
        subscriptionPlan: 'Plus',
        planType: 'team',
        credentialId: 'cred-slot-alice'
      },
      limits: [
        {
          id: 'codex-5h',
          label: '5-Hour Window',
          scope: {
            provider: 'openai-codex',
            windowId: '5h',
            shared: false,
            accountId: 'codex-shared-acct',
            orgId: 'org-shared-1'
          },
          window: {
            id: '5h',
            label: '5h',
            durationMs: 5 * ONE_HOUR_MS,
            resetsAt: options.includePassedReset ? now - 60_000 : now + 2 * ONE_HOUR_MS,
            resetLabel: options.includePassedReset ? '1m ago' : 'in 2h'
          },
          amount: {
            remainingFraction: codex1Rem5h,
            used: Math.round((1 - codex1Rem5h) * 1000),
            limit: 1000,
            remaining: Math.round(codex1Rem5h * 1000),
            unit: 'requests'
          },
          status: 'ok'
        },
        {
          id: 'codex-7d',
          label: 'Weekly Window',
          scope: {
            provider: 'openai-codex',
            windowId: '7d',
            shared: true,
            accountId: 'codex-shared-acct',
            orgId: 'org-shared-1'
          },
          window: {
            id: '7d',
            label: '7d',
            durationMs: 7 * 24 * ONE_HOUR_MS
            // Missing resetsAt intentionally
          },
          amount: {
            remainingFraction: codex1Rem7d,
            used: Math.round((1 - codex1Rem7d) * 100000),
            limit: 100000,
            unit: 'tokens'
          },
          status: 'ok'
        }
      ]
    } satisfies OmpQuotaReport,

    // 2. Codex Row 2: SAME accountId & orgId as Row 1, DIFFERENT email & credentialId
    {
      provider: 'openai-codex',
      fetchedAt: now - 5_000,
      metadata: {
        email: 'bob@example.test',
        accountId: 'codex-shared-acct',
        orgId: 'org-shared-1',
        orgName: 'Shared Workspace',
        subscriptionPlan: 'Plus',
        planType: 'team',
        credentialId: 'cred-slot-bob'
      },
      limits: [
        {
          id: 'codex-5h',
          label: '5-Hour Window',
          scope: {
            provider: 'openai-codex',
            windowId: '5h',
            shared: false,
            accountId: 'codex-shared-acct',
            orgId: 'org-shared-1'
          },
          window: {
            id: '5h',
            label: '5h',
            durationMs: 5 * ONE_HOUR_MS,
            resetsAt: now + 3 * ONE_HOUR_MS
          },
          amount: {
            remainingFraction: 0.85,
            used: 15,
            limit: 100,
            unit: 'requests'
          },
          status: 'ok'
        }
      ]
    } satisfies OmpQuotaReport,

    // 3. Same email as Row 1, different tenant (orgId/accountId/projectId), real 0% + unavailable
    {
      provider: 'openai-codex',
      fetchedAt: now,
      metadata: {
        email: 'alice@example.test',
        accountId: 'codex-tenant-2',
        orgId: 'org-enterprise-2',
        orgName: 'Enterprise Org',
        projectId: 'proj-ent-9',
        subscriptionPlan: 'Enterprise',
        planType: 'org',
        credentialId: 'cred-slot-ent'
      },
      limits: [
        {
          id: 'burst-5h',
          label: 'Burst Compute',
          scope: {
            provider: 'openai-codex',
            windowId: '5h',
            shared: false,
            orgId: 'org-enterprise-2'
          },
          window: {
            id: '5h',
            label: '5h',
            durationMs: 5 * ONE_HOUR_MS,
            resetsAt: now + 4 * ONE_HOUR_MS
          },
          amount: {
            remainingFraction: 0,
            usedFraction: 1,
            used: 500,
            limit: 500,
            remaining: 0,
            unit: 'compute-units'
          },
          status: 'exhausted'
        },
        {
          id: 'unmetered-probe',
          label: 'Telemetry Probe',
          scope: {
            provider: 'openai-codex',
            windowId: 'session',
            shared: false
          },
          amount: {
            unit: 'events'
          },
          status: 'unavailable'
        }
      ]
    } satisfies OmpQuotaReport,

    // 4. Anthropic: 5h 100% raw remaining with NO reset, weekly 7d exhausted with reset
    {
      provider: 'anthropic',
      fetchedAt: now,
      metadata: {
        email: 'claude@example.test',
        accountId: 'anth-acct-1',
        subscriptionPlan: 'Max',
        planType: 'individual',
        credentialId: 'cred-anth-1'
      },
      limits: [
        {
          id: 'anthropic-5h',
          label: '5-Hour Session',
          scope: {
            provider: 'anthropic',
            windowId: '5h',
            shared: false,
            accountId: 'anth-acct-1'
          },
          window: {
            id: '5h',
            label: '5h',
            durationMs: 5 * ONE_HOUR_MS
            // No resetsAt: must NOT fabricate 5h reset
          },
          amount: {
            remainingFraction: 1,
            remaining: 100,
            limit: 100,
            unit: 'percent'
          },
          status: 'ok'
        },
        {
          id: 'anthropic-7d',
          label: 'Weekly Usage',
          scope: {
            provider: 'anthropic',
            windowId: '7d',
            shared: false,
            accountId: 'anth-acct-1'
          },
          window: {
            id: '7d',
            label: '7d',
            durationMs: 7 * 24 * ONE_HOUR_MS,
            resetsAt: now + 48 * ONE_HOUR_MS,
            resetLabel: 'in 2d'
          },
          amount: {
            remainingFraction: 0,
            used: 100,
            limit: 100,
            remaining: 0,
            unit: 'percent'
          },
          status: 'exhausted'
        }
      ]
    } satisfies OmpQuotaReport,

    // 5. Missing identity report (viewable, unpinnable)
    {
      provider: 'custom-provider',
      fetchedAt: now,
      limits: [
        {
          id: 'session-credits',
          label: 'Session Credits',
          scope: {
            provider: 'custom-provider',
            windowId: 'session',
            shared: false
          },
          window: {
            id: 'session',
            label: '12h',
            durationMs: 12 * ONE_HOUR_MS,
            resetsAt: now + 6 * ONE_HOUR_MS
          },
          amount: {
            used: 20,
            limit: 100,
            unit: 'credits'
          },
          status: 'ok'
        }
      ]
    } satisfies OmpQuotaReport
  ]

  if (options.includeAmbiguous) {
    const dup: OmpQuotaReport = {
      provider: 'openai-codex',
      fetchedAt: now,
      metadata: {
        email: 'duplicate@example.test',
        accountId: 'acct-dup-999',
        credentialId: 'cred-dup-same'
      },
      limits: [
        {
          id: 'dup-5h',
          label: '5-Hour Window',
          scope: { provider: 'openai-codex', windowId: '5h', shared: false },
          window: { id: '5h', label: '5h', resetsAt: now + ONE_HOUR_MS },
          amount: { remainingFraction: 0.6, unit: 'requests' },
          status: 'ok'
        }
      ]
    }
    reports.unshift(dup, structuredClone(dup))
  }

  if (options.includeInvalidReport) {
    reports.push({ provider: '', fetchedAt: 'not-a-number', limits: null })
  }

  return {
    generatedAt: now,
    // Top-level provider aggregate capacity: must be ignored by decoder and never used for accounts/pins
    capacity: {
      'openai-codex': { totalRemainingFraction: 0.99 }
    },
    reports,
    accountsWithoutUsage: [
      {
        provider: 'openai-codex',
        label: 'idle-sandbox.example.test',
        reason: 'UPSTREAM_INTERNAL_NO_USAGE_DETAIL',
        metadata: { email: 'idle@example.test', accountId: 'acct-idle-01' }
      }
    ],
    disabledCredentials: [
      {
        provider: 'gemini-cli',
        label: 'disabled-slot.example.test',
        reason: 'UPSTREAM_SECRET_REVOKED_REASON',
        metadata: { accountId: 'gemini-disabled-02' }
      }
    ],
    orgPolicyRejectedAccounts: [
      {
        provider: 'anthropic',
        label: 'policy-blocked.example.test',
        reason: 'UPSTREAM_ORG_POLICY_DETAIL'
      }
    ]
  }
}

export async function createFakeOmpScript(
  dir: string,
  name: string,
  scriptBody: string
): Promise<string> {
  const filePath = path.join(dir, name)
  await writeFile(filePath, scriptBody, 'utf8')
  await chmod(filePath, 0o755)
  return filePath
}
