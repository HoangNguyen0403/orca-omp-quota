import assert from 'node:assert/strict'
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { BASE_EPOCH, buildRealisticOmpRawEnvelope, createFakeOmpScript } from '../src/fixtures.ts'
import {
  assertSupportedHostPlatform,
  buildSafeEnv,
  createOmpRunner,
  OmpCliError,
  resolveOmpExecutable
} from '../src/omp-cli.ts'
import {
  buildStablePinKey,
  canPinReport,
  computeComparableRemainingFraction,
  decodeOmpEnvelope,
  evaluateEnvelope,
  isValidPinKey
} from '../src/quota.ts'

describe('OMP Quota domain & decoder rules', () => {
  test('decodes realistic OMP JSON, ignores top-level capacity, and uses opaque pin digests', () => {
    const raw = buildRealisticOmpRawEnvelope()
    const decoded = decodeOmpEnvelope(JSON.stringify(raw))
    assert.equal(decoded.partial, false)
    assert.equal(decoded.invalidReportCount, 0)
    assert.equal(decoded.envelope.reports.length, 5)
    assert.equal('capacity' in decoded.envelope, false)

    const evaluated = evaluateEnvelope(decoded, null, { now: BASE_EPOCH })

    // Codex rows with same accountId & orgId but different email & credentialId
    const codexAlice = evaluated.reports.find(
      (r) => r.provider === 'openai-codex' && r.metadata.email === 'alice@example.test' && r.metadata.orgId === 'org-shared-1'
    )
    const codexBob = evaluated.reports.find(
      (r) => r.provider === 'openai-codex' && r.metadata.email === 'bob@example.test' && r.metadata.orgId === 'org-shared-1'
    )
    assert.ok(codexAlice && codexBob)
    assert.equal(codexAlice.metadata.accountId, codexBob.metadata.accountId)
    assert.equal(codexAlice.metadata.orgId, codexBob.metadata.orgId)
    assert.notEqual(codexAlice.pinKey, codexBob.pinKey)
    assert.ok(isValidPinKey(codexAlice.pinKey))
    assert.ok(isValidPinKey(codexBob.pinKey))

    // credentialId is never exposed in view metadata
    assert.equal('credentialId' in codexAlice.metadata, false)
    assert.equal('credentialId' in codexBob.metadata, false)

    // Same-email different tenant has distinct pinKey and survives reorder
    const codexAliceEnt = evaluated.reports.find(
      (r) => r.provider === 'openai-codex' && r.metadata.orgId === 'org-enterprise-2'
    )
    assert.ok(codexAliceEnt)
    assert.notEqual(codexAlice.pinKey, codexAliceEnt.pinKey)

    const reorderedDecoded = decodeOmpEnvelope(
      JSON.stringify({ ...raw, reports: [...raw.reports].reverse() })
    )
    const pinnedReordered = evaluateEnvelope(reorderedDecoded, codexAliceEnt.pinKey, {
      now: BASE_EPOCH
    })
    const resolved = pinnedReordered.reports.find((r) => r.isPinned)
    assert.ok(resolved)
    assert.equal(resolved.metadata.orgId, 'org-enterprise-2')
    assert.equal(pinnedReordered.statusBar.pinResolution, 'resolved')
    assert.equal(pinnedReordered.statusBar.text, 'OMP: 0%')
  })

  test('rejects legacy synthetic pin keys and marks ambiguous duplicates unpinnable', () => {
    const raw = buildRealisticOmpRawEnvelope({ includeAmbiguous: true })
    const decoded = decodeOmpEnvelope(JSON.stringify(raw))
    const evaluated = evaluateEnvelope(decoded, null, { now: BASE_EPOCH })

    const dups = evaluated.reports.filter((r) => r.metadata.email === 'duplicate@example.test')
    assert.equal(dups.length, 2)
    for (const dup of dups) {
      assert.equal(dup.identityStatus, 'ambiguous')
      assert.equal(dup.canPin, false)
      assert.ok(dup.pinKey !== null)
    }
    assert.equal(canPinReport(decoded, dups[0].pinKey!), false)

    // Legacy synthetic JSON-array pin key is rejected
    const legacyPin = '["openai-codex","codex-shared-acct","org-shared-1","","alice@example.test","Shared Workspace"]'
    assert.equal(isValidPinKey(legacyPin), false)
    assert.equal(canPinReport(decoded, legacyPin), false)

    // Missing identity is viewable but unpinnable
    const missing = evaluated.reports.find((r) => r.provider === 'custom-provider')!
    assert.equal(missing.identityStatus, 'missing')
    assert.equal(missing.canPin, false)
    assert.equal(missing.pinKey, null)
    assert.equal(buildStablePinKey({ provider: 'custom-provider', fetchedAt: 1, limits: [] }), null)
  })

  test('Anthropic 5h 100% raw remaining with no reset and weekly exhausted annotates weekly block without fabricating 5h reset', () => {
    const raw = buildRealisticOmpRawEnvelope()
    const decoded = decodeOmpEnvelope(JSON.stringify(raw))
    const evaluated = evaluateEnvelope(decoded, null, { now: BASE_EPOCH })

    const anth = evaluated.reports.find((r) => r.provider === 'anthropic')!
    assert.ok(anth)
    const fiveHour = anth.limits.find((l) => l.id === 'anthropic-5h')!
    const weekly = anth.limits.find((l) => l.id === 'anthropic-7d')!

    assert.equal(fiveHour.remainingFraction, 1)
    assert.equal(fiveHour.resetState, 'missing-reset')
    assert.equal(fiveHour.resetsAt, undefined)

    assert.equal(weekly.remainingFraction, 0)
    assert.equal(weekly.availability, 'zero')
    assert.equal(weekly.resetState, 'has-reset')

    assert.equal(anth.lowestRemainingFraction, 0)
    assert.equal(anth.weeklyBlock?.blocked, true)

    const pinnedAnth = evaluateEnvelope(decoded, anth.pinKey, { now: BASE_EPOCH })
    assert.equal(pinnedAnth.statusBar.text, 'OMP: 0% (Blocked)')
    assert.equal(pinnedAnth.statusBar.tone, 'danger')
  })

  test('preserves passed reset without fake refill and marks partial on invalid individual reports', () => {
    const raw = buildRealisticOmpRawEnvelope({
      includePassedReset: true,
      includeInvalidReport: true
    })
    const decoded = decodeOmpEnvelope(JSON.stringify(raw))
    assert.equal(decoded.partial, true)
    assert.equal(decoded.invalidReportCount, 1)
    assert.equal(decoded.envelope.reports.length, 5)

    const evaluated = evaluateEnvelope(decoded, null, { now: BASE_EPOCH })
    assert.equal(evaluated.partial, true)
    assert.equal(evaluated.invalidReportCount, 1)

    const codexAlice = evaluated.reports.find(
      (r) => r.provider === 'openai-codex' && r.metadata.email === 'alice@example.test' && r.metadata.orgId === 'org-shared-1'
    )!
    const fiveHour = codexAlice.limits.find((l) => l.id === 'codex-5h')!
    assert.equal(fiveHour.resetPassed, true)
    assert.equal(fiveHour.remainingFraction, 0.72)

    assert.equal(computeComparableRemainingFraction({ remainingFraction: 0 }), 0)
    assert.equal(computeComparableRemainingFraction({ unit: 'events' }), null)
  })

  test('never leaks identities, credentialId, or arbitrary upstream reasons in status chrome or skipped views', () => {
    const raw = buildRealisticOmpRawEnvelope()
    const decoded = decodeOmpEnvelope(JSON.stringify(raw))
    const evaluated = evaluateEnvelope(decoded, null, { now: BASE_EPOCH, stale: true })

    const sensitive = [
      'alice@example.test',
      'bob@example.test',
      'claude@example.test',
      'codex-shared-acct',
      'cred-slot-alice',
      'cred-slot-bob',
      'cred-anth-1',
      'Shared Workspace',
      'Enterprise Org',
      'proj-ent-9',
      'UPSTREAM_INTERNAL_NO_USAGE_DETAIL',
      'UPSTREAM_SECRET_REVOKED_REASON',
      'UPSTREAM_ORG_POLICY_DETAIL'
    ]

    const skippedSerialized = JSON.stringify([
      evaluated.accountsWithoutUsage,
      evaluated.disabledCredentials,
      evaluated.orgPolicyRejectedAccounts
    ])
    for (const secret of sensitive) {
      assert.equal(skippedSerialized.includes(secret), false, `Skipped view leaked ${secret}`)
    }

    for (const report of evaluated.reports) {
      const staleEval = evaluateEnvelope(decoded, report.pinKey, { now: BASE_EPOCH, stale: true })
      const chrome = `${staleEval.statusBar.text} ${staleEval.statusBar.tooltip}`
      for (const secret of sensitive) {
        assert.equal(chrome.includes(secret), false, `Status chrome leaked ${secret}: ${chrome}`)
      }
    }
  })

  test('rejects invalid JSON, malformed envelope, or all-invalid nonempty reports as invalid_schema while allowing valid empty', () => {
    assert.throws(() => decodeOmpEnvelope('{not-json'), { code: 'invalid_schema' })
    assert.throws(() => decodeOmpEnvelope('{"generatedAt": 123}'), { code: 'invalid_schema' })
    assert.throws(
      () =>
        decodeOmpEnvelope(
          JSON.stringify({
            generatedAt: BASE_EPOCH,
            reports: [{ provider: '', fetchedAt: 'bad', limits: null }],
            accountsWithoutUsage: [],
            disabledCredentials: []
          })
        ),
      { code: 'invalid_schema' }
    )

    const emptyValid = decodeOmpEnvelope(
      JSON.stringify({
        generatedAt: BASE_EPOCH,
        reports: [],
        accountsWithoutUsage: [],
        disabledCredentials: []
      })
    )
    assert.equal(emptyValid.partial, false)
    assert.equal(emptyValid.envelope.reports.length, 0)
  })

  test('pin stays stable when orgName changes if orgId exists, and weekly exhausted without numeric fraction blocks healthy summary', () => {
    const raw = buildRealisticOmpRawEnvelope()
    const decoded1 = decodeOmpEnvelope(JSON.stringify(raw))
    const eval1 = evaluateEnvelope(decoded1, null, { now: BASE_EPOCH })
    const alice1 = eval1.reports.find(
      (r) => r.metadata.email === 'alice@example.test' && r.metadata.orgId === 'org-shared-1'
    )!

    const renamedRaw = structuredClone(raw)
    ;(renamedRaw.reports[0] as { metadata: { orgName: string } }).metadata.orgName = 'Renamed Org'
    const decoded2 = decodeOmpEnvelope(JSON.stringify(renamedRaw))
    const eval2 = evaluateEnvelope(decoded2, alice1.pinKey, { now: BASE_EPOCH })
    assert.equal(eval2.statusBar.pinResolution, 'resolved')
    assert.equal(eval2.reports[0].pinKey, alice1.pinKey)

    // Weekly exhausted status with NO numeric fraction while 5h is 100%
    const weeklyNoNum = decodeOmpEnvelope(
      JSON.stringify({
        generatedAt: BASE_EPOCH,
        accountsWithoutUsage: [],
        disabledCredentials: [],
        reports: [
          {
            provider: 'anthropic',
            fetchedAt: BASE_EPOCH,
            metadata: { accountId: 'anth-nonum', email: 'nonum@example.test' },
            limits: [
              {
                id: 'anth-5h',
                label: '5-Hour Session',
                scope: { provider: 'anthropic', windowId: '5h', shared: false },
                window: { id: '5h', label: '5h', durationMs: 18_000_000 },
                amount: { remainingFraction: 1, unit: 'percent' },
                status: 'ok'
              },
              {
                id: 'anth-7d',
                label: 'Weekly Usage',
                scope: { provider: 'anthropic', windowId: '7d', shared: false },
                window: { id: '7d', label: '7d', durationMs: 604_800_000, resetsAt: BASE_EPOCH + 3_600_000 },
                amount: { unit: 'percent' },
                status: 'exhausted'
              }
            ]
          }
        ]
      })
    )
    const pinKey = buildStablePinKey(weeklyNoNum.envelope.reports[0])!
    const evalBlocked = evaluateEnvelope(weeklyNoNum, pinKey, { now: BASE_EPOCH })
    assert.equal(evalBlocked.reports[0].weeklyBlock?.blocked, true)
    assert.equal(evalBlocked.statusBar.tone, 'danger')
    assert.equal(evalBlocked.statusBar.text, 'OMP: Blocked')
  })
})

