import type { OrcaWorkerApi } from 'orca/worker'
import { classifyError, createOmpRunner, isCancelledError, type OmpRunner } from './omp-cli.ts'
import type { QuotaStatePayload } from './protocol.ts'
import {
  buildStatusBarSummary,
  canPinReport,
  decodeOmpEnvelope,
  evaluateEnvelope,
  isValidPinKey
} from './quota.ts'
import type { DecodedEnvelopeResult, QuotaErrorInfo } from './types.ts'

const STORAGE_KEY = 'ompQuotaState'
const STATUS_ITEM_ID = 'omp-quota-status'
const SETTING_EXECUTABLE_PATH = 'ompExecutablePath'
export const MAX_IPC_RESPONSE_BYTES = 240 * 1024
const SETTINGS_READ_ERROR: QuotaErrorInfo = {
  code: 'nonzero_exit',
  message: 'OMP plugin settings could not be read; refusing to discover or run OMP.'
}

interface StoredWorkerState {
  refreshCount: number
  pinnedKey: string | null
  sequence: number
}

interface AuthoritativeState {
  initialized: boolean
  refreshCount: number
  pinnedKey: string | null
  sequence: number
  decoded: DecodedEnvelopeResult | null
  stale: boolean
  lastError: QuotaErrorInfo | null
}

const DEFAULT_STORED_STATE: StoredWorkerState = {
  refreshCount: 0,
  pinnedKey: null,
  sequence: 0
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function invalidParams(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'invalid_params' })
}

/**
 * Reads persisted worker state. Only stores pin digest, sequence, and refreshCount;
 * never persists raw snapshots or identities, and ignores legacy synthetic pin keys.
 */
async function readStoredState(orca: OrcaWorkerApi): Promise<StoredWorkerState> {
  const raw = await orca.storage.get(STORAGE_KEY)
  if (!isPlainObject(raw)) {
    return { ...DEFAULT_STORED_STATE }
  }
  return {
    refreshCount:
      typeof raw.refreshCount === 'number' &&
      Number.isFinite(raw.refreshCount) &&
      raw.refreshCount >= 0
        ? Math.floor(raw.refreshCount)
        : 0,
    pinnedKey: isValidPinKey(raw.pinnedKey) ? raw.pinnedKey : null,
    sequence:
      typeof raw.sequence === 'number' && Number.isFinite(raw.sequence) && raw.sequence >= 0
        ? Math.floor(raw.sequence)
        : 0
  }
}

async function writeStoredState(orca: OrcaWorkerApi, state: StoredWorkerState): Promise<void> {
  await orca.storage.set(STORAGE_KEY, state as unknown as Record<string, never>)
}

async function syncStatusBar(orca: OrcaWorkerApi, payload: QuotaStatePayload): Promise<void> {
  const { text, tooltip, tone } = payload.statusBar
  try {
    await orca.host.call('statusBar.update', {
      id: STATUS_ITEM_ID,
      text,
      tooltip,
      tone
    })
  } catch {
    orca.log('statusBar.update failed (isolated)')
  }
}

function boundPayload(payload: QuotaStatePayload, pinnedKey: string | null): QuotaStatePayload {
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') <= MAX_IPC_RESPONSE_BYTES) {
    return payload
  }
  const oversizeError: QuotaErrorInfo = {
    code: 'output_limit',
    message: 'Quota view exceeded the panel response size budget.'
  }
  return {
    sequence: payload.sequence,
    refreshCount: payload.refreshCount,
    hasSnapshot: false,
    stale: false,
    lastError: oversizeError,
    evaluated: null,
    statusBar: buildStatusBarSummary([], pinnedKey, {
      hasSnapshot: false,
      stale: false,
      lastError: oversizeError
    })
  }
}

let activeRunner: OmpRunner | null = null
let activeDeactivateHook: (() => void) | null = null

