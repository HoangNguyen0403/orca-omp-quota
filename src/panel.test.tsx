import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import { buildRealisticOmpRawEnvelope, type RealisticFixtureOptions } from './fixtures.ts'
import * as panel from './panel'
import type { QuotaStatePayload } from './protocol.ts'
import { buildStatusBarSummary, decodeOmpEnvelope, evaluateEnvelope } from './quota.ts'
import type { QuotaErrorInfo } from './types.ts'

function makeLoadedPayload(
  options: RealisticFixtureOptions & {
    pinnedKey?: string | null
    sequence?: number
    refreshCount?: number
    stale?: boolean
    lastError?: QuotaErrorInfo | null
  } = {}
): QuotaStatePayload {
  const raw = buildRealisticOmpRawEnvelope(options)
  const decoded = decodeOmpEnvelope(JSON.stringify(raw))
  const evaluated = evaluateEnvelope(decoded, options.pinnedKey ?? null, {
    stale: options.stale,
    lastError: options.lastError ?? null
  })
  return {
    sequence: options.sequence ?? 1,
    refreshCount: options.refreshCount ?? 1,
    hasSnapshot: true,
    stale: Boolean(options.stale),
    lastError: options.lastError ?? null,
    evaluated,
    statusBar: evaluated.statusBar
  }
}

function makeUnloadedPayload(lastError: QuotaErrorInfo | null = null, sequence = 0): QuotaStatePayload {
  return {
    sequence,
    refreshCount: 0,
    hasSnapshot: false,
    stale: false,
    lastError,
    evaluated: null,
    statusBar: buildStatusBarSummary([], null, {
      hasSnapshot: false,
      stale: false,
      lastError
    })
  }
}

