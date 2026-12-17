import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { BASE_EPOCH, buildRealisticOmpRawEnvelope, createFakeOmpScript } from './fixtures.ts'
import panelCheck from './panel.check.ts'
import * as main from './worker'

test('activation does not spawn OMP, command/panel refresh fetches live JSON, and status bar omits identity', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'omp-worker-test-'))
  try {
    const countFile = path.join(tmpDir, 'calls.txt')
    const raw0 = buildRealisticOmpRawEnvelope({ refreshCount: 0 })
    const raw1 = buildRealisticOmpRawEnvelope({ refreshCount: 1 })
    const fakeOmp = await createFakeOmpScript(
      tmpDir,
      'omp-fake',
      `#!${process.execPath}
const fs = require('node:fs');
let n = 0;
try { n = Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8').trim()) || 0; } catch {}
n += 1;
fs.writeFileSync(${JSON.stringify(countFile)}, String(n));
const payload = n === 1 ? ${JSON.stringify(raw0)} : ${JSON.stringify(raw1)};
process.stdout.write(JSON.stringify(payload));
`
    )

    const host = mockHost({ settings: { ompExecutablePath: fakeOmp } })
    const worker = await mountWorker(main, { host })

    // No child spawned on activation or getState
    await worker.request('quota.getState')
    await assert.rejects(() => readFile(countFile, 'utf8'))

    const callsBeforeGetState = worker.host.callsOf('statusBar.update').length
    const initial = await worker.request('quota.getState')
    assert.equal(initial.hasSnapshot, false)
    assert.equal(initial.statusBar.text, 'OMP: --')
    assert.equal(worker.host.callsOf('statusBar.update').length, callsBeforeGetState)

    // Trigger refresh via status-item command ingress
    await worker.command('refresh')
    const afterFirst = await worker.request('quota.getState')
    assert.equal(afterFirst.hasSnapshot, true)
    assert.equal(afterFirst.refreshCount, 1)
    assert.equal(afterFirst.evaluated?.reports.length, 5)

    // Pin Alice's shared-org Codex account (45% remaining on 7d)
    const aliceShared = afterFirst.evaluated!.reports.find(
      (r) => r.metadata.email === 'alice@example.test' && r.metadata.orgId === 'org-shared-1'
    )!
    assert.ok(aliceShared.pinKey?.startsWith('pin_v2_'))
    const pinned = await worker.request('quota.setPin', { pinKey: aliceShared.pinKey })
    assert.equal(pinned.statusBar.text, 'OMP: 45%')

    // Second refresh via panel request
    const afterSecond = await worker.request('quota.refresh')
    assert.equal(afterSecond.refreshCount, 2)
    assert.equal(afterSecond.statusBar.text, 'OMP: 40%')

    // Storage must NEVER contain raw snapshots or personal identities
    const persistedJson = JSON.stringify(host.data().storage)
    assert.equal(persistedJson.includes('alice@example.test'), false)
    assert.equal(persistedJson.includes('codex-shared-acct'), false)
    assert.equal(persistedJson.includes('cred-slot-alice'), false)

    // Status bar calls must NEVER contain personal identities
    const statusCalls = worker.host.callsOf('statusBar.update') as Array<{
      text?: string
      tooltip?: string
    }>
    for (const params of statusCalls) {
      const combined = `${params.text ?? ''} ${params.tooltip ?? ''}`
      assert.equal(combined.includes('alice@example.test'), false)
      assert.equal(combined.includes('codex-shared-acct'), false)
      assert.equal(combined.includes('Shared Workspace'), false)
    }

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('ignores legacy synthetic pinKey and legacy customEnvelope in storage', async () => {
  const host = mockHost({
    storage: {
      ompQuotaState: {
        refreshCount: 2,
        pinnedKey: '["provider-alpha.example.test","acct-north-101"]',
        sequence: 3
      },
      ompQuotaSyntheticState: {
        fixtureId: 'default',
        customEnvelope: { reports: [{ provider: 'legacy' }] }
      }
    }
  })
  const worker = await mountWorker(main, { host })
  const state = await worker.request('quota.getState')
  assert.equal(state.hasSnapshot, false)
  assert.equal(state.statusBar.pinResolution, 'unloaded')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('shares single in-flight fetch across concurrent command and panel refresh, and serializes with setPin', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'omp-worker-conc-'))
  try {
    const countFile = path.join(tmpDir, 'calls.txt')
    const raw = buildRealisticOmpRawEnvelope()
    const fakeOmp = await createFakeOmpScript(
      tmpDir,
      'omp-conc',
      `#!${process.execPath}
const fs = require('node:fs');
let n = 0;
try { n = Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8').trim()) || 0; } catch {}
n += 1;
fs.writeFileSync(${JSON.stringify(countFile)}, String(n));
setTimeout(() => {
  process.stdout.write(${JSON.stringify(JSON.stringify(raw))});
}, 50);
`
    )

    const host = mockHost({ settings: { ompExecutablePath: fakeOmp } })
    const worker = await mountWorker(main, { host })

    // Concurrent command refresh + panel refresh share ONE child spawn
    const [, panelRes] = await Promise.all([
      worker.command('refresh'),
      worker.request('quota.refresh')
    ])
    assert.equal(panelRes.refreshCount, 1)
    const calls = Number((await readFile(countFile, 'utf8')).trim())
    assert.equal(calls, 1)

    const alice = panelRes.evaluated!.reports.find(
      (r) => r.metadata.email === 'alice@example.test' && r.metadata.orgId === 'org-shared-1'
    )!
    const pinRes = await worker.request('quota.setPin', { pinKey: alice.pinKey })
    assert.ok(pinRes.sequence > panelRes.sequence)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('retains last valid snapshot in memory with stale state on global fetch failure', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'omp-worker-stale-'))
  try {
    const flagFile = path.join(tmpDir, 'fail.flag')
    const raw = buildRealisticOmpRawEnvelope({ now: BASE_EPOCH })
    const fakeOmp = await createFakeOmpScript(
      tmpDir,
      'omp-stale',
      `#!${process.execPath}
const fs = require('node:fs');
if (fs.existsSync(${JSON.stringify(flagFile)})) {
  process.stderr.write('SECRET_STDERR_SHOULD_NOT_LEAK');
  process.exit(1);
}
process.stdout.write(${JSON.stringify(JSON.stringify(raw))});
`
    )

    const host = mockHost({ settings: { ompExecutablePath: fakeOmp } })
    const worker = await mountWorker(main, { host })

    const first = await worker.request('quota.refresh')
    assert.equal(first.stale, false)
    assert.equal(first.evaluated?.generatedAt, BASE_EPOCH)

    // Enable failure on next refresh
    await createFakeOmpScript(tmpDir, 'fail.flag', '1')
    const second = await worker.request('quota.refresh')
    assert.equal(second.hasSnapshot, true)
    assert.equal(second.stale, true)
    assert.equal(second.lastError?.code, 'nonzero_exit')
    assert.equal(second.lastError?.message.includes('SECRET_STDERR_SHOULD_NOT_LEAK'), false)
    assert.equal(second.evaluated?.generatedAt, BASE_EPOCH)
    assert.equal(second.statusBar.text.includes('(Stale)'), true)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('isolates statusBar.update rejection from authoritative state and panel posts', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'omp-worker-iso-'))
  try {
    const raw = buildRealisticOmpRawEnvelope()
    const fakeOmp = await createFakeOmpScript(
      tmpDir,
      'omp-iso',
      `#!${process.execPath}
process.stdout.write(${JSON.stringify(JSON.stringify(raw))});
`
    )

    const host = mockHost({
      settings: { ompExecutablePath: fakeOmp },
      results: {
        'statusBar.update': () => {
          throw hostError('unavailable', 'Status bar unavailable')
        }
      }
    })
    const worker = await mountWorker(main, { host })

    const res = await worker.request('quota.refresh')
    assert.equal(res.hasSnapshot, true)
    assert.equal(res.refreshCount, 1)
    assert.equal(worker.posts.length, 1)
    assert.equal(worker.posts[0].event, 'quota.updated')
    assert.deepEqual(worker.posts[0].payload, { sequence: res.sequence })

    await worker.deactivate()
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('storage write failure leaves authoritative state, sequence, and events unchanged', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'omp-worker-storerr-'))
  try {
    const raw = buildRealisticOmpRawEnvelope()
    const fakeOmp = await createFakeOmpScript(
      tmpDir,
      'omp-storerr',
      `#!${process.execPath}
process.stdout.write(${JSON.stringify(JSON.stringify(raw))});
`
    )

    let failStorageSet = false
    const host = mockHost({
      settings: { ompExecutablePath: fakeOmp },
      results: {
        'storage.set': () => {
          if (failStorageSet) {
            throw hostError('action_failed', 'Disk full')
          }
          return { ok: true }
        }
      }
    })
    const worker = await mountWorker(main, { host })

    const okRes = await worker.request('quota.refresh')
    assert.equal(okRes.sequence, 1)
    const postsBefore = worker.posts.length

    failStorageSet = true
    await assert.rejects(() => worker.request('quota.refresh'), { code: 'action_failed' })

    const afterFail = await worker.request('quota.getState')
    assert.equal(afterFail.sequence, 1)
    assert.equal(afterFail.refreshCount, 1)
    assert.equal(worker.posts.length, postsBefore)

    await worker.deactivate()
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('settings read failure fails closed without default discovery and preserves a stale snapshot', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'omp-worker-settings-'))
  try {
    const countFile = path.join(tmpDir, 'calls.txt')
    const raw = buildRealisticOmpRawEnvelope({ now: BASE_EPOCH })
    const fakeOmp = await createFakeOmpScript(
      tmpDir,
      'omp-settings',
      `#!${process.execPath}
const fs = require('node:fs');
let n = 0;
try { n = Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8').trim()) || 0; } catch {}
fs.writeFileSync(${JSON.stringify(countFile)}, String(n + 1));
process.stdout.write(${JSON.stringify(JSON.stringify(raw))});
`
    )

    let settingsMode: 'path' | 'fail' = 'fail'
    const host = mockHost({
      results: {
        'settings.get': () => {
          if (settingsMode === 'fail') {
            throw hostError('unavailable', 'RAW_SETTINGS_BACKEND_DETAIL')
          }
          return { settings: { ompExecutablePath: fakeOmp } }
        }
      }
    })
    const worker = await mountWorker(main, { host })
    const originalUserInfo = os.userInfo

    try {
      // A settings read failure must not fall back to OS default discovery.
      Object.defineProperty(os, 'userInfo', {
        configurable: true,
        value: () => {
          throw new Error('default account lookup must not run after a settings failure')
        }
      })
      const failedFresh = await worker.request('quota.refresh')
      assert.equal(failedFresh.hasSnapshot, false)
      assert.equal(failedFresh.lastError?.code, 'nonzero_exit')
      assert.equal(
        failedFresh.lastError?.message,
        'OMP plugin settings could not be read; refusing to discover or run OMP.'
      )
      assert.equal(failedFresh.lastError?.message.includes('RAW_SETTINGS_BACKEND_DETAIL'), false)
      await assert.rejects(() => readFile(countFile, 'utf8'))

      // A successful read with a concrete path executes normally again.
      settingsMode = 'path'
      Object.defineProperty(os, 'userInfo', { configurable: true, value: originalUserInfo })
      const loaded = await worker.request('quota.refresh')
      assert.equal(loaded.hasSnapshot, true)
      assert.equal(loaded.refreshCount, 1)
      assert.equal(Number((await readFile(countFile, 'utf8')).trim()), 1)

      // A later failure keeps the last snapshot stale and never re-spawns.
      settingsMode = 'fail'
      Object.defineProperty(os, 'userInfo', {
        configurable: true,
        value: () => {
          throw new Error('default account lookup must not run after a settings failure')
        }
      })
      const stale = await worker.request('quota.refresh')
      assert.equal(stale.hasSnapshot, true)
      assert.equal(stale.stale, true)
      assert.equal(stale.evaluated?.generatedAt, BASE_EPOCH)
      assert.equal(stale.lastError?.code, 'nonzero_exit')
      assert.equal(
        stale.lastError?.message,
        'OMP plugin settings could not be read; refusing to discover or run OMP.'
      )
      assert.equal(Number((await readFile(countFile, 'utf8')).trim()), 1)
      assert.equal(worker.posts.at(-1)?.event, 'quota.updated')
      assert.deepEqual(worker.posts.at(-1)?.payload, { sequence: stale.sequence })
    } finally {
      Object.defineProperty(os, 'userInfo', { configurable: true, value: originalUserInfo })
    }

    await worker.deactivate()
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('bounds an oversized response below the IPC ceiling and emits a compact invalidation', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'omp-worker-oversize-'))
  try {
    const base = buildRealisticOmpRawEnvelope({ now: BASE_EPOCH })
    const baseReport = base.reports[0] as Record<string, unknown>
    const reports: unknown[] = []
    for (let i = 0; i < 140; i += 1) {
      const clone = structuredClone(baseReport) as {
        metadata: Record<string, unknown>
      }
      clone.metadata.email = `oversize-user-${i}@example.test`
      clone.metadata.credentialId = `oversize-cred-${i}`
      clone.metadata.orgName = `Oversize Org ${i} ${'n'.repeat(2000)}`
      reports.push(clone)
    }
    const oversizedRaw = { ...base, reports }
    assert.ok(
      Buffer.byteLength(JSON.stringify(oversizedRaw), 'utf8') > 256 * 1024,
      'fixture must cross the real response ceiling'
    )

    const fakeOmp = await createFakeOmpScript(
      tmpDir,
      'omp-oversize',
      `#!${process.execPath}
process.stdout.write(${JSON.stringify(JSON.stringify(oversizedRaw))});
`
    )

    const host = mockHost({ settings: { ompExecutablePath: fakeOmp } })
    const worker = await mountWorker(main, { host })

    const bounded = await worker.request('quota.refresh')
    assert.ok(
      Buffer.byteLength(JSON.stringify(bounded), 'utf8') <= main.MAX_IPC_RESPONSE_BYTES
    )
    assert.equal(bounded.hasSnapshot, false)
    assert.equal(bounded.evaluated, null)
    assert.equal(bounded.lastError?.code, 'output_limit')
    assert.equal(bounded.statusBar.text, 'OMP: Error')

    const invalidation = worker.posts.at(-1)
    assert.equal(invalidation?.event, 'quota.updated')
    assert.deepEqual(invalidation?.payload, { sequence: bounded.sequence })
    assert.ok(JSON.stringify(invalidation?.payload).length < 100)

    const pulled = await worker.request('quota.getState')
    assert.ok(
      Buffer.byteLength(JSON.stringify(pulled), 'utf8') <= main.MAX_IPC_RESPONSE_BYTES
    )
    assert.equal(pulled.lastError?.code, 'output_limit')

    const stored = JSON.stringify(host.data().storage)
    assert.equal(stored.includes('oversize-user-0@example.test'), false)
    assert.equal(stored.includes('Oversize Org 0'), false)

    await worker.deactivate()
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('unload during in-flight refresh cancels cleanly without refresh error or post', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'omp-worker-unload-'))
  try {
    const slowOmp = await createFakeOmpScript(
      tmpDir,
      'omp-slow',
      `#!${process.execPath}
setTimeout(() => {}, 10000);
`
    )

    const host = mockHost({ settings: { ompExecutablePath: slowOmp } })
    const worker = await mountWorker(main, { host })
    await worker.request('quota.getState')
    const statusCallsBefore = worker.host.callsOf('statusBar.update').length
    const postsBefore = worker.posts.length

    const refreshPromise = worker.request('quota.refresh')
    await new Promise((r) => setTimeout(r, 40))
    await worker.deactivate()

    const cancelledRes = await refreshPromise
    assert.equal(cancelledRes.hasSnapshot, false)
    assert.equal(cancelledRes.lastError, null)
    assert.equal(worker.posts.length, postsBefore)
    assert.equal(worker.host.callsOf('statusBar.update').length, statusCallsBefore)
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('overlapping pin and refresh preserve pin across refresh, and fresh empty state is distinct from error', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'omp-worker-overlap-'))
  try {
    let mode: 'empty' | 'full' = 'empty'
    const emptyRaw = {
      generatedAt: BASE_EPOCH,
      reports: [],
      accountsWithoutUsage: [],
      disabledCredentials: []
    }
    const fullRaw = buildRealisticOmpRawEnvelope({ refreshCount: 0 })
    const flagFile = path.join(tmpDir, 'mode.txt')
    const fakeOmp = await createFakeOmpScript(
      tmpDir,
      'omp-overlap',
      `#!${process.execPath}
const fs = require('node:fs');
const mode = fs.existsSync(${JSON.stringify(flagFile)}) ? 'full' : 'empty';
const payload = mode === 'empty' ? ${JSON.stringify(emptyRaw)} : ${JSON.stringify(fullRaw)};
setTimeout(() => process.stdout.write(JSON.stringify(payload)), 30);
`
    )

    const host = mockHost({ settings: { ompExecutablePath: fakeOmp } })
    const worker = await mountWorker(main, { host })

    // Fresh empty state succeeds with hasSnapshot: true, 0 reports, no error
    const emptyRes = await worker.request('quota.refresh')
    assert.equal(emptyRes.hasSnapshot, true)
    assert.equal(emptyRes.lastError, null)
    assert.equal(emptyRes.evaluated?.reports.length, 0)

    mode = 'full'
    await createFakeOmpScript(tmpDir, 'mode.txt', mode)
    const fullRes = await worker.request('quota.refresh')
    const alice = fullRes.evaluated!.reports.find(
      (r) => r.metadata.email === 'alice@example.test' && r.metadata.orgId === 'org-shared-1'
    )!

    // Overlap setPin + refresh
    const [pinRes, refreshRes] = await Promise.all([
      worker.request('quota.setPin', { pinKey: alice.pinKey }),
      worker.request('quota.refresh')
    ])
    assert.ok(pinRes.sequence !== refreshRes.sequence)
    assert.equal(refreshRes.evaluated?.pinnedKey, alice.pinKey)

    await worker.deactivate()
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('panel.check.ts defaultState isolates check from invoking real host OMP', async () => {
  const host = mockHost(panelCheck.defaultState)
  const worker = await mountWorker(main, { host })
  const res = await worker.request('quota.refresh')
  assert.equal(res.hasSnapshot, false)
  assert.equal(res.lastError?.code, 'missing_binary')
  await worker.deactivate()
})
