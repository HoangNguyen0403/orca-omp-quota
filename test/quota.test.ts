import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { buildSyntheticEnvelope } from '../src/fixtures.ts'
import {
  buildStablePinKey,
  canPinReport,
  computeComparableRemainingFraction,
  evaluateEnvelope
} from '../src/quota.ts'
import type { SyntheticReportEnvelope } from '../src/types.ts'

describe('OMP Quota synthetic domain rules', () => {
  test('same-email records with independent qualifiers have distinct pin keys and survive reorder', () => {
    const defaultEnv = buildSyntheticEnvelope('default')
    const reorderedEnv = buildSyntheticEnvelope('reordered')

    const firstEval = evaluateEnvelope(defaultEnv, null)
    const north = firstEval.reports.find((r) => r.metadata.accountId === 'acct-north-101')
    const south = firstEval.reports.find((r) => r.metadata.accountId === 'acct-south-202')

    assert.ok(north && south)
    assert.equal(north.metadata.email, south.metadata.email)
    assert.notEqual(north.pinKey, south.pinKey)
    assert.equal(north.canPin, true)
    assert.equal(south.canPin, true)

    // Pin the south account (0% remaining) and verify it still resolves after reordering
    const pinnedReordered = evaluateEnvelope(reorderedEnv, south.pinKey)
    const resolvedSouth = pinnedReordered.reports.find((r) => r.isPinned)
    assert.ok(resolvedSouth)
    assert.equal(resolvedSouth.metadata.accountId, 'acct-south-202')
    assert.equal(pinnedReordered.statusBar.pinResolution, 'resolved')
    assert.equal(pinnedReordered.statusBar.text, 'OMP Synthetic: 0%')
  })

  test('duplicate identity without distinguishing qualifiers is ambiguous and unpinnable', () => {
    const ambiguousEnv = buildSyntheticEnvelope('ambiguous')
    const evaluated = evaluateEnvelope(ambiguousEnv, null)
    const dups = evaluated.reports.filter(
      (r) => r.metadata.email === 'duplicate@alpha.example.test'
    )

    assert.equal(dups.length, 2)
    for (const dup of dups) {
      assert.equal(dup.identityStatus, 'ambiguous')
      assert.equal(dup.canPin, false)
      assert.ok(dup.pinKey !== null)
    }
    assert.equal(canPinReport(ambiguousEnv, dups[0].pinKey!), false)

    // Even if previously pinned, ambiguous target is flagged and not silently resolved
    const withStalePin = evaluateEnvelope(ambiguousEnv, dups[0].pinKey)
    assert.equal(withStalePin.statusBar.pinResolution, 'ambiguous-target')
    assert.equal(withStalePin.statusBar.text, 'OMP Synthetic: Pin ambiguous')
  })

  test('missing identity is viewable but unpinnable, and missing reset is distinct from no window', () => {
    const env = buildSyntheticEnvelope('default')
    const evaluated = evaluateEnvelope(env, null)

    const missingIdReport = evaluated.reports.find(
      (r) => r.provider === 'provider-beta.example.test' && !r.metadata.email
    )
    assert.ok(missingIdReport)
    assert.equal(missingIdReport.identityStatus, 'missing')
    assert.equal(missingIdReport.pinKey, null)
    assert.equal(missingIdReport.canPin, false)
    assert.equal(buildStablePinKey({ provider: 'provider-beta.example.test', fetchedAt: 1, limits: [] }), null)

    const north = evaluated.reports.find((r) => r.metadata.accountId === 'acct-north-101')!
    const hourly = north.limits.find((l) => l.id === 'req-hourly')!
    const daily = north.limits.find((l) => l.id === 'tok-daily')!
    assert.equal(hourly.resetState, 'has-reset')
    assert.equal(daily.resetState, 'missing-reset')

    const south = evaluated.reports.find((r) => r.metadata.accountId === 'acct-south-202')!
    const probe = south.limits.find((l) => l.id === 'unmetered-probe')!
    assert.equal(probe.resetState, 'no-window')
  })

  test('distinguishes real 0% remaining from unavailable and uses comparable fractions across units', () => {
    assert.equal(computeComparableRemainingFraction({ remainingFraction: 0 }), 0)
    assert.equal(computeComparableRemainingFraction({ used: 100, limit: 100, unit: 'requests' }), 0)
    assert.equal(computeComparableRemainingFraction({ unit: 'events' }), null)

    const env = buildSyntheticEnvelope('default')
    const evaluated = evaluateEnvelope(env, null)

    const south = evaluated.reports.find((r) => r.metadata.accountId === 'acct-south-202')!
    const burst = south.limits.find((l) => l.id === 'compute-burst')!
    const probe = south.limits.find((l) => l.id === 'unmetered-probe')!

    assert.equal(burst.availability, 'zero')
    assert.equal(burst.remainingFraction, 0)
    assert.equal(probe.availability, 'unavailable')
    assert.equal(probe.remainingFraction, null)

    // North has 280/1000 requests (0.72) and 55000/100000 tokens (0.45) -> lowest comparable is 0.45
    const north = evaluated.reports.find((r) => r.metadata.accountId === 'acct-north-101')!
    assert.equal(north.lowestRemainingFraction, 0.45)

    // Pinning an account whose limits are all unavailable reports Unavailable (not 0%)
    const unavailableEnv: SyntheticReportEnvelope = {
      synthetic: true,
      source: 'prototype-fixture',
      generatedAt: 1_797_490_000_000,
      accountsWithoutUsage: [],
      disabledCredentials: [],
      reports: [
        {
          provider: 'provider-alpha.example.test',
          fetchedAt: 1_797_490_000_000,
          metadata: { accountId: 'acct-unavail-1', email: 'unavail@alpha.example.test' },
          limits: [{ id: 'x', label: 'X', scope: 'account', amount: { unit: 'credits' } }]
        }
      ]
    }
    const key = buildStablePinKey(unavailableEnv.reports[0])!
    const unavailEval = evaluateEnvelope(unavailableEnv, key)
    assert.equal(unavailEval.statusBar.text, 'OMP Synthetic: Unavailable')
    assert.equal(unavailEval.statusBar.tone, 'warning')
  })

  test('status bar summary chrome never contains personal or tenant identities', () => {
    const env = buildSyntheticEnvelope('default')
    const baseEval = evaluateEnvelope(env, null)

    const sensitiveStrings: string[] = []
    for (const r of env.reports) {
      const m = r.metadata
      if (!m) continue
      for (const val of [m.email, m.accountId, m.orgId, m.orgName, m.projectId]) {
        if (val) sensitiveStrings.push(val)
      }
    }

    for (const r of baseEval.reports) {
      const evaluated = evaluateEnvelope(env, r.pinKey)
      const chrome = `${evaluated.statusBar.text} ${evaluated.statusBar.tooltip}`
      for (const secret of sensitiveStrings) {
        assert.equal(
          chrome.includes(secret),
          false,
          `Status chrome leaked identity "${secret}": ${chrome}`
        )
      }
    }
  })

  test('refreshed synthetic fixture keeps fractional and raw quota in agreement and preserves 0/missing semantics', () => {
    const refreshed = buildSyntheticEnvelope('refreshed', undefined, 2)
    const evaluated = evaluateEnvelope(refreshed, null)

    const north = evaluated.reports.find((r) => r.metadata.accountId === 'acct-north-101')!
    const hourly = north.limits.find((l) => l.id === 'req-hourly')!
    const daily = north.limits.find((l) => l.id === 'tok-daily')!
    assert.equal(hourly.remainingFraction, 0.62)
    assert.equal(hourly.used, 380)
    assert.equal(hourly.limit, 1000)
    assert.equal(daily.remainingFraction, 0.35)
    assert.equal(daily.used, 65000)
    assert.equal(daily.limit, 100000)
    assert.equal(daily.resetState, 'missing-reset')

    const south = evaluated.reports.find((r) => r.metadata.accountId === 'acct-south-202')!
    const burst = south.limits.find((l) => l.id === 'compute-burst')!
    const probe = south.limits.find((l) => l.id === 'unmetered-probe')!
    assert.equal(burst.remainingFraction, 0)
    assert.equal(burst.availability, 'zero')
    assert.equal(burst.used, 500)
    assert.equal(burst.limit, 500)
    assert.equal(probe.remainingFraction, null)
    assert.equal(probe.availability, 'unavailable')

    const missingId = evaluated.reports.find((r) => r.identityStatus === 'missing')!
    assert.equal(missingId.canPin, false)
  })
})
