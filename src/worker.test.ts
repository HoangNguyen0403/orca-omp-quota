import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('worker refreshes synthetic state via command, getState does not update status, and status bar omits personal identity', async () => {
  const host = mockHost()
  const worker = await mountWorker(main, { host })

  // mountWorker resolves without awaiting activate()'s fire-and-forget initial
  // status sync, so flush it through the serialized write queue before sampling;
  // the read-only assertion below is measured against a quiescent worker.
  await worker.request('quota.getState')
  const callsBeforeGetState = worker.host.callsOf('statusBar.update').length
  const initial = await worker.request('quota.getState')
  assert.equal(initial.synthetic, true)
  assert.equal(initial.refreshCount, 0)
  assert.equal(initial.evaluated.reports.length, 4)
  // getState is read-only and must NOT call statusBar.update
  assert.equal(worker.host.callsOf('statusBar.update').length, callsBeforeGetState)

  const north = initial.evaluated.reports.find((r) => r.metadata.accountId === 'acct-north-101')
  assert.ok(north?.pinKey)

  const pinned = await worker.request('quota.setPin', { pinKey: north.pinKey })
  assert.equal(pinned.evaluated.statusBar.text, 'OMP Synthetic: 45%')
  assert.equal(worker.posts.length, 1)
  assert.equal(worker.posts[0].event, 'quota.updated')

  // Trigger refresh via status-item command ingress
  await worker.command('refresh')
  const afterRefresh = await worker.request('quota.getState')
  assert.equal(afterRefresh.refreshCount, 1)
  assert.equal(afterRefresh.fixtureId, 'refreshed')
  assert.equal(afterRefresh.evaluated.statusBar.text, 'OMP Synthetic: 40%')
  // Refreshed raw used/limit agrees with fractional remaining (40% remaining -> 60000/100000 used)
  const refreshedNorth = afterRefresh.evaluated.reports.find(
    (r) => r.metadata.accountId === 'acct-north-101'
  )!
  const daily = refreshedNorth.limits.find((l) => l.id === 'tok-daily')!
  assert.equal(daily.remainingFraction, 0.4)
  assert.equal(daily.used, 60000)
  assert.equal(daily.limit, 100000)

  // Verify statusBar.update calls never contain personal identities
  const statusCalls = worker.host.callsOf('statusBar.update') as Array<{
    text?: string
    tooltip?: string
  }>
  assert.ok(statusCalls.length >= 2)
  for (const params of statusCalls) {
    const combined = `${params.text ?? ''} ${params.tooltip ?? ''}`
    assert.equal(combined.includes('shared.team@alpha.example.test'), false)
    assert.equal(combined.includes('acct-north-101'), false)
    assert.equal(combined.includes('North Research Org'), false)
    assert.equal(combined.includes('proj-north-1'), false)
  }

  // Missing or ambiguous identity cannot be pinned
  const missingReport = afterRefresh.evaluated.reports.find((r) => r.identityStatus === 'missing')
  assert.equal(missingReport?.canPin, false)

  await worker.request('quota.setFixture', { fixtureId: 'ambiguous' })
  const ambState = await worker.request('quota.getState')
  const dup = ambState.evaluated.reports.find((r) => r.identityStatus === 'ambiguous')
  assert.ok(dup?.pinKey)
  await assert.rejects(() => worker.request('quota.setPin', { pinKey: dup.pinKey }), {
    code: 'invalid_params'
  })

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('ignores legacy stored customEnvelope and rejects unknown fixtureId or extra envelope input', async () => {
  const host = mockHost({
    storage: {
      ompQuotaSyntheticState: {
        fixtureId: 'default',
        refreshCount: 0,
        pinnedKey: null,
        customEnvelope: {
          synthetic: true,
          source: 'prototype-fixture',
          generatedAt: 123,
          reports: [
            {
              provider: 'injected-legacy.example.test',
              fetchedAt: 123,
              limits: []
            }
          ],
          accountsWithoutUsage: [],
          disabledCredentials: []
        }
      }
    }
  })
  const worker = await mountWorker(main, { host })

  const state = await worker.request('quota.getState')
  assert.equal(
    state.evaluated.reports.some((r) => r.provider === 'injected-legacy.example.test'),
    false
  )
  assert.equal(state.evaluated.reports.length, 4)

  const beforeStorage = JSON.stringify(host.data().storage)

  // Reject unknown fixtureId before writing
  await assert.rejects(
    () => worker.request('quota.setFixture', { fixtureId: 'bogus' as never }),
    { code: 'invalid_params' }
  )
  assert.equal(JSON.stringify(host.data().storage), beforeStorage)

  // Reject extra customEnvelope property before writing
  await assert.rejects(
    () =>
      worker.request('quota.setFixture', {
        fixtureId: 'reordered',
        customEnvelope: { reports: [] }
      } as never),
    { code: 'invalid_params' }
  )
  assert.equal(JSON.stringify(host.data().storage), beforeStorage)

  // Valid allowlisted fixture selection works
  const reordered = await worker.request('quota.setFixture', { fixtureId: 'reordered' })
  assert.equal(reordered.fixtureId, 'reordered')
  assert.equal(reordered.evaluated.reports[0].metadata.accountId, 'beta-op-404')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('serializes overlapping command refresh, panel refresh, and pin writes in monotonic status order', async () => {
  const host = mockHost()
  const worker = await mountWorker(main, { host })

  const initial = await worker.request('quota.getState')
  const north = initial.evaluated.reports.find((r) => r.metadata.accountId === 'acct-north-101')!

  // Fire overlapping pin + command refresh + panel refresh concurrently
  const [pinRes, , panelRefreshRes] = await Promise.all([
    worker.request('quota.setPin', { pinKey: north.pinKey }),
    worker.command('refresh'),
    worker.request('quota.refresh')
  ])

  assert.ok(pinRes.sequence < panelRefreshRes.sequence)
  assert.equal(panelRefreshRes.refreshCount, 2)
  assert.equal(panelRefreshRes.evaluated.statusBar.text, 'OMP Synthetic: 35%')

  // Check statusBar.update sequence: after pin (45%), then refresh #1 (40%), then refresh #2 (35%)
  const statusTexts = (
    worker.host.callsOf('statusBar.update') as Array<{ text?: string }>
  ).map((c) => c.text)
  const idx45 = statusTexts.lastIndexOf('OMP Synthetic: 45%')
  const idx40 = statusTexts.lastIndexOf('OMP Synthetic: 40%')
  const idx35 = statusTexts.lastIndexOf('OMP Synthetic: 35%')
  assert.ok(idx45 !== -1 && idx40 !== -1 && idx35 !== -1)
  assert.ok(idx45 < idx40 && idx40 < idx35)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('isolates statusBar.update rejection from authoritative state, responses, and panel posts', async () => {
  const host = mockHost({
    results: {
      'statusBar.update': hostError('unavailable', 'Desktop status bar unavailable')
    }
  })
  const worker = await mountWorker(main, { host })

  const state = await worker.request('quota.getState')
  const north = state.evaluated.reports.find((r) => r.metadata.accountId === 'acct-north-101')!

  const pinned = await worker.request('quota.setPin', { pinKey: north.pinKey })
  assert.equal(pinned.evaluated.pinnedKey, north.pinKey)

  const refreshed = await worker.request('quota.refresh')
  assert.equal(refreshed.refreshCount, 1)
  assert.equal(refreshed.evaluated.statusBar.text, 'OMP Synthetic: 40%')

  await worker.command('refresh')
  const finalState = await worker.request('quota.getState')
  assert.equal(finalState.refreshCount, 2)
  assert.equal(worker.posts.length, 3)

  await worker.deactivate()
})

test('delayed storage read across a refresh cannot stamp a stale snapshot with the newer sequence', async () => {
  const seededState = { fixtureId: 'default', refreshCount: 0, pinnedKey: null, sequence: 0 }
  const host = mockHost({ storage: { ompQuotaSyntheticState: seededState } })
  const worker = await mountWorker(main, { host })

  // Flush activate()'s initial read and status sync so the responders installed
  // below only observe the refresh under test.
  assert.equal((await worker.request('quota.getState')).sequence, 0)

  const staleSnapshot = structuredClone(seededState)

  // storage.get answers from the live store except for one deliberately delayed
  // read that was already in flight before the refresh wrote its record.
  const delayedRead = Promise.withResolvers<{ value: unknown }>()
  const staleReadEntered = Promise.withResolvers<void>()
  let delayNextRead = false
  // mockHost validates host-call params against the host API before dispatch.
  host.respond('storage.get', async ({ key }) => {
    if (delayNextRead) {
      delayNextRead = false
      staleReadEntered.resolve()
      return delayedRead.promise
    }
    return { value: host.data().storage[key] ?? null }
  })

  // The refresh has durably written its record once statusBar.update runs.
  const refreshCommitted = Promise.withResolvers<void>()
  host.respond('statusBar.update', async () => {
    refreshCommitted.resolve()
    return { ok: true as const }
  })

  delayNextRead = true
  const staleGet = worker.request('quota.getState')
  await staleReadEntered.promise

  const refresh = worker.request('quota.refresh')
  await refreshCommitted.promise

  // Resolve the older read only after the newer record (sequence 1) is stored.
  delayedRead.resolve({ value: staleSnapshot })

  const [stale, refreshed] = await Promise.all([staleGet, refresh])
  assert.equal(stale.sequence, 0)
  assert.equal(stale.refreshCount, 0)
  assert.ok(stale.sequence < refreshed.sequence)
  assert.equal(refreshed.sequence, 1)
  assert.equal(refreshed.refreshCount, 1)

  // The committed record, not the delayed snapshot, is what a later read sees.
  const latest = await worker.request('quota.getState')
  assert.equal(latest.sequence, 1)
  assert.equal(latest.refreshCount, 1)
  assert.equal(worker.posts.at(-1)?.payload.sequence, 1)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