async function writeExecutable(
  dir: string,
  name: string,
  body = '#!/bin/sh\nexit 0\n'
): Promise<string> {
  const filePath = path.join(dir, name)
  await writeFile(filePath, body, 'utf8')
  await chmod(filePath, 0o755)
  return filePath
}

// OS process readiness and exit cannot be driven by fake timers; this is a
// bounded poll of the platform handshake, not a fixed-duration sleep.
async function waitForPidFile(filePath: string, timeoutMs = 3000): Promise<number> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const text = (await readFile(filePath, 'utf8')).trim()
      if (text.length > 0) {
        const pid = Number(text)
        if (Number.isInteger(pid) && pid > 0) {
          return pid
        }
      }
    } catch {
      // File not written yet
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for pid file ${filePath}`)
}

async function waitForProcessGone(pid: number, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
        return true
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return false
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

async function createSafePathEntry(homeDir: string, name = '.bun'): Promise<string> {
  const binDir = path.join(homeDir, name, 'bin')
  await mkdir(binDir, { recursive: true })
  await chmod(path.join(homeDir, name), 0o755)
  await chmod(binDir, 0o755)
  return binDir
}

describe('OMP CLI process boundary', () => {
  test('executes fixed argv with neutral env, private cwd, shares in-flight fetch, and classifies errors safely', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'omp-quota-test-'))
    try {
      const safeEnv = buildSafeEnv('/tmp/os-home', ['/usr/bin'])
      assert.equal(safeEnv.HOME, '/tmp/os-home')
      assert.equal(safeEnv.XDG_CONFIG_HOME, undefined)
      assert.equal(safeEnv.TMPDIR, undefined)
      assert.equal(safeEnv.SSL_CERT_FILE, undefined)
      assert.equal(safeEnv.NODE_EXTRA_CA_CERTS, undefined)
      assert.throws(() => buildSafeEnv('/tmp/os-home', []), { code: 'missing_binary' })
      assert.throws(
        () => buildSafeEnv('/tmp/os-home', [`/tmp/unsafe${path.delimiter}entry`]),
        { code: 'missing_binary' }
      )

      assert.throws(() => assertSupportedHostPlatform('win32'), { code: 'nonzero_exit' })
      await assert.rejects(
        () => resolveOmpExecutable('relative/omp', { homeDir: tmpDir, trustedCandidates: [] }),
        (err: unknown) => err instanceof OmpCliError && err.code === 'missing_binary'
      )
      const explicitWithoutSafePath = await writeExecutable(tmpDir, 'omp-explicit')
      await assert.rejects(
        () =>
          resolveOmpExecutable(explicitWithoutSafePath, {
            homeDir: tmpDir,
            trustedCandidates: [],
            systemAnchors: []
          }),
        (err: unknown) =>
          err instanceof OmpCliError &&
          err.code === 'missing_binary' &&
          err.message.includes('No safe directories')
      )

      // 1. Valid fake executable verifying argv, env, private cwd, and sharing in-flight call
      const validBin = await createFakeOmpScript(
        tmpDir,
        'omp-valid',
        `#!${process.execPath}
const args = process.argv.slice(2);
if (args.join(' ') !== 'usage --json --no-extensions') {
  process.stderr.write('bad-args:' + args.join(' '));
  process.exit(2);
}
setTimeout(() => {
  process.stdout.write(JSON.stringify({ ok: true, cwd: process.cwd(), home: process.env.HOME }));
}, 60);
`
      )
      const runner = createOmpRunner({ timeoutMs: 2000, maxOutputBytes: 4096 })
      const [outA, outB] = await Promise.all([
        runner.fetchUsage(validBin),
        runner.fetchUsage(validBin)
      ])
      assert.equal(outA, outB)
      const parsedOut = JSON.parse(outA)
      assert.equal(parsedOut.ok, true)
      assert.notEqual(parsedOut.cwd, process.cwd())

      // 2. Missing binary
      await assert.rejects(
        () => runner.fetchUsage(path.join(tmpDir, 'does-not-exist')),
        (err: unknown) => err instanceof OmpCliError && err.code === 'missing_binary'
      )

      // 3. Non-zero exit does not leak stderr
      const failBin = await createFakeOmpScript(
        tmpDir,
        'omp-fail',
        `#!${process.execPath}
process.stderr.write('PRIVATE_STDERR_TOKEN_XYZ');
process.exit(1);
`
      )
      await assert.rejects(
        () => runner.fetchUsage(failBin),
        (err: unknown) =>
          err instanceof OmpCliError &&
          err.code === 'nonzero_exit' &&
          !err.message.includes('PRIVATE_STDERR_TOKEN_XYZ')
      )

      // 4. Timeout terminates child cleanly
      const slowBin = await createFakeOmpScript(
        tmpDir,
        'omp-slow',
        `#!${process.execPath}
setTimeout(() => {}, 10000);
`
      )
      const fastTimeoutRunner = createOmpRunner({ timeoutMs: 80, killGraceMs: 50 })
      await assert.rejects(
        () => fastTimeoutRunner.fetchUsage(slowBin),
        (err: unknown) => err instanceof OmpCliError && err.code === 'timeout'
      )

      // 5. Output limit terminates child cleanly
      const spamBin = await createFakeOmpScript(
        tmpDir,
        'omp-spam',
        `#!${process.execPath}
process.stdout.write('x'.repeat(2048));
`
      )
      const smallLimitRunner = createOmpRunner({ maxOutputBytes: 512, killGraceMs: 50 })
      await assert.rejects(
        () => smallLimitRunner.fetchUsage(spamBin),
        (err: unknown) => err instanceof OmpCliError && err.code === 'output_limit'
      )

      // 6. Dispose aborts active child and awaits closure
      const disposeRunner = createOmpRunner({ timeoutMs: 5000, killGraceMs: 50 })
      const pending = disposeRunner.fetchUsage(slowBin)
      await new Promise((r) => setTimeout(r, 40))
      await disposeRunner.dispose()
      await assert.rejects(() => pending, (err: unknown) => err instanceof OmpCliError)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('OMP executable trust resolution', () => {
  test('omits delimiter-bearing canonical home PATH entries from the serialized child PATH', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'omp-quota-delimiter-home-'))
    const homeDir = path.join(rootDir, 'home')
    try {
      await mkdir(homeDir)
      await chmod(homeDir, 0o755)
      const unsafeTarget = path.join(homeDir, 'unsafe:bin')
      await mkdir(unsafeTarget)
      await chmod(unsafeTarget, 0o755)
      const localDir = path.join(homeDir, '.local')
      await mkdir(localDir)
      await chmod(localDir, 0o755)
      await symlink(unsafeTarget, path.join(localDir, 'bin'))
      const safeHomeBin = await createSafePathEntry(homeDir, '.bun')
      const safeExecutable = await writeExecutable(safeHomeBin, 'omp')

      const resolved = await resolveOmpExecutable(undefined, {
        homeDir,
        uid: process.getuid?.() ?? -1,
        trustedCandidates: [safeExecutable],
        systemAnchors: []
      })
      assert.deepEqual(resolved.pathEntries, [await realpath(safeHomeBin)])
      assert.equal(buildSafeEnv(homeDir, resolved.pathEntries).PATH, await realpath(safeHomeBin))
    } finally {
      await rm(rootDir, { recursive: true, force: true })
    }
  })
  test('accepts an in-root home symlink layout under a canonicalized account home', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'omp-quota-home-layout-'))
    try {
      const canonicalHome = path.join(tmpDir, 'home-real')
      await mkdir(canonicalHome)
      await chmod(canonicalHome, 0o755)
      const rawHome = path.join(tmpDir, 'home-link')
      await symlink(canonicalHome, rawHome)

      const binDir = path.join(rawHome, '.local', 'bin')
      const libexecDir = path.join(rawHome, '.local', 'libexec')
      await mkdir(binDir, { recursive: true })
      await mkdir(libexecDir, { recursive: true })
      await chmod(path.join(rawHome, '.local'), 0o755)
      await chmod(binDir, 0o755)
      await chmod(libexecDir, 0o755)
      const target = await writeExecutable(libexecDir, 'omp')
      const link = path.join(binDir, 'omp')
      await symlink(path.join('..', 'libexec', 'omp'), link)

      const resolved = await resolveOmpExecutable('', {
        homeDir: rawHome,
        uid: process.getuid?.() ?? -1,
        trustedCandidates: [link]
      })
      assert.equal(resolved.executable, await realpath(target))
      assert.equal(resolved.homeDir, await realpath(rawHome))
      assert.equal(resolved.pathEntries.includes(await realpath(binDir)), true)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  test('rejects a group-writable system bin and keeps only a safe interpreter-search fallback', async () => {
    const prefixDir = await mkdtemp(path.join(os.tmpdir(), 'omp-quota-homebrew-'))
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'omp-quota-homebrew-home-'))
    try {
      const prefix = await realpath(prefixDir)
      const home = await realpath(homeDir)
      const binDir = path.join(prefix, 'bin')
      const cellarBin = path.join(prefix, 'Cellar', 'omp', '1.0', 'bin')
      const safeHomeBin = await createSafePathEntry(home, '.bun')
      const safeTarget = await writeExecutable(safeHomeBin, 'omp')
      await mkdir(binDir)
      await mkdir(cellarBin, { recursive: true })
      await chmod(path.join(prefix, 'Cellar'), 0o755)
      await chmod(path.join(prefix, 'Cellar', 'omp'), 0o755)
      await chmod(path.join(prefix, 'Cellar', 'omp', '1.0'), 0o755)
      await chmod(cellarBin, 0o755)
      const target = await writeExecutable(cellarBin, 'omp')
      const link = path.join(binDir, 'omp')
      await symlink(path.relative(binDir, target), link)
      await chmod(binDir, 0o755)

      const homebrewResolved = await resolveOmpExecutable(undefined, {
        homeDir: home,
        uid: process.getuid?.() ?? -1,
        trustedCandidates: [link],
        systemAnchors: [prefix]
      })
      assert.equal(homebrewResolved.executable, await realpath(target))

      await chmod(binDir, 0o775)
      const resolved = await resolveOmpExecutable(undefined, {
        homeDir: home,
        uid: process.getuid?.() ?? -1,
        trustedCandidates: [safeTarget],
        systemAnchors: [prefix]
      })
      assert.equal(resolved.executable, await realpath(safeTarget))
      assert.deepEqual(resolved.pathEntries, [await realpath(safeHomeBin)])
      assert.equal(buildSafeEnv(home, resolved.pathEntries).PATH, await realpath(safeHomeBin))
      assert.equal(resolved.pathEntries.includes(await realpath(binDir)), false)
      assert.equal(resolved.pathEntries.includes(await realpath(cellarBin)), false)

      // The group-writable system bin itself is rejected for executable discovery.
      await assert.rejects(
        () =>
          resolveOmpExecutable(undefined, {
            homeDir: home,
            uid: process.getuid?.() ?? -1,
            trustedCandidates: [link],
            systemAnchors: [prefix]
          }),
        (err: unknown) => err instanceof OmpCliError && err.code === 'missing_binary'
      )
    } finally {
      await rm(prefixDir, { recursive: true, force: true })
      await rm(homeDir, { recursive: true, force: true })
    }
  })

  test('rejects a redirected system anchor instead of trusting its realpath', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'omp-quota-sysalias-'))
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'omp-quota-sysalias-home-'))
    try {
      const realPrefix = path.join(rootDir, 'real-prefix')
      const binDir = path.join(realPrefix, 'bin')
      await mkdir(binDir, { recursive: true })
      await chmod(realPrefix, 0o755)
      await chmod(binDir, 0o755)
      await writeExecutable(binDir, 'omp')
      const aliasPrefix = path.join(rootDir, 'alias-prefix')
      await symlink(realPrefix, aliasPrefix)
      const canonicalHome = await realpath(homeDir)
      await createSafePathEntry(canonicalHome)

      await assert.rejects(
        () =>
          resolveOmpExecutable(undefined, {
            homeDir: canonicalHome,
            uid: process.getuid?.() ?? -1,
            trustedCandidates: [path.join(aliasPrefix, 'bin', 'omp')],
            systemAnchors: [aliasPrefix]
          }),
        (err: unknown) => err instanceof OmpCliError && err.code === 'missing_binary'
      )
    } finally {
      await rm(rootDir, { recursive: true, force: true })
      await rm(homeDir, { recursive: true, force: true })
    }
  })

  test('rejects symlink escapes even when the symlink parent is inside the home anchor', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'omp-quota-trust-root-'))
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'omp-quota-trust-outside-'))
    try {
      const root = await realpath(rootDir)
      const outside = await realpath(outsideDir)
      const binDir = path.join(root, 'bin')
      await mkdir(binDir)
      await createSafePathEntry(root)
      const escapedTarget = await writeExecutable(outside, 'omp')
      const link = path.join(binDir, 'omp')
      await symlink(escapedTarget, link)

      await assert.rejects(
        () =>
          resolveOmpExecutable(undefined, {
            homeDir: root,
            uid: process.getuid?.() ?? -1,
            trustedCandidates: [link]
          }),
        (err: unknown) =>
          err instanceof OmpCliError && err.code === 'missing_binary'
      )
    } finally {
      await rm(rootDir, { recursive: true, force: true })
      await rm(outsideDir, { recursive: true, force: true })
    }
  })

  test('rejects every redirected default root and omits it from the child PATH', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'omp-quota-redirect-home-'))
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'omp-quota-redirect-outside-'))
    const prefixDir = await mkdtemp(path.join(os.tmpdir(), 'omp-quota-redirect-prefix-'))
    try {
      const home = await realpath(homeDir)
      const outside = await realpath(outsideDir)
      const prefix = await realpath(prefixDir)

      const outsideBin = path.join(outside, 'bin')
      await mkdir(outsideBin)
      await chmod(outsideBin, 0o755)
      await writeExecutable(outsideBin, 'omp')
      await mkdir(path.join(home, '.local'))
      await chmod(path.join(home, '.local'), 0o755)
      await symlink(outsideBin, path.join(home, '.local', 'bin'))
      await createSafePathEntry(home)

      // The nominal ~/.local/bin/omp default resolves outside the canonical home.
      await assert.rejects(
        () =>
          resolveOmpExecutable(undefined, {
            homeDir: home,
            uid: process.getuid?.() ?? -1,
            trustedCandidates: [path.join(home, '.local', 'bin', 'omp')]
          }),
        (err: unknown) => err instanceof OmpCliError && err.code === 'missing_binary'
      )

      // A separate valid system executable resolves, but the redirected home
      // PATH entry must not be handed to the child.
      const prefixBin = path.join(prefix, 'bin')
      await mkdir(prefixBin)
      await chmod(prefixBin, 0o755)
      const systemTarget = await writeExecutable(prefixBin, 'omp')
      const resolved = await resolveOmpExecutable(undefined, {
        homeDir: home,
        uid: process.getuid?.() ?? -1,
        trustedCandidates: [systemTarget],
        systemAnchors: [prefix]
      })
      assert.equal(resolved.executable, await realpath(systemTarget))
      assert.equal(resolved.pathEntries.includes(await realpath(outsideBin)), false)
    } finally {
      await rm(homeDir, { recursive: true, force: true })
      await rm(outsideDir, { recursive: true, force: true })
      await rm(prefixDir, { recursive: true, force: true })
    }
  })

  test('rejects world-writable and group-writable home components, including the file', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'omp-quota-trust-mode-'))
    try {
      const root = await realpath(tmpDir)
      const binDir = path.join(root, 'bin')
      await mkdir(binDir)
      await createSafePathEntry(root)
      const target = await writeExecutable(binDir, 'omp')
      const resolve = () =>
        resolveOmpExecutable(undefined, {
          homeDir: root,
          uid: process.getuid?.() ?? -1,
          trustedCandidates: [target]
        })

      await chmod(target, 0o777)
      await assert.rejects(resolve, (err: unknown) => err instanceof OmpCliError)
      await chmod(target, 0o775)
      await assert.rejects(resolve, (err: unknown) => err instanceof OmpCliError)

      await chmod(target, 0o755)
      await chmod(binDir, 0o777)
      await assert.rejects(resolve, (err: unknown) => err instanceof OmpCliError)
      await chmod(binDir, 0o775)
      await assert.rejects(resolve, (err: unknown) => err instanceof OmpCliError)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  test('keeps an explicit override canonical but never falls back to discovery on malformed input', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'omp-quota-explicit-root-'))
    const overrideDir = await mkdtemp(path.join(os.tmpdir(), 'omp-quota-explicit-'))
    try {
      const root = await realpath(rootDir)
      await createSafePathEntry(root)
      const canonicalOverrideDir = await realpath(overrideDir)
      const overrideTarget = await writeExecutable(canonicalOverrideDir, 'omp-override')
      const overrideAlias = path.join(canonicalOverrideDir, 'omp-link')
      await symlink(overrideTarget, overrideAlias)

      const explicit = await resolveOmpExecutable(overrideAlias, {
        homeDir: root,
        uid: process.getuid?.() ?? -1,
        trustedCandidates: []
      })
      assert.equal(explicit.executable, overrideTarget)

      const trustedTarget = await writeExecutable(root, 'omp-default')
      await assert.rejects(
        () =>
          resolveOmpExecutable(42 as unknown as string, {
            homeDir: root,
            uid: process.getuid?.() ?? -1,
            trustedCandidates: [trustedTarget]
          }),
        (err: unknown) =>
          err instanceof OmpCliError &&
          err.code === 'missing_binary' &&
          err.message.includes('absolute string path')
      )
    } finally {
      await rm(rootDir, { recursive: true, force: true })
      await rm(overrideDir, { recursive: true, force: true })
    }
  })
})

describe('OMP runner lifecycle', () => {
  test('disposal during asynchronous preparation suppresses spawn and releases the private cwd', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'omp-quota-dispose-gate-'))
    try {
      const markerFile = path.join(tmpDir, 'spawned.marker')
      const fakeOmp = await createFakeOmpScript(
        tmpDir,
        'omp-gated',
        `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(markerFile)}, 'spawned');