test('panel auto-refreshes on first open, renders 5h/weekly block, 0% vs unavailable, and pins cleanly', async () => {
  let hasSnapshot = false
  let refreshCount = 0
  let pinnedKey: string | null = null
  let sequence = 0

  const host = mockHost({
    requests: {
      'quota.getState': () =>
        hasSnapshot
          ? makeLoadedPayload({ refreshCount, pinnedKey, sequence })
          : makeUnloadedPayload(null, sequence),
      'quota.refresh': () => {
        hasSnapshot = true
        refreshCount += 1
        sequence += 1
        return makeLoadedPayload({ refreshCount, pinnedKey, sequence })
      },
      'quota.setPin': ({ pinKey }) => {
        pinnedKey = pinKey
        sequence += 1
        return makeLoadedPayload({ refreshCount, pinnedKey, sequence })
      }
    }
  })

  const view = await mount(panel, { host })
  await view.settled()

  assert.equal(refreshCount, 1)
  assert.ok(view.find({ text: 'OMP: 5 reports' }))
  assert.ok(view.find({ text: 'alice@example.test' }))
  assert.ok(view.find({ text: 'bob@example.test' }))
  assert.ok(view.find({ text: '100% remaining' }))
  assert.ok(view.find({ text: '0% remaining' }))
  assert.ok(view.find({ text: 'Unavailable' }))
  assert.ok(view.find({ text: 'Weekly limit exhausted — blocks usage' }))
  assert.ok(view.find({ text: 'Missing identity' }))
  assert.ok(view.find({ text: /reset time missing/ }))
  assert.ok(view.find({ text: 'No reset window' }))

  // Synthetic prototype chrome must not appear
  assert.equal(view.find({ text: /SYNTHETIC/i }), null)

  // Pin the first pinnable account (Alice shared-org, 40% remaining on 7d at refreshCount=1)
  const pinButtons = view.findAll({ role: 'button', text: 'Pin Account' })
  assert.equal(pinButtons.length, 4)
  await view.press(pinButtons[0])
  assert.ok(view.find({ text: 'OMP: 40%' }))

  // Refresh updates state
  await view.press({ text: 'Refresh' })
  assert.ok(view.find({ text: 'OMP: 35%' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('panel distinguishes missing binary from empty snapshot and renders stale + partial banners', async () => {
  const missingHost = mockHost({
    requests: {
      'quota.getState': () =>
        makeUnloadedPayload({
          code: 'missing_binary',
          message: 'OMP executable not found in trusted locations.'
        })
    }
  })
  const missingView = await mount(panel, { host: missingHost })
  await missingView.settled()
  assert.ok(missingView.find({ text: 'OMP Executable Not Found' }))
  assert.ok(missingView.find({ text: 'OMP: Missing binary' }))
  await missingView.unmount()

  const stalePartialHost = mockHost({
    requests: {
      'quota.getState': () =>
        makeLoadedPayload({
          includeInvalidReport: true,
          stale: true,
          lastError: { code: 'timeout', message: 'OMP usage command timed out.' }
        })
    }
  })
  const staleView = await mount(panel, { host: stalePartialHost })
  await staleView.settled()
  assert.ok(staleView.find({ text: 'STALE' }))
  assert.ok(staleView.find({ text: 'PARTIAL (1 invalid)' }))
  assert.ok(staleView.find({ text: /Stale snapshot retained after refresh error/ }))
  await staleView.unmount()
})

test('renders a bounded oversized-response state coherently', async () => {
  const oversizeError: QuotaErrorInfo = {
    code: 'output_limit',
    message: 'Quota view exceeded the panel response size budget.'
  }
  let sequence = 1
  const host = mockHost({
    requests: {
      'quota.getState': () => makeUnloadedPayload(oversizeError, sequence),
      'quota.refresh': () => {
        sequence += 1
        return makeUnloadedPayload(oversizeError, sequence)
      }
    }
  })

  const view = await mount(panel, { host })
  await view.settled()

  assert.ok(view.find({ text: 'OMP Quota Unavailable' }))
  assert.ok(view.find({ text: 'OMP: Error' }))

  const retry = view.find({ role: 'button', text: 'Retry' })
  assert.ok(retry)
  await view.press(retry)
  await view.settled()
  assert.ok(view.find({ text: 'OMP Quota Unavailable' }))
  assert.ok(view.find({ role: 'button', text: 'Retry' }))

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
        return makeLoadedPayload({ refreshCount: 1, sequence: 1 })
      }
    }
  })

  const view = await mount(panel, { host })
  await view.settled()
  assert.ok(view.find({ text: /Worker temporarily unavailable/ }))
  const retryBtn = view.find({ role: 'button', text: 'Retry' })
  assert.ok(retryBtn)

  await view.press(retryBtn)
  assert.ok(view.find({ text: 'OMP: 5 reports' }))
  assert.equal(attempts, 2)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('late stale response does not overwrite newer quota.updated event', { timeout: 15_000 }, async () => {
  const refreshGate = Promise.withResolvers<QuotaStatePayload>()
  const enteredGate = Promise.withResolvers<void>()
  let stateCalls = 0

  const host = mockHost({
    requests: {
      'quota.getState': () => {
        stateCalls += 1
        return stateCalls === 1
          ? makeLoadedPayload({ refreshCount: 1, sequence: 1 })
          : makeLoadedPayload({ refreshCount: 4, sequence: 5 })
      },
      'quota.refresh': () => {
        enteredGate.resolve()
        return refreshGate.promise
      }
    }
  })

  const view = await mount(panel, { host })
  await view.settled()

  const pressPromise = view.press({ text: 'Refresh' })
  await enteredGate.promise

  // Sequence-only invalidation triggers a getState pull at sequence 5 (Refresh #4)
  const postPromise = view.post('quota.updated', { sequence: 5 })

  refreshGate.resolve(makeLoadedPayload({ refreshCount: 2, sequence: 2 }))
  await Promise.all([pressPromise, postPromise])
  await view.settled()

  assert.ok(view.find({ text: /Refresh #\s*4\b/ }))
  assert.equal(view.find({ text: /Refresh #\s*2\b/ }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
