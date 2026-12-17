# OMP Quota (Synthetic Prototype)

**SYNTHETIC-ONLY PROTOTYPE.** This is a standalone local Orca plugin prototype (`local.omp-quota`) using deterministic synthetic fixtures (`*.example.test`). It does **not** run `omp usage`, read auth or private account files, fetch provider APIs, poll in the background, or show desktop notifications.

## Features

- **Components Sidebar Panel (`src/panel.tsx`)**: Displays synthetic quota reports, `accountsWithoutUsage`, `disabledCredentials`, explicit `0% remaining` vs `Unavailable` states, reset window states (`has-reset` vs `missing-reset` vs `no-window`), Retry recovery on initial load failure, and prototype-only fixture switching.
- **Trusted Worker (`src/worker.ts`)**: Handles panel requests (`quota.getState`, `quota.refresh`, `quota.setPin`, `quota.setFixture`) and the `refresh` command, serializing writes and deriving monotonic sequence numbers from the persisted record so a delayed read cannot be stamped with a newer sequence. State persists in `orca.storage` (`storage:own`); desktop `statusBar.update` failures are isolated from authoritative state and panel events.
- **Status Bar Item (`omp-quota-status`)**: Displays comparable remaining fraction for a pinned account without any personal or tenant identities (`email`, `accountId`, `orgName`, `orgId`, `projectId`) in summary chrome. Clicking runs the `refresh` command.
- **Stable Pinning**: Pins by canonical `(provider, accountId, orgId, projectId, email, orgName)` key, surviving `reports[]` reordering. Missing or ambiguous identities are viewable but cannot be pinned.

## Permission Footprint

- **Execution profile (`trusted-worker`)**: Runs the plugin worker in a Node.js process on the Orca host with the user's full machine account access.
- **Declared capability (`storage:own`)**: `storage:own` is the only capability declared in the manifest, and it scopes `orca.storage` to the plugin's own storage. It is not an allowlist of callable host APIs: capability-free host calls the worker uses, such as `statusBar.update`, remain callable. The plugin does not request `workspace:*`, `terminal:*`, `agent:*`, `secrets:own`, or `notifications:show`.
- **Contributions**: 1 panel (`omp-quota`), 1 command (`refresh`), 1 status bar item (`omp-quota-status`).

## Offline Verification

Manifest validation and inspection:

```sh
orca plugin validate . --json
orca plugin inspect . --json
```

In Orca `1.4.311`, `orca plugin test` and `orca plugin check` fail with `ERR_MODULE_NOT_FOUND` on a hardcoded CI build path (`/Users/runner/work/orca/orca/resources/plugins/declarative/orca-test-register.mjs`). Run the test suite using Orca's shipped Node loader path instead:

```sh
node --import /Applications/Orca.app/Contents/Resources/app.asar.unpacked/resources/plugins/declarative/orca-test-register.mjs --test test/quota.test.ts src/worker.test.ts src/panel.test.tsx
```

Pure domain unit tests can also be run directly with Node:

```sh
node --test test/quota.test.ts
```

## Scope Limitations

- Synthetic fixtures only (`src/fixtures.ts`); no live OMP CLI adapter or fallback.
- No background polling or notifications.
- Not loaded into a desktop Orca window here. Any manual desktop smoke is scoped to fresh plugin storage, meaning storage this project has never been loaded against or written to before; never reuse a profile where an earlier build of this prototype already persisted state. `orca plugin test` and `orca plugin check` are blocked by the Orca 1.4.311 CLI packaging path issue noted above.
