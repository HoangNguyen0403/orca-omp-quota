import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import { buildSyntheticEnvelope } from './fixtures.ts'
import * as panel from './panel'
import type { QuotaStatePayload } from './protocol.ts'
import { evaluateEnvelope } from './quota.ts'
import type { SyntheticFixtureId } from './types.ts'

function makePayload(
  fixtureId: SyntheticFixtureId,
  refreshCount: number,
  pinnedKey: string | null,
  sequence = 1
): QuotaStatePayload {
  const envelope = buildSyntheticEnvelope(fixtureId, undefined, refreshCount)
  return {
    synthetic: true,
    sequence,
    fixtureId,
    refreshCount,
    evaluated: evaluateEnvelope(envelope, pinnedKey)
  }
}

test('panel renders synthetic label, pin actions, 0% vs unavailable, and refreshes cleanly', async () => {
  let fixtureId: SyntheticFixtureId = 'default'
  let refreshCount = 0
  let pinnedKey: string | null = null
  let sequence = 1

  const host = mockHost({
    requests: {
      'quota.getState': () => makePayload(fixtureId, refreshCount, pinnedKey, sequence),
      'quota.refresh': () => {
        refreshCount += 1
        sequence += 1
        fixtureId = 'refreshed'
        return makePayload(fixtureId, refreshCount, pinnedKey, sequence)
      },
      'quota.setPin': ({ pinKey }) => {
        pinnedKey = pinKey
        sequence += 1
        return makePayload(fixtureId, refreshCount, pinnedKey, sequence)
      },
      'quota.setFixture': ({ fixtureId: nextId }) => {
        fixtureId = nextId
        sequence += 1
        return makePayload(fixtureId, refreshCount, pinnedKey, sequence)
      }
    }
  })

  const view = await mount(panel, { host })
  await view.settled()
  assert.ok(view.find({ text: 'SYNTHETIC PROTOTYPE' }))
  assert.ok(view.find({ text: 'OMP Synthetic: 4 reports' }))
  assert.ok(view.find({ text: '0% remaining' }))
  assert.ok(view.find({ text: 'Unavailable' }))
  assert.ok(view.find({ text: 'Missing identity' }))
  assert.ok(view.find({ text: /reset time missing/ }))
  assert.ok(view.find({ text: 'No reset window' }))

  // Pin the first pinnable account
  const pinButtons = view.findAll({ role: 'button', text: 'Pin Account' })
  assert.equal(pinButtons.length, 3)
  await view.press(pinButtons[0])
  assert.ok(view.find({ text: 'OMP Synthetic: 45%' }))

  // Refresh updates state
  await view.press({ text: 'Refresh Synthetic' })
  assert.ok(view.find({ text: 'OMP Synthetic: 40%' }))

  // Switch to ambiguous fixture
  await view.select({ label: 'Prototype Fixture (Synthetic Only)' }, 'ambiguous')
  assert.ok(view.find({ text: 'Ambiguous identity' }))
  assert.ok(view.find({ text: 'Unpinnable (ambiguous identity)' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('initial getState rejection offers Retry action that recovers', async () => {
  let attempts = 0
  const host = mockHost({
    requests: {
      'quota.getState': () => {
        attempts += 1
        if (attempts === 1) {
          throw hostError('unavailable', 'Worker temporarily unavailable')
        }
        return makePayload('default', 0, null, 1)
      }
    }
  })

  const view = await mount(panel, { host })
  await view.settled()
  assert.ok(view.find({ text: /Worker temporarily unavailable/ }))
  const retryBtn = view.find({ role: 'button', text: 'Retry' })
  assert.ok(retryBtn)

  await view.press(retryBtn)
  assert.ok(view.find({ text: 'OMP Synthetic: 4 reports' }))
  assert.equal(attempts, 2)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('late stale response does not overwrite newer quota.updated event', { timeout: 15_000 }, async () => {
  const refreshGate = Promise.withResolvers<QuotaStatePayload>()
  const enteredGate = Promise.withResolvers<void>()

  const host = mockHost({
    requests: {
      'quota.getState': () => makePayload('default', 0, null, 1),
      'quota.refresh': () => {
        enteredGate.resolve()
        return refreshGate.promise
      }
    }
  })

  const view = await mount(panel, { host })
  await view.settled()

  // Start an in-flight refresh that will later resolve with stale sequence 2.
  // Neither view.press nor view.post may be awaited here: both settle through
  // mockHost.idle(), which awaits every in-flight host call, so awaiting them
  // before the mocked request resolves deadlocks.
  const pressPromise = view.press({ text: 'Refresh Synthetic' })
  await enteredGate.promise

  // Newer event (sequence 5, refreshCount 4) arrives first. view.post delivers
  // it to the panel synchronously, then its own settle waits on the refresh.
  const postPromise = view.post('quota.updated', makePayload('refreshed', 4, null, 5))

  // Now the stale refresh response (sequence 2, refreshCount 1) resolves
  refreshGate.resolve(makePayload('refreshed', 1, null, 2))
  await Promise.all([pressPromise, postPromise])
  await view.settled()

  // Panel must keep the newer state (Refresh #4), not revert to Refresh #1.
  // The matcher sees joined Text children ("Refresh # 4"), hence \s*.
  assert.ok(view.find({ text: /Refresh #\s*4\b/ }))
  assert.equal(view.find({ text: /Refresh #\s*1\b/ }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