process.stdout.write('{}');
`
      )
      const gate = Promise.withResolvers<void>()
      const entered = Promise.withResolvers<{ privateCwd: string }>()

      const runner = createOmpRunner({
        homeDir: tmpDir,
        trustedCandidates: [fakeOmp],
        beforeSpawn: async (prepared) => {
          entered.resolve(prepared)
          await gate.promise
        }
      })

      const pending = runner.fetchUsage('').catch((err: unknown) => err)
      const prepared = await entered.promise
      assert.equal(await pathExists(prepared.privateCwd), true)

      const disposing = runner.dispose()
      gate.resolve()

      const err = await pending
      assert.ok(err instanceof OmpCliError && err.cancelled)
      await disposing

      assert.equal(await pathExists(markerFile), false)
      await assert.rejects(() => access(prepared.privateCwd))
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  test('keeps process-group SIGKILL escalation after the direct child exits and stops the owned descendant', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'omp-quota-group-'))
    let grandchildPid = 0
    try {
      const pidFile = path.join(tmpDir, 'grandchild.pid')
      const descendantCode = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`
      const fakeOmp = await createFakeOmpScript(
        tmpDir,
        'omp-group',
        `#!${process.execPath}
const { spawn } = require('node:child_process');
spawn(process.execPath, ['-e', ${JSON.stringify(descendantCode)}], { stdio: 'ignore' });
setInterval(() => {}, 1000);
`
      )

      const runner = createOmpRunner({
        timeoutMs: 10_000,
        killGraceMs: 100,
        postKillSettleMs: 100
      })
      const pending = runner.fetchUsage(fakeOmp).catch((err: unknown) => err)
      grandchildPid = await waitForPidFile(pidFile)
      assert.doesNotThrow(() => process.kill(grandchildPid, 0))

      await runner.dispose()
      const err = await pending
      assert.ok(err instanceof OmpCliError && err.cancelled)
      assert.equal(
        await waitForProcessGone(grandchildPid),
        true,
        'descendant in the owned process group must be stopped'
      )
    } finally {
      if (grandchildPid > 0) {
        try {
          process.kill(grandchildPid, 'SIGKILL')
        } catch {
          // Already gone
        }
      }
      await rm(tmpDir, { recursive: true, force: true })
    }
  })
})
