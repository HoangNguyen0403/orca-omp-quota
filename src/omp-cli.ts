import { spawn, type ChildProcess } from 'node:child_process'
import { constants as fsConstants, type Stats } from 'node:fs'
import { access, lstat, mkdtemp, realpath, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { OmpFetchErrorCode, QuotaErrorInfo } from './types.ts'

export const OMP_FIXED_ARGV = ['usage', '--json', '--no-extensions'] as const
export const DEFAULT_TIMEOUT_MS = 15_000
export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024
const KILL_GRACE_MS = 300
const POST_KILL_SETTLE_MS = 200
const STDERR_DRAIN_CAP_BYTES = 64 * 1024

export class OmpCliError extends Error {
  readonly code: OmpFetchErrorCode
  readonly cancelled: boolean

  constructor(code: OmpFetchErrorCode, message: string, cancelled = false) {
    super(message)
    this.name = 'OmpCliError'
    this.code = code
    this.cancelled = cancelled
  }

  toInfo(): QuotaErrorInfo {
    return {
      code: this.code,
      message: this.message
    }
  }
}

export function isCancelledError(err: unknown): boolean {
  return err instanceof OmpCliError && err.cancelled
}

export function classifyError(err: unknown): QuotaErrorInfo {
  if (err instanceof OmpCliError) {
    return err.toInfo()
  }
  return {
    code: 'nonzero_exit',
    message: 'OMP usage command failed.'
  }
}

export function assertSupportedHostPlatform(platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'darwin' && platform !== 'linux') {
    throw new OmpCliError(
      'nonzero_exit',
      'OMP usage runner is only supported on verified POSIX hosts.'
    )
  }
}

export function getOsAccountHome(): { homedir: string; uid: number } {
  try {
    const info = os.userInfo()
    if (
      typeof info.homedir !== 'string' ||
      info.homedir.length === 0 ||
      info.homedir.includes('\0') ||
      !path.isAbsolute(info.homedir)
    ) {
      throw new Error('invalid homedir')
    }
    return { homedir: info.homedir, uid: info.uid }
  } catch {
    throw new OmpCliError(
      'missing_binary',
      'Unable to resolve OS account home directory from system user info.'
    )
  }
}

export const FIXED_SYSTEM_ANCHORS = [
  '/opt/homebrew',
  '/usr/local',
  '/usr/bin',
  '/bin'
] as const

export function getTrustedExecutableCandidates(homeDir: string): string[] {
  return [
    path.join(homeDir, '.local', 'bin', 'omp'),
    path.join(homeDir, '.omp', 'bin', 'omp'),
    path.join(homeDir, '.bun', 'bin', 'omp'),
    '/opt/homebrew/bin/omp',
    '/usr/local/bin/omp',
    '/usr/bin/omp'
  ]
}

function getNominalPathEntries(homeDir: string): string[] {
  return [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    path.join(homeDir, '.local', 'bin'),
    path.join(homeDir, '.bun', 'bin')
  ]
}

export function buildSafeEnv(
  homeDir: string,
  pathEntries: readonly string[]
): NodeJS.ProcessEnv {
  if (
    pathEntries.length === 0 ||
    pathEntries.some(
      (entry) =>
        !entry ||
        !path.isAbsolute(entry) ||
        entry.includes(path.delimiter) ||
        entry.includes('\\0')
    )
  ) {
    throw new OmpCliError('missing_binary', 'Unable to construct a safe child PATH.')
  }
  return {
    HOME: homeDir,
    LANG: 'C.UTF-8',
    NO_COLOR: '1',
    PATH: pathEntries.join(path.delimiter)
  }
}

async function resolveTrustedTempBase(): Promise<string> {
  const candidates = process.platform === 'darwin' ? ['/private/tmp', '/tmp'] : ['/tmp']
  for (const candidate of candidates) {
    try {
      const resolved = await realpath(candidate)
      const info = await stat(resolved)
      if (info.isDirectory()) {
        return resolved
      }
    } catch {
      // Try next fixed OS temp base
    }
  }
  throw new OmpCliError('nonzero_exit', 'Unable to resolve trusted OS temporary directory.')
}

interface TrustAnchor {
  nominal: string
  canonical: string
  kind: 'home' | 'system'
}

type AnchoredExpectation = 'file' | 'directory'

