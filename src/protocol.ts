import type { EvaluatedEnvelope, QuotaErrorInfo, StatusBarSummary } from './types.ts'

export interface QuotaStatePayload {
  sequence: number
  refreshCount: number
  hasSnapshot: boolean
  stale: boolean
  lastError: QuotaErrorInfo | null
  evaluated: EvaluatedEnvelope | null
  statusBar: StatusBarSummary
}

export interface QuotaUpdatedEvent {
  sequence: number
}

declare module 'orca' {
  interface PluginRequests {
    /** Returns the current in-memory quota state without spawning OMP. */
    'quota.getState': { output: QuotaStatePayload }
    /** Runs a bounded live OMP usage fetch (sharing any in-flight fetch) and updates status. */
    'quota.refresh': { output: QuotaStatePayload }
    /** Pins or unpins an account by its opaque stable digest key. */
    'quota.setPin': { input: { pinKey: string | null }; output: QuotaStatePayload }
  }
  interface PluginPanelEvents {
    /** Sequence-only invalidation pushed to open panels (<= 256 KiB IPC limit). */
    'quota.updated': QuotaUpdatedEvent
  }
}
