import {
  atom,
  Badge,
  Button,
  Card,
  EmptyState,
  Heading,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import type { QuotaStatePayload } from './protocol.ts'
import type { EvaluatedLimit, EvaluatedReport, ViewSkippedAccount } from './types.ts'

const quotaState = atom<QuotaStatePayload | null>(null)
const pendingAction = atom<boolean>(false)
const lastError = atom<string | null>(null)
let latestSequence = -1

function applyIfNewer(payload: QuotaStatePayload): void {
  const seq = typeof payload.sequence === 'number' ? payload.sequence : 0
  if (seq < latestSequence) {
    return
  }
  latestSequence = seq
  set(quotaState, payload)
}

async function runRequest(fn: () => Promise<QuotaStatePayload>): Promise<QuotaStatePayload | null> {
  set(pendingAction, true)
  set(lastError, null)
  try {
    const next = await fn()
    applyIfNewer(next)
    return next
  } catch (err) {
    set(lastError, err instanceof Error ? err.message : String(err))
    return null
  } finally {
    set(pendingAction, false)
  }
}

async function initializePanel(): Promise<void> {
  const initial = await runRequest(() => plugin.request('quota.getState'))
  if (initial && !initial.hasSnapshot && !initial.lastError) {
    await runRequest(() => plugin.request('quota.refresh'))
  }
}

export function setup(ctx: PanelContext): void {
  latestSequence = -1
  ctx.subscriptions.push(
    plugin.on('quota.updated', (event) => {
      if (typeof event?.sequence === 'number' && event.sequence > latestSequence) {
        void runRequest(() => plugin.request('quota.getState'))
      }
    })
  )
  void initializePanel()
}

function getReportDisplayTitle(report: EvaluatedReport): string {
  const m = report.metadata
  return m.email ?? m.accountId ?? m.projectId ?? m.orgId ?? report.provider
}

function formatIdentitySubtitle(report: EvaluatedReport): string {
  const m = report.metadata
  const parts: string[] = [report.provider]
  if (m.orgName) {
    parts.push(m.orgId ? `${m.orgName} (${m.orgId})` : m.orgName)
  } else if (m.orgId) {
    parts.push(`Org: ${m.orgId}`)
  }
  if (m.accountId && m.email) {
    parts.push(`Account: ${m.accountId}`)
  }
  if (m.projectId) {
    parts.push(`Project: ${m.projectId}`)
  }
  if (m.subscriptionPlan) {
    parts.push(m.planType ? `${m.subscriptionPlan} (${m.planType})` : m.subscriptionPlan)
  } else if (m.planType) {
    parts.push(`Plan: ${m.planType}`)
  }
  return parts.join(' · ')
}

function formatAvailabilityLabel(limit: EvaluatedLimit): string {
  if (limit.availability === 'unavailable' || limit.remainingFraction === null) {
    return 'Unavailable'
  }
  return `${Math.round(limit.remainingFraction * 100)}% remaining`
}

function availabilityTone(limit: EvaluatedLimit): 'danger' | 'warning' | 'success' | 'neutral' {
  if (limit.availability === 'unavailable' || limit.remainingFraction === null) return 'warning'
  if (limit.availability === 'zero' || limit.remainingFraction === 0) return 'danger'
  if (limit.remainingFraction <= 0.2) return 'warning'
  return 'success'
}

function formatRawAmount(limit: EvaluatedLimit): string {
  const unitSuffix = limit.unit ? ` ${limit.unit}` : ''
  if (typeof limit.used === 'number' && typeof limit.limit === 'number') {
    return `${limit.used} / ${limit.limit}${unitSuffix}`
  }
  if (typeof limit.remaining === 'number') {
    return `${limit.remaining}${unitSuffix} remaining`
  }
  if (limit.unit) {
    return `Unit: ${limit.unit} (raw usage unavailable)`
  }
  return 'Raw usage unavailable'
}

function renderResetInfo(limit: EvaluatedLimit) {
  const label = limit.windowLabel ?? (limit.durationMs ? `${Math.round(limit.durationMs / 3_600_000)}h` : undefined)
  if (limit.resetState === 'no-window') {
    return (
      <Text muted size="xs">
        No reset window
      </Text>
    )
  }
  if (limit.resetState === 'missing-reset' || typeof limit.resetsAt !== 'number') {
    return (
      <Text tone="warning" size="xs">
        {label ? `Window (${label}) — reset time missing` : 'Window present — reset time missing'}
      </Text>
    )
  }
  return (
    <Text tone={limit.resetPassed ? 'warning' : undefined} muted={!limit.resetPassed} size="xs">
      {limit.resetPassed ? 'Reset passed ' : 'Resets '}
      <RelativeTime at={limit.resetsAt} />
      {limit.resetLabel ? ` (${limit.resetLabel})` : label ? ` (${label})` : ''}
    </Text>
  )
}

function skippedCategoryLabel(category: ViewSkippedAccount['category']): string {
  switch (category) {
    case 'no-usage':
      return 'No usage in current window'
    case 'disabled':
      return 'Credential disabled'
    case 'org-policy':
      return 'Rejected by organization policy'
  }
}

function renderSkippedList(title: string, items: readonly ViewSkippedAccount[]) {
  if (items.length === 0) {
    return (
      <Card title={title}>
        <Text muted size="xs">
          None
        </Text>
      </Card>
    )
  }
  return (
    <Card title={title}>
      <Stack gap="xs">
        {items.map((item, idx) => (
          <Row key={`${item.provider ?? 'none'}-${idx}`} justify="between" gap="sm" wrap>
            <Text size="xs" weight="medium">
              {item.provider ?? 'Unknown provider'}
              {item.label ? ` — ${item.label}` : ''}
            </Text>
            <Text muted size="xs">
              {skippedCategoryLabel(item.category)}
            </Text>
          </Row>
        ))}
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const state = read(quotaState)
  const busy = read(pendingAction)
  const requestError = read(lastError)

  if (!state) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={2}>OMP Quota</Heading>
          <Badge tone="neutral">LOCAL OMP</Badge>
        </Row>
        {requestError ? (
          <Stack gap="sm">
            <Text tone="danger" size="sm">
              {requestError}
            </Text>
            <Button
              icon="refresh"
              size="sm"
              disabled={busy}
              onPress={() => void initializePanel()}
            >
              Retry
            </Button>
          </Stack>
        ) : (
          <Row gap="sm" align="center">
            <Spinner label="Loading OMP quota" />
            <Text muted size="sm">
              Loading OMP quota...
            </Text>
          </Row>
        )}
      </Stack>
    )
  }

  if (!state.hasSnapshot || !state.evaluated) {
    const errInfo = state.lastError
    const isMissingBinary = errInfo?.code === 'missing_binary'
    return (
      <Stack gap="md">
        <Row justify="between" align="center" wrap>
          <Heading level={2}>OMP Quota</Heading>
          <Badge tone={state.statusBar.tone}>{state.statusBar.text}</Badge>
        </Row>
        <Card
          description={
            errInfo
              ? errInfo.message
              : 'No quota snapshot loaded yet. Refresh to query local OMP.'
          }
        >
          <Stack gap="sm">
            <Text weight="semibold" size="sm">
              {isMissingBinary ? 'OMP Executable Not Found' : 'OMP Quota Unavailable'}
            </Text>
            {isMissingBinary ? (
              <Text muted size="xs">
                Install OMP in a standard location or set an absolute executable path in OMP Quota
                plugin settings.
              </Text>
            ) : null}
            {requestError ? (
              <Text tone="danger" size="xs">
                {requestError}
              </Text>
            ) : null}
            <Button
              icon="refresh"
              size="sm"
              disabled={busy}
              onPress={() => void runRequest(() => plugin.request('quota.refresh'))}
            >
              {errInfo ? 'Retry' : 'Refresh'}
            </Button>
          </Stack>
        </Card>
      </Stack>
    )
  }

  const { evaluated } = state

  return (
    <Stack gap="md">
      <Row justify="between" align="center" wrap>
        <Heading level={2}>OMP Quota</Heading>
        <Row gap="xs" align="center">
          {state.stale ? <Badge tone="warning">STALE</Badge> : null}
          {evaluated.partial ? (
            <Badge tone="warning">
              {`PARTIAL (${evaluated.invalidReportCount} invalid)`}
            </Badge>
          ) : null}
        </Row>
      </Row>

      <Card title="Quota Summary">
        <Stack gap="sm">
          <Row justify="between" align="center" wrap>
            <Badge tone={evaluated.statusBar.tone}>{evaluated.statusBar.text}</Badge>
            <Text muted size="xs">
              Refresh #{state.refreshCount} · Snapshot <RelativeTime at={evaluated.generatedAt} />
            </Text>
          </Row>
          {state.stale && state.lastError ? (
            <Text tone="warning" size="xs">
              Stale snapshot retained after refresh error: {state.lastError.message}
            </Text>
          ) : null}
          <Row gap="xs" wrap>
            <Button
              icon="refresh"
              size="sm"
              disabled={busy}
              onPress={() => void runRequest(() => plugin.request('quota.refresh'))}
            >
              {state.stale ? 'Retry Refresh' : 'Refresh'}
            </Button>
            {evaluated.pinnedKey !== null ? (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onPress={() => void runRequest(() => plugin.request('quota.setPin', { pinKey: null }))}
              >
                Clear Pin
              </Button>
            ) : null}
          </Row>
          {requestError ? (
            <Text tone="danger" size="xs">
              {requestError}
            </Text>
          ) : null}
        </Stack>
      </Card>

      <Separator />

      {evaluated.reports.length === 0 ? (
        <EmptyState
          title="No quota reports"
          description="OMP returned no active quota reports in this snapshot."
          icon="gauge"
        />
      ) : (
        <Stack gap="sm">
          {evaluated.reports.map((report, idx) => (
            <Card
              key={`${report.pinKey ?? 'unidentified'}-${report.provider}-${idx}`}
            >
              <Stack gap="sm">
                <Stack gap="xs">
                  <Text weight="semibold" size="sm">
                    {getReportDisplayTitle(report)}
                  </Text>
                  <Text muted size="xs">
                    {formatIdentitySubtitle(report)}
                  </Text>
                </Stack>
                <Row justify="between" align="center" wrap>
                  <Row gap="xs" align="center" wrap>
                    {report.identityStatus === 'missing' ? (
                      <Badge tone="warning">Missing identity</Badge>
                    ) : null}
                    {report.identityStatus === 'ambiguous' ? (
                      <Badge tone="warning">Ambiguous identity</Badge>
                    ) : null}
                    {report.isPinned ? <Badge tone="accent">Pinned</Badge> : null}
                    <Text muted size="xs">
                      Fetched <RelativeTime at={report.fetchedAt} />
                    </Text>
                  </Row>
                  {report.canPin && report.pinKey ? (
                    <Button
                      size="xs"
                      variant={report.isPinned ? 'outline' : 'solid'}
                      disabled={busy}
                      onPress={() =>
                        void runRequest(() =>
                          plugin.request('quota.setPin', {
                            pinKey: report.isPinned ? null : report.pinKey
                          })
                        )
                      }
                    >
                      {report.isPinned ? 'Unpin' : 'Pin Account'}
                    </Button>
                  ) : (
                    <Text muted size="xs">
                      {report.identityStatus === 'missing'
                        ? 'Unpinnable (missing identity)'
                        : 'Unpinnable (ambiguous identity)'}
                    </Text>
                  )}
                </Row>

                {report.weeklyBlock?.blocked ? (
                  <Row gap="xs" align="center" wrap>
                    <Badge tone="danger">Weekly limit exhausted — blocks usage</Badge>
                    {typeof report.weeklyBlock.weeklyResetsAt === 'number' ? (
                      <Text muted size="xs">
                        Weekly resets <RelativeTime at={report.weeklyBlock.weeklyResetsAt} />
                      </Text>
                    ) : null}
                  </Row>
                ) : null}

                <Stack gap="xs">
                  {report.limits.map((limit) => (
                    <Stack key={limit.id} gap="xs">
                      <Row justify="between" align="center" wrap>
                        <Text size="sm" weight="medium">
                          {limit.label} ({limit.scopeLabel})
                        </Text>
                        <Badge tone={availabilityTone(limit)}>
                          {formatAvailabilityLabel(limit)}
                        </Badge>
                      </Row>
                      {limit.remainingFraction !== null ? (
                        <Progress
                          label={limit.label}
                          labelHidden
                          value={Math.round(limit.remainingFraction * 100)}
                        />
                      ) : null}
                      <Row justify="between" align="center" wrap>
                        <Text muted size="xs">
                          {formatRawAmount(limit)}
                        </Text>
                        {renderResetInfo(limit)}
                      </Row>
                    </Stack>
                  ))}
                </Stack>
              </Stack>
            </Card>
          ))}
        </Stack>
      )}

      {renderSkippedList('Accounts Without Usage', evaluated.accountsWithoutUsage)}
      {renderSkippedList('Disabled Credentials', evaluated.disabledCredentials)}
      {evaluated.orgPolicyRejectedAccounts.length > 0
        ? renderSkippedList('Organization Policy Rejected', evaluated.orgPolicyRejectedAccounts)
        : null}
    </Stack>
  )
}