function isWithinAnchor(targetPath: string, anchorPath: string): boolean {
  const relative = path.relative(anchorPath, targetPath)
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`)) {
    return false
  }
  return !path.isAbsolute(relative)
}

/**
 * World-writable and group-writable components are never trusted. This applies
 * to executable and interpreter-search paths alike; operators who need a
 * group-writable install can explicitly configure its executable path.
 */
function isSafeOwnedComponent(
  info: { uid: number; mode: number },
  currentUid: number
): boolean {
  const worldWritable = (info.mode & 0o002) !== 0
  const groupWritable = (info.mode & 0o020) !== 0
  const trustedOwner = info.uid === currentUid || info.uid === 0 || currentUid < 0
  return trustedOwner && !worldWritable && !groupWritable
}

async function buildTrustAnchors(
  homeDir: string,
  systemAnchors: readonly string[]
): Promise<{ home: TrustAnchor; all: TrustAnchor[] }> {
  if (!homeDir || homeDir.includes('\0') || !path.isAbsolute(homeDir)) {
    throw new OmpCliError('missing_binary', 'Unable to resolve a canonical OS account home.')
  }

  const homeNominal = path.resolve(homeDir)
  let homeCanonical: string
  try {
    homeCanonical = await realpath(homeNominal)
    const info = await stat(homeCanonical)
    if (!info.isDirectory()) {
      throw new Error('home is not a directory')
    }
  } catch {
    throw new OmpCliError('missing_binary', 'Unable to resolve a canonical OS account home.')
  }

  const home: TrustAnchor = {
    nominal: homeNominal,
    canonical: homeCanonical,
    kind: 'home'
  }
  const all: TrustAnchor[] = [home]

  for (const rawAnchor of systemAnchors) {
    if (!rawAnchor || rawAnchor.includes('\0') || !path.isAbsolute(rawAnchor)) {
      continue
    }
    const nominal = path.resolve(rawAnchor)
    try {
      const info = await lstat(nominal)
      if (info.isSymbolicLink() || !info.isDirectory()) {
        // A redirected nominal system prefix must not become a new trust root.
        continue
      }
      const canonical = await realpath(nominal)
      if (canonical !== nominal) {
        // A symlinked ancestor would silently relocate the fixed prefix.
        continue
      }
      all.push({ nominal, canonical, kind: 'system' })
    } catch {
      // Fixed anchor does not exist on this host
    }
  }

  return { home, all }
}

function findContainingAnchor(
  candidate: string,
  anchors: readonly TrustAnchor[]
): TrustAnchor | null {
  let match: TrustAnchor | null = null
  for (const anchor of anchors) {
    if (candidate !== anchor.nominal && !isWithinAnchor(candidate, anchor.nominal)) {
      continue
    }
    if (match === null || anchor.nominal.length > match.nominal.length) {
      match = anchor
    }
  }
  return match
}

async function resolveExplicitExecutable(candidate: string): Promise<string | null> {
  if (!candidate || candidate.includes('\0') || !path.isAbsolute(candidate)) {
    return null
  }
  try {
    const resolved = await realpath(candidate)
    if (!path.isAbsolute(resolved)) {
      return null
    }
    const info = await stat(resolved)
    if (!info.isFile()) {
      return null
    }
    await access(resolved, fsConstants.X_OK)
    return resolved
  } catch {
    return null
  }
}

async function validateCanonicalChain(
  anchor: TrustAnchor,
  resolvedTarget: string,
  currentUid: number,
  expectation: AnchoredExpectation
): Promise<boolean> {
  let anchorInfo: Stats
  try {
    anchorInfo = await lstat(anchor.canonical)
  } catch {
    return false
  }
  if (anchorInfo.isSymbolicLink() || !anchorInfo.isDirectory()) {
    return false
  }
  if (!isSafeOwnedComponent(anchorInfo, currentUid)) {
    return false
  }

  if (resolvedTarget === anchor.canonical) {
    return expectation === 'directory'
  }
  if (!isWithinAnchor(resolvedTarget, anchor.canonical)) {
    return false
  }
  const relative = path.relative(anchor.canonical, resolvedTarget)
  const parts = relative.split(path.sep)
  let current = anchor.canonical
  for (let i = 0; i < parts.length; i += 1) {
    current = path.join(current, parts[i])
    let info: Stats
    try {
      info = await lstat(current)
    } catch {
      return false
    }
    if (info.isSymbolicLink()) {
      return false
    }
    const isLeaf = i === parts.length - 1
    const typeMatches =
      expectation === 'file'
        ? isLeaf
          ? info.isFile()
          : info.isDirectory()
        : info.isDirectory()
    if (!typeMatches) {
      return false
    }
    if (!isSafeOwnedComponent(info, currentUid)) {
      return false
    }
  }
  return true
}

async function validateAnchoredPath(
  anchor: TrustAnchor,
  candidate: string,
  currentUid: number,
  expectation: AnchoredExpectation
): Promise<string | null> {
  if (!candidate || candidate.includes('\0') || !path.isAbsolute(candidate)) {
    return null
  }
  const relative = path.relative(anchor.nominal, candidate)
  if (relative === '') {
    if (expectation !== 'directory') {
      return null
    }
  } else if (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return null
  }

  const parts = relative === '' ? [] : relative.split(path.sep)
  let current = anchor.nominal
  for (let i = 0; i < parts.length; i += 1) {
    current = path.join(current, parts[i])
    let info: Stats
    try {
      info = await lstat(current)
    } catch {
      return null
    }
    const isLeaf = i === parts.length - 1

    if (info.isSymbolicLink()) {
      // In-root symlinks are supported (home shims, Homebrew Cellar links).
      // Resolve each one and require it to stay inside the canonical anchor;
      // redirected nominal roots must not widen the trust boundary.
      let resolved: string
      let targetInfo: Stats
      try {
        resolved = await realpath(current)
        targetInfo = await stat(resolved)
      } catch {
        return null
      }
      if (resolved !== anchor.canonical && !isWithinAnchor(resolved, anchor.canonical)) {
        return null
      }
      const typeMatches =
        expectation === 'file'
          ? isLeaf
            ? targetInfo.isFile()
            : targetInfo.isDirectory()
          : targetInfo.isDirectory()
      if (!typeMatches) {
        return null
      }
      continue
    }

    const typeMatches =
      expectation === 'file'
        ? isLeaf
          ? info.isFile()
          : info.isDirectory()
        : info.isDirectory()
    if (!typeMatches) {
      return null
    }
    if (!isSafeOwnedComponent(info, currentUid)) {
      return null
    }
  }

  let resolvedTarget: string
  try {
    resolvedTarget = await realpath(candidate)
  } catch {
    return null
  }
  if (resolvedTarget !== anchor.canonical && !isWithinAnchor(resolvedTarget, anchor.canonical)) {
    return null
  }
  if (!(await validateCanonicalChain(anchor, resolvedTarget, currentUid, expectation))) {
    return null
  }
  try {
    await access(resolvedTarget, fsConstants.X_OK)
  } catch {
    return null
  }
  return resolvedTarget
}

async function resolveChildPath(
  homeDir: string,
  anchors: readonly TrustAnchor[],
  currentUid: number
): Promise<string[]> {
  const entries: string[] = []
  for (const nominalEntry of getNominalPathEntries(homeDir)) {
    const anchor = findContainingAnchor(nominalEntry, anchors)
    if (anchor === null) {
      continue
    }
    const validated = await validateAnchoredPath(
      anchor,
      nominalEntry,
      currentUid,
      'directory'
    )
    if (
      validated !== null &&
      !validated.includes(path.delimiter) &&
      path.isAbsolute(validated) &&
      !entries.includes(validated)
    ) {
      entries.push(validated)
    }
  }
  return entries
}

export interface ResolvedOmpExecutable {
  executable: string
  homeDir: string
  pathEntries: readonly string[]
}

export async function resolveOmpExecutable(
  configuredPath: unknown,
  options: {
    homeDir?: string
    uid?: number
    trustedCandidates?: readonly string[]
    systemAnchors?: readonly string[]
  } = {}
): Promise<ResolvedOmpExecutable> {
  const account =
    options.homeDir !== undefined
      ? { homedir: options.homeDir, uid: options.uid ?? -1 }
      : getOsAccountHome()

  const anchors = await buildTrustAnchors(
    account.homedir,
    options.systemAnchors ?? FIXED_SYSTEM_ANCHORS
  )
  const pathEntries = await resolveChildPath(account.homedir, anchors.all, account.uid)
  if (pathEntries.length === 0) {
    throw new OmpCliError('missing_binary', 'No safe directories remain for the child PATH.')
  }

  if (configuredPath !== undefined && configuredPath !== null) {
    if (typeof configuredPath !== 'string') {
      throw new OmpCliError(
        'missing_binary',
        'Configured OMP executable path must be an absolute string path.'
      )
    }
    const trimmed = configuredPath.trim()
    if (trimmed.length > 0) {
      const explicit = await resolveExplicitExecutable(trimmed)
      if (explicit !== null) {
        return {
          executable: explicit,
          homeDir: anchors.home.canonical,
          pathEntries
        }
      }
      throw new OmpCliError(
        'missing_binary',
        'Configured OMP executable path is invalid, missing, or not executable.'
      )
    }
  }

  const candidates = options.trustedCandidates ?? getTrustedExecutableCandidates(account.homedir)

  for (const candidate of candidates) {
    if (!candidate || candidate.includes('\0') || !path.isAbsolute(candidate)) {
      continue
    }
    const anchor = findContainingAnchor(candidate, anchors.all)
    if (anchor === null) {
      continue
    }
    const executable = await validateAnchoredPath(
      anchor,
      candidate,
      account.uid,
      'file'
    )
    if (executable !== null) {
      return { executable, homeDir: anchors.home.canonical, pathEntries }
    }
  }

  throw new OmpCliError(
    'missing_binary',
    'OMP executable not found in trusted locations. Set an absolute path in plugin settings.'
  )
}

export interface OmpRunnerOptions {
  timeoutMs?: number
  maxOutputBytes?: number
  homeDir?: string
  trustedCandidates?: readonly string[]
  systemAnchors?: readonly string[]
  killGraceMs?: number
  postKillSettleMs?: number
  /**
   * Deterministic lifecycle hook invoked after executable resolution and private
   * cwd preparation, immediately before the pre-spawn disposal check.
   */
  beforeSpawn?: (prepared: {
    executable: string
    homeDir: string
    privateCwd: string
  }) => Promise<void> | void
}

export interface OmpRunner {
  fetchUsage(configuredPath: unknown): Promise<string>
  dispose(): Promise<void>
}

function signalProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (typeof pid !== 'number' || pid <= 0) return
  try {
    // Only the owned process group may be signalled. A positive-PID fallback
    // could reach an unrelated process if the direct child has already exited.
    process.kill(-pid, signal)
  } catch {
    // Process group may have already exited
  }
}

export function createOmpRunner(options: OmpRunnerOptions = {}): OmpRunner {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS
  const postKillSettleMs = options.postKillSettleMs ?? POST_KILL_SETTLE_MS

  let inFlight: Promise<string> | null = null
  let activeAbort: ((reason: OmpCliError) => void) | null = null
  let disposed = false

  const executeOnce = async (configuredPath: unknown): Promise<string> => {
    assertSupportedHostPlatform()
    if (disposed) {
      throw new OmpCliError('nonzero_exit', 'OMP usage runner is unloaded.', true)
    }

    const { executable, homeDir, pathEntries } = await resolveOmpExecutable(configuredPath, {
      homeDir: options.homeDir,
      trustedCandidates: options.trustedCandidates,
      systemAnchors: options.systemAnchors
    })
    if (disposed) {
      throw new OmpCliError('nonzero_exit', 'OMP usage runner is unloaded.', true)
    }

    const trustedTempBase = await resolveTrustedTempBase()
    const privateCwd = await mkdtemp(path.join(trustedTempBase, 'orca-omp-quota-'))

    try {
      if (options.beforeSpawn) {
        await options.beforeSpawn({ executable, homeDir, privateCwd })
      }
      // This check must stay directly before spawn: disposal can occur while any
      // of the asynchronous preparation above is pending.
      if (disposed) {
        throw new OmpCliError('nonzero_exit', 'OMP usage runner is unloaded.', true)
      }

      return await new Promise<string>((resolve, reject) => {
        let child: ChildProcess
        try {
          child = spawn(executable, [...OMP_FIXED_ARGV], {
            cwd: privateCwd,
            env: buildSafeEnv(homeDir, pathEntries),
            shell: false,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe']
          })
        } catch {
          reject(new OmpCliError('missing_binary', 'Failed to start OMP executable.'))
          return
        }

        const stdoutChunks: Buffer[] = []
        let stdoutBytes = 0
        let stderrBytes = 0
        let settled = false
        let terminationError: OmpCliError | null = null
        let terminating = false
        let timeoutTimer: ReturnType<typeof setTimeout> | null = null
        let killTimer: ReturnType<typeof setTimeout> | null = null
        let settleTimer: ReturnType<typeof setTimeout> | null = null

        const clearTimers = () => {
          if (timeoutTimer !== null) {
            clearTimeout(timeoutTimer)
            timeoutTimer = null
          }
          if (killTimer !== null) {
            clearTimeout(killTimer)
            killTimer = null
          }
          if (settleTimer !== null) {
            clearTimeout(settleTimer)
            settleTimer = null
          }
        }

        const finish = (code: number | null, signal: NodeJS.Signals | null) => {
          if (settled) return
          settled = true
          clearTimers()
          if (activeAbort === terminateChild) {
            activeAbort = null
          }

          if (terminationError !== null) {
            reject(terminationError)
            return
          }
          if (code !== 0 || signal !== null) {
            reject(
              new OmpCliError('nonzero_exit', 'OMP usage command exited with a non-zero status.')
            )
            return
          }
          resolve(Buffer.concat(stdoutChunks).toString('utf8'))
        }

        const finishTermination = () => {
          if (settled) return
          settled = true
          clearTimers()
          if (activeAbort === terminateChild) {
            activeAbort = null
          }
          reject(
            terminationError ??
              new OmpCliError('nonzero_exit', 'OMP usage process failed to terminate.')
          )
        }

        const destroyPipes = () => {
          try {
            child.stdout?.destroy()
          } catch {
            // Ignore
          }
          try {
            child.stderr?.destroy()
          } catch {
            // Ignore
          }
        }

        const terminateChild = (err: OmpCliError) => {
          if (terminationError === null) {
            terminationError = err
          }
          if (terminating || settled) {
            return
          }
          terminating = true
          destroyPipes()
          signalProcessGroup(child.pid, 'SIGTERM')

          // Keep the escalation alive even if the direct child exits or closes;
          // descendants may still be running in the owned process group. These
          // timers are intentionally not unref'd so a pending unload cannot let
          // the worker process exit before SIGKILL reaches the group.
          killTimer = setTimeout(() => {
            killTimer = null
            signalProcessGroup(child.pid, 'SIGKILL')
            settleTimer = setTimeout(() => {
              settleTimer = null
              finishTermination()
            }, postKillSettleMs)
          }, killGraceMs)
        }

        activeAbort = terminateChild

        timeoutTimer = setTimeout(() => {
          terminateChild(new OmpCliError('timeout', 'OMP usage command timed out.'))
        }, timeoutMs)

        child.stdout?.on('data', (chunk: Buffer | string) => {
          if (terminating || settled) return
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          stdoutBytes += buf.length
          if (stdoutBytes > maxOutputBytes) {
            terminateChild(
              new OmpCliError('output_limit', 'OMP usage output exceeded the allowed size limit.')
            )
            return
          }
          stdoutChunks.push(buf)
        })

        child.stderr?.on('data', (chunk: Buffer | string) => {
          // Drain stderr silently without retaining or exposing command output.
          stderrBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk)
          if (stderrBytes > STDERR_DRAIN_CAP_BYTES && !terminating && !settled) {
            // Bounded drain only
          }
        })

        child.on('error', (err: NodeJS.ErrnoException) => {
          if (terminationError === null) {
            const code: OmpFetchErrorCode =
              err.code === 'ENOENT' || err.code === 'EACCES' ? 'missing_binary' : 'nonzero_exit'
            terminationError = new OmpCliError(
              code,
              code === 'missing_binary'
                ? 'OMP executable could not be executed.'
                : 'OMP usage process failed.'
            )
          }
        })

        child.on('exit', () => {
          if (terminating && !settled) {
            // The direct child may have exited on SIGTERM while its descendants
            // remain; settlement waits for the bounded SIGKILL escalation.
            destroyPipes()
          }
        })

        child.on('close', (code, signal) => {
          if (terminating && !settled) {
            destroyPipes()
            return
          }
          finish(code, signal)
        })
      })
    } finally {
      await rm(privateCwd, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  return {
    fetchUsage(configuredPath: unknown): Promise<string> {
      if (inFlight !== null) {
        return inFlight
      }
      const run = executeOnce(configuredPath).finally(() => {
        if (inFlight === run) {
          inFlight = null
        }
      })
      inFlight = run
      return run
    },

    async dispose(): Promise<void> {
      disposed = true
      if (activeAbort) {
        activeAbort(new OmpCliError('nonzero_exit', 'OMP usage command cancelled on plugin unload.', true))
      }
      if (inFlight) {
        try {
          await inFlight
        } catch {
          // Expected when aborted during unload
        }
      }
    }
  }
}
