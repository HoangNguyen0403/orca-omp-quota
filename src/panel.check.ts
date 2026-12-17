import { defineCheck } from 'orca/testing'

export default defineCheck({
  defaultState: {},
  ambiguousFixture: {
    storage: {
      ompQuotaSyntheticState: {
        fixtureId: 'ambiguous',
        refreshCount: 1,
        pinnedKey: null
      }
    }
  }
})
