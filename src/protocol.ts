import type {
  EvaluatedEnvelope,
  SyntheticFixtureId
} from './types.ts'

export interface QuotaStatePayload {
  synthetic: true
  sequence: number
  fixtureId: SyntheticFixtureId
  refreshCount: number
  evaluated: EvaluatedEnvelope
}

declare module 'orca' {
  interface PluginRequests {
    /** Returns the current evaluated synthetic quota state. */
    'quota.getState': { output: QuotaStatePayload }
    /** Refreshes the synthetic snapshot and updates the status item. */
    'quota.refresh': { output: QuotaStatePayload }
    /** Pins or unpins an account by its stable provider/identity/tenant key. */
    'quota.setPin': { input: { pinKey: string | null }; output: QuotaStatePayload }
    /** Prototype-only: switches between allowlisted built-in synthetic fixtures. */
    'quota.setFixture': {
      input: { fixtureId: SyntheticFixtureId }
      output: QuotaStatePayload
    }
  }
  interface PluginPanelEvents {
    /** Pushed to open panels whenever synthetic state or pin selection changes. */
    'quota.updated': QuotaStatePayload
  }
}
