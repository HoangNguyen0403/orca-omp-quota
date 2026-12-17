import { defineCheck } from 'orca/testing'
import { buildRealisticOmpRawEnvelope } from './fixtures.ts'
import type { QuotaStatePayload } from './protocol.ts'
import { decodeOmpEnvelope, evaluateEnvelope } from './quota.ts'

const ISOLATED_CHECK_SETTINGS = {
  // Non-empty relative path fails executable resolution immediately without fallback,
  // guaranteeing `panel.check` never invokes a real host OMP binary on first render.
  ompExecutablePath: 'check-isolated-non-runnable-relative-path'
} as const

function buildSyntheticPayload(
  refreshCount = 1,
  sequence = 1,
  pinnedKey?: string | null
): QuotaStatePayload {
  const raw = buildRealisticOmpRawEnvelope({ now: Date.now(), refreshCount })
  const decoded = decodeOmpEnvelope(JSON.stringify(raw))
  const baseline = evaluateEnvelope(decoded, null)
  const defaultPinKey =
    baseline.reports.find((report) => report.provider === 'anthropic')?.pinKey ?? null
  const effectivePinKey = pinnedKey === undefined ? defaultPinKey : pinnedKey
  const evaluated =
    effectivePinKey === null ? baseline : evaluateEnvelope(decoded, effectivePinKey)
  return {
    sequence,
    refreshCount,
    hasSnapshot: true,
    stale: false,
    lastError: null,
    evaluated,
    statusBar: evaluated.statusBar
  }
}

export default defineCheck({
  defaultState: {
    settings: { ...ISOLATED_CHECK_SETTINGS }
  },
  weeklyBlocked: {
    theme: 'dark',
    settings: { ...ISOLATED_CHECK_SETTINGS },
    requests: {
      'quota.getState': () => buildSyntheticPayload(1, 1),
      'quota.refresh': () => buildSyntheticPayload(2, 2),
      'quota.setPin': ({ pinKey }) => buildSyntheticPayload(1, 3, pinKey)
    }
  }
})
