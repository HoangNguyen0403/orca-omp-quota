# OMP Quota

Orca plugin (`omp-quota`, `v0.2.0`) for inspecting live local `omp usage --json --no-extensions` quota reports and pinning an account summary to the Orca status bar.

## Installation (Private GitHub, Tag-Pinned)

Install the tag-pinned release from GitHub via the **Orca Plugins UI** (Install from Git / GitHub) or the Orca CLI:

```sh
orca plugin install HoangNguyen0403/orca-omp-quota@v0.2.0
```

- **Private repository access**: Your host Git credentials must have read access to `HoangNguyen0403/orca-omp-quota`.
- **Trusted-worker approval**: Installing and enabling the plugin requires explicit user approval because `execution: "trusted-worker"` runs the plugin worker in a Node.js process on your Orca host with your user account's machine access.
- **Distribution scope**: Distributed via tag-pinned GitHub install only; no Orca marketplace or public catalog availability is promised.

## Features

- **Components Sidebar Panel (`src/panel.tsx`)**: Triggers initial quota load on first open, displays per-account limits (`5h`, `7d`, native units, `0% remaining` vs `Unavailable`, reset window states without fabricating missing resets or refilling passed resets), annotates weekly-exhausted blocks alongside 5h remaining capacity, distinguishes missing binary / empty / stale / partial states, and provides manual `Refresh` and `Retry`.
- **Bounded OMP Process Runner (`src/omp-cli.ts`)**: Verified on POSIX hosts (`darwin`, `linux`); fails closed on unsupported platforms. Anchors `HOME` to the canonical OS account home derived independently from `os.userInfo().homedir` (failing closed if unavailable), drops ambient `XDG_*`/`TMPDIR`/cert/redirecting env vars, uses a validated minimal shebang `PATH`, spawns with `shell: false`, `detached: true`, fixed arguments `usage --json --no-extensions`, and a private temporary `cwd` under `/private/tmp` or `/tmp` released on every exit path. A home default is accepted only while both its nominal components and its resolved target stay inside the canonical home; a system default is accepted only under a fixed, non-symlinked system prefix (`/opt/homebrew`, `/usr/local`, `/usr/bin`, `/bin`) and must resolve inside that same prefix. Realpath of a nominal home or system directory never becomes a new trust root, so redirected roots and symlink escapes are rejected even when the symlink's parent is trusted. In-root symlinks are supported. Ownership and writable modes are checked from the anchor through every nominal component and the canonical target; world-writable and group-writable components are rejected for executable discovery and interpreter search. Child `PATH` contains only validated absolute directories without empty or delimiter-bearing components; unsafe entries are omitted, and resolution fails closed if none remain. Explicit executable configuration does not widen that `PATH`. The canonical file that was validated is the exact path executed. On timeout, output cap, or `deactivate()`, termination signals only the owned POSIX process group and escalates from `SIGTERM` to `SIGKILL` on a bounded schedule; a direct-child exit or pipe close cannot cancel that escalation, and settlement waits for the group cleanup instead of returning early. Disposal is re-checked immediately before spawn after the last asynchronous preparation step, so a pending `deactivate()` cannot start an OMP process. Lifecycle coverage relies on POSIX `detached: true` process groups; platform-specific process-tree behavior is not claimed beyond that contract.
- **Trusted Worker (`src/worker.ts`)**: Does not spawn `omp` on `activate()`. Maintains one serialized authoritative in-memory snapshot/sequence/pin state where `orca.storage.set` commits before in-memory state or events update. Guards `deactivate()` so in-flight cancellation does not record a refresh failure or emit posts. Emits sequence-only `{ sequence }` invalidations on `quota.updated` (well under Orca's 256 KiB post limit) and bounds `quota.getState` / `quota.refresh` / `quota.setPin` responses to 240 KiB.
- **Status Bar Item (`omp-quota-status`)**: Displays the pinned account's lowest comparable remaining fraction (plus `(Blocked)` or `(Stale)` when applicable) without exposing personal or tenant identities, paths, or command output.
- **Stable Opaque Pinning (`src/quota.ts`)**: Hashes `(provider, accountId, orgId, projectId, email, orgName, credentialId)` into a `pin_v2_<sha256>` digest at rest. Missing or ambiguous identities are viewable but unpinnable; legacy synthetic pin keys are ignored.

## Supported Install Setup & Configuration

- Install `omp` in a standard trusted location (`~/.local/bin/omp`, `~/.omp/bin/omp`, `~/.bun/bin/omp`, `/opt/homebrew/bin/omp`, `/usr/local/bin/omp`, or `/usr/bin/omp`), **or** configure an explicit absolute path in Orca's plugin settings (`OMP Executable Path` / `ompExecutablePath`).
- Default discovery accepts a home candidate only while its nominal path and resolved target stay inside the canonical account home, and a system candidate only while both stay inside the same fixed, non-symlinked system prefix. Every component must be safely owned and neither world-writable nor group-writable; the file must be executable. Documentation therefore lists only paths that this validation actually accepts on a normal POSIX install; custom locations require the explicit setting.
- Group-writable install paths require an explicit executable override. The override is a deliberate opt-in for the executable only; child interpreter search still uses the validated safe `PATH`, so a script may require an interpreter available in a safe directory.
- Choosing `ompExecutablePath` is a deliberate user authorization to execute that local binary directly (`usage --json --no-extensions`). A non-empty, non-string, relative, missing, or non-executable value fails closed without falling back to default locations. The configured path is canonicalized and the canonical file is executed.
- A plugin-settings read failure also fails closed: the worker does not invoke OMP, does not run default discovery, and reports one bounded stable error while keeping any previous snapshot stale. A successfully read blank value still uses default discovery.
- Workspace `PATH` entries, project directories, and panel request inputs are never used for executable discovery. `src/panel.check.ts` sets a non-runnable relative `ompExecutablePath` so check renders are isolated from host `omp`.

## Permission Footprint

- **Execution profile (`trusted-worker`)**: Runs the plugin worker in a Node.js process on the Orca host with the user's full machine account access.
- **Declared capabilities (`storage:own`, `settings:own`)**: `storage:own` scopes `orca.storage` to the plugin's own storage (used only for `pinnedKey`, `sequence`, and `refreshCount`), and `settings:own` scopes `orca.settings` (used for `ompExecutablePath`). These are not an allowlist of callable host APIs: capability-free host calls such as `statusBar.update` remain callable. The plugin does not request `workspace:*`, `terminal:*`, `agent:*`, `secrets:own`, or `notifications:show`.
- **Contributions**: 1 panel (`omp-quota`), 1 command (`refresh`), 1 status bar item (`omp-quota-status`), 1 setting (`ompExecutablePath`).

## Verification (Offline vs. macOS Live)

### Offline Verification

Manifest validation and inspection:

```sh
orca plugin validate . --json
orca plugin inspect . --json
```

In Orca `1.4.311`, `orca plugin test`, `orca plugin check`, and `orca plugin shot --scenario` fail with `ERR_MODULE_NOT_FOUND` on a hardcoded CI build path (`/Users/runner/work/orca/orca/resources/plugins/declarative/orca-test-register.mjs`). Run the focused offline test suite using Orca's shipped Node loader path instead:

```sh
node --import /Applications/Orca.app/Contents/Resources/app.asar.unpacked/resources/plugins/declarative/orca-test-register.mjs --test test/quota.test.ts src/worker.test.ts src/panel.test.tsx
```

`src/panel.check.ts` also defines a reproducible **synthetic** `weeklyBlocked` scenario (5h/7d windows and visible weekly blocked state using reserved `.test` identities and an isolated non-runnable `ompExecutablePath`), verifiable on a stand-in host with the shipped loader. Because `orca plugin shot . --scenario weeklyBlocked --panel omp-quota --width 380 --height 720 --out docs/omp-quota-sidebar.png --json` hits the same Orca `1.4.311` hardcoded CI loader path, no synthetic screenshot asset is bundled here.

### macOS Live Verification

- Reviewed and smoke-tested on **macOS (`darwin`)** against local `omp usage --json --no-extensions`.
- No other OS (such as Linux or Windows) is claimed as live-verified.

## Scope Limitations & Non-Support Boundaries

- Offline tests use deterministic fake `omp` executables and synthetic `.test` fixtures (`src/fixtures.ts`); process-group lifecycle tests use harmless local fixture processes and a bounded start/signal handshake rather than adversarial payloads.
- Live behavior is scoped to local macOS (`darwin`) execution; non-macOS hosts are unsupported/unverified in live use.
- No background polling, desktop notifications, account switching, quota resets, native Usage integration, multi-host support, or marketplace distribution.