export async function deactivate(): Promise<void> {
  activeDeactivateHook?.()
  activeDeactivateHook = null
  const runner = activeRunner
  activeRunner = null
  if (runner) {
    await runner.dispose()
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const runner = createOmpRunner()
  activeRunner = runner

  let deactivated = false
  activeDeactivateHook = () => {
    deactivated = true
  }

  let writeQueue: Promise<void> = Promise.resolve()
  let inFlightRefresh: Promise<QuotaStatePayload> | null = null

  let authoritative: AuthoritativeState = {
    initialized: false,
    refreshCount: 0,
    pinnedKey: null,
    sequence: 0,
    decoded: null,
    stale: false,
    lastError: null
  }

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = writeQueue.then(fn, fn)
    writeQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  const ensureInitialized = async (): Promise<AuthoritativeState> => {
    if (!authoritative.initialized) {
      const stored = await readStoredState(orca)
      authoritative = {
        ...authoritative,
        initialized: true,
        refreshCount: stored.refreshCount,
        pinnedKey: stored.pinnedKey,
        sequence: stored.sequence
      }
    }
    return authoritative
  }

  const buildPayload = (state: AuthoritativeState): QuotaStatePayload => {
    if (state.decoded === null) {
      return boundPayload(
        {
          sequence: state.sequence,
          refreshCount: state.refreshCount,
          hasSnapshot: false,
          stale: false,
          lastError: state.lastError,
          evaluated: null,
          statusBar: buildStatusBarSummary([], state.pinnedKey, {
            hasSnapshot: false,
            stale: false,
            lastError: state.lastError
          })
        },
        state.pinnedKey
      )
    }

    const evaluated = evaluateEnvelope(state.decoded, state.pinnedKey, {
      stale: state.stale,
      lastError: state.lastError
    })
    return boundPayload(
      {
        sequence: state.sequence,
        refreshCount: state.refreshCount,
        hasSnapshot: true,
        stale: state.stale,
        lastError: state.lastError,
        evaluated,
        statusBar: evaluated.statusBar
      },
      state.pinnedKey
    )
  }

  const commitAndPublish = async (
    current: AuthoritativeState,
    nextFields: Omit<AuthoritativeState, 'initialized' | 'sequence'>
  ): Promise<QuotaStatePayload> => {
    if (deactivated) {
      return buildPayload(current)
    }

    const nextSequence = current.sequence + 1
    const nextStored: StoredWorkerState = {
      refreshCount: nextFields.refreshCount,
      pinnedKey: nextFields.pinnedKey,
      sequence: nextSequence
    }
    const nextAuthoritative: AuthoritativeState = {
      initialized: true,
      sequence: nextSequence,
      ...nextFields
    }

    // Storage commit must succeed BEFORE in-memory authoritative state is replaced or events emitted.
    await writeStoredState(orca, nextStored)
    authoritative = nextAuthoritative

    const payload = buildPayload(nextAuthoritative)
    if (!deactivated) {
      await syncStatusBar(orca, payload)
      if (!deactivated) {
        orca.panels.post('quota.updated', { sequence: nextAuthoritative.sequence })
      }
    }
    return payload
  }

  const runRefresh = (): Promise<QuotaStatePayload> => {
    if (inFlightRefresh !== null) {
      return inFlightRefresh
    }

    const refreshTask = (async (): Promise<QuotaStatePayload> => {
      let configuredPath: unknown
      let settingsReadFailed = false
      try {
        configuredPath = await orca.settings.get(SETTING_EXECUTABLE_PATH)
      } catch {
        settingsReadFailed = true
      }

      let decoded: DecodedEnvelopeResult | null = null
      let fetchError: QuotaErrorInfo | null = null
      let wasCancelled = false

      if (settingsReadFailed) {
        // Fail closed: never fall back to default discovery after a settings read
        // failure, and never expose the raw host error.
        fetchError = SETTINGS_READ_ERROR
        orca.log('OMP usage fetch skipped (settings read failed)')
      } else {
        try {
          const rawJson = await runner.fetchUsage(configuredPath)
          decoded = decodeOmpEnvelope(rawJson)
        } catch (err) {
          if (deactivated || isCancelledError(err)) {
            wasCancelled = true
          } else {
            fetchError = classifyError(err)
            orca.log(`OMP usage fetch failed (${fetchError.code})`)
          }
        }
      }

      return serialize(async () => {
        const current = await ensureInitialized()
        if (deactivated || wasCancelled) {
          return buildPayload(current)
        }

        if (decoded !== null) {
          return commitAndPublish(current, {
            refreshCount: current.refreshCount + 1,
            pinnedKey: current.pinnedKey,
            decoded,
            stale: false,
            lastError: null
          })
        }

        return commitAndPublish(current, {
          refreshCount: current.refreshCount,
          pinnedKey: current.pinnedKey,
          decoded: current.decoded,
          stale: current.decoded !== null,
          lastError: fetchError
        })
      })
    })().finally(() => {
      if (inFlightRefresh === refreshTask) {
        inFlightRefresh = null
      }
    })

    inFlightRefresh = refreshTask
    return refreshTask
  }

  // Read-only: never spawns OMP, never mutates storage, never calls statusBar.update.
  orca.panels.handle('quota.getState', async () =>
    serialize(async () => buildPayload(await ensureInitialized()))
  )

  orca.panels.handle('quota.refresh', async () => runRefresh())

  orca.panels.handle('quota.setPin', async (input) => {
    if (
      !isPlainObject(input) ||
      !Object.keys(input).every((k) => k === 'pinKey') ||
      (input.pinKey !== null && typeof input.pinKey !== 'string')
    ) {
      throw invalidParams('quota.setPin expects { pinKey: string | null }.')
    }
    const pinKey = input.pinKey === '' ? null : input.pinKey

    return serialize(async () => {
      const current = await ensureInitialized()
      if (pinKey !== null) {
        if (current.decoded === null || !canPinReport(current.decoded, pinKey)) {
          throw invalidParams('Cannot pin missing, unloaded, or ambiguous identity.')
        }
      }
      return commitAndPublish(current, {
        refreshCount: current.refreshCount,
        pinnedKey: pinKey,
        decoded: current.decoded,
        stale: current.stale,
        lastError: current.lastError
      })
    })
  })

  orca.commands.register('refresh', async () => {
    await runRefresh()
  })

  // Sync status bar on activation from persisted pin/initial state WITHOUT spawning OMP.
  void serialize(async () => {
    const current = await ensureInitialized()
    if (!deactivated) {
      await syncStatusBar(orca, buildPayload(current))
    }
  }).catch(() => undefined)
}
