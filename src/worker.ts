import type { OrcaWorkerApi } from 'orca/worker'
import { buildSyntheticEnvelope } from './fixtures.ts'
import type { QuotaStatePayload } from './protocol.ts'
import { canPinReport, evaluateEnvelope } from './quota.ts'
import type { SyntheticFixtureId, SyntheticReportEnvelope } from './types.ts'

const STORAGE_KEY = 'ompQuotaSyntheticState'
const STATUS_ITEM_ID = 'omp-quota-status'

interface StoredWorkerState {
  fixtureId: SyntheticFixtureId
  refreshCount: number
  pinnedKey: string | null
  sequence: number
}

const DEFAULT_STATE: StoredWorkerState = {
  fixtureId: 'default',
  refreshCount: 0,
  pinnedKey: null,
  sequence: 0
}

const ALLOWED_FIXTURE_IDS: readonly SyntheticFixtureId[] = [
  'default',
  'reordered',
  'refreshed',
  'ambiguous'
]

function isFixtureId(value: unknown): value is SyntheticFixtureId {
  return typeof value === 'string' && (ALLOWED_FIXTURE_IDS as readonly string[]).includes(value)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function invalidParams(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'invalid_params' })
}

/**
 * Reads persisted worker state, intentionally ignoring any legacy `customEnvelope`
 * field so arbitrary stored envelopes can never render or affect runtime state.
 */
async function readStoredState(orca: OrcaWorkerApi): Promise<StoredWorkerState> {
  const raw = await orca.storage.get(STORAGE_KEY)
  if (!isPlainObject(raw)) {
    return { ...DEFAULT_STATE }
  }
  return {
    fixtureId: isFixtureId(raw.fixtureId) ? raw.fixtureId : 'default',
    refreshCount:
      typeof raw.refreshCount === 'number' && Number.isFinite(raw.refreshCount) && raw.refreshCount >= 0
        ? Math.floor(raw.refreshCount)
        : 0,
    pinnedKey: typeof raw.pinnedKey === 'string' && raw.pinnedKey.length > 0 ? raw.pinnedKey : null,
    sequence:
      typeof raw.sequence === 'number' && Number.isFinite(raw.sequence) && raw.sequence >= 0
        ? Math.floor(raw.sequence)
        : 0
  }
}

async function writeStoredState(orca: OrcaWorkerApi, state: StoredWorkerState): Promise<void> {
  await orca.storage.set(STORAGE_KEY, state as unknown as Record<string, never>)
}

function resolveEnvelope(state: StoredWorkerState): SyntheticReportEnvelope {
  return buildSyntheticEnvelope(state.fixtureId, undefined, state.refreshCount)
}

function buildPayload(state: StoredWorkerState): QuotaStatePayload {
  const envelope = resolveEnvelope(state)
  const evaluated = evaluateEnvelope(envelope, state.pinnedKey)
  return {
    synthetic: true,
    sequence: state.sequence,
    fixtureId: state.fixtureId,
    refreshCount: state.refreshCount,
    evaluated
  }
}

async function syncStatusBar(orca: OrcaWorkerApi, payload: QuotaStatePayload): Promise<void> {
  const { text, tooltip, tone } = payload.evaluated.statusBar
  try {
    await orca.host.call('statusBar.update', {
      id: STATUS_ITEM_ID,
      text,
      tooltip,
      tone
    })
  } catch (err) {
    orca.log(
      `statusBar.update failed (isolated): ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  let writeQueue: Promise<void> = Promise.resolve()

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = writeQueue.then(fn, fn)
    writeQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  const commitAndPublish = async (
    current: StoredWorkerState,
    nextFields: Omit<StoredWorkerState, 'sequence'>
  ): Promise<QuotaStatePayload> => {
    // Derive from the record read inside this serialized mutation; a shared
    // in-memory counter could hand a stale snapshot a later sequence.
    const next: StoredWorkerState = {
      ...nextFields,
      sequence: current.sequence + 1
    }
    await writeStoredState(orca, next)
    const payload = buildPayload(next)
    await syncStatusBar(orca, payload)
    orca.panels.post('quota.updated', payload)
    return payload
  }

  const runRefresh = (): Promise<QuotaStatePayload> =>
    serialize(async () => {
      const current = await readStoredState(orca)
      return commitAndPublish(current, {
        fixtureId: 'refreshed',
        refreshCount: current.refreshCount + 1,
        pinnedKey: current.pinnedKey
      })
    })

  // Read-only: never mutates storage, never calls statusBar.update, never posts events.
  orca.panels.handle('quota.getState', async () => {
    await writeQueue
    // Stamp the snapshot's own persisted sequence so a read that returns an
    // older record can never look newer to the panel's stale-response guard.
    return buildPayload(await readStoredState(orca))
  })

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
      const current = await readStoredState(orca)
      if (pinKey !== null) {
        const envelope = resolveEnvelope(current)
        if (!canPinReport(envelope, pinKey)) {
          throw invalidParams('Cannot pin missing or ambiguous synthetic identity.')
        }
      }
      return commitAndPublish(current, {
        fixtureId: current.fixtureId,
        refreshCount: current.refreshCount,
        pinnedKey: pinKey
      })
    })
  })

  orca.panels.handle('quota.setFixture', async (input) => {
    if (
      !isPlainObject(input) ||
      !Object.keys(input).every((k) => k === 'fixtureId') ||
      !isFixtureId(input.fixtureId)
    ) {
      throw invalidParams(
        `quota.setFixture expects an allowlisted fixtureId (${ALLOWED_FIXTURE_IDS.join(', ')}) with no extra fields.`
      )
    }
    const fixtureId = input.fixtureId

    return serialize(async () => {
      const current = await readStoredState(orca)
      return commitAndPublish(current, {
        fixtureId,
        refreshCount: current.refreshCount,
        pinnedKey: current.pinnedKey
      })
    })
  })

  orca.commands.register('refresh', async () => {
    await runRefresh()
  })

  void serialize(async () => {
    const state = await readStoredState(orca)
    await syncStatusBar(orca, buildPayload(state))
  }).catch(() => undefined)
}
