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
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import type { QuotaStatePayload } from './protocol.ts'
import type {
  EvaluatedLimit,
  EvaluatedReport,
  SyntheticFixtureId,
  SyntheticSkippedAccount
} from './types.ts'

const quotaState = atom<QuotaStatePayload | null>(null)
const pendingAction = atom<boolean>(false)
const lastError = atom<string | null>(null)
let latestSequence = -1

const FIXTURE_OPTIONS: readonly { value: SyntheticFixtureId; label: string }[] = [
  { value: 'default', label: 'Synthetic: Default (mixed cases)' },
  { value: 'reordered', label: 'Synthetic: Reordered accounts' },
  { value: 'refreshed', label: 'Synthetic: Refreshed snapshot' },
  { value: 'ambiguous', label: 'Synthetic: Ambiguous duplicate' }
]

function applyIfNewer(payload: QuotaStatePayload): void {
  const seq = typeof payload.sequence === 'number' ? payload.sequence : 0
  if (seq < latestSequence) {
    return
  }
  latestSequence = seq
  set(quotaState, payload)
}

async function runRequest(fn: () => Promise<QuotaStatePayload>): Promise<void> {
  set(pendingAction, true)
  set(lastError, null)
  try {
    const next = await fn()
    applyIfNewer(next)
  } catch (err) {
    set(lastError, err instanceof Error ? err.message : String(err))
  } finally {
    set(pendingAction, false)
  }
}

export function setup(ctx: PanelContext): void {
  latestSequence = -1
  ctx.subscriptions.push(
    plugin.on('quota.updated', (payload) => {
      applyIfNewer(payload)
    })
  )
  void runRequest(() => plugin.request('quota.getState'))
}

function formatIdentitySummary(report: EvaluatedReport): string {
  const m = report.metadata
  const parts: string[] = []
  if (m.email) parts.push(`Email: ${m.email}`)
  if (m.accountId) parts.push(`Account: ${m.accountId}`)
  if (m.orgName) parts.push(`Org: ${m.orgName}`)
  if (m.orgId) parts.push(`Org ID: ${m.orgId}`)
  if (m.projectId) parts.push(`Project: ${m.projectId}`)
  if (m.subscriptionPlan) parts.push(`Plan: ${m.subscriptionPlan}`)
  if (m.planType) parts.push(`Type: ${m.planType}`)
  return parts.length > 0 ? parts.join(' | ') : 'No identity metadata in report'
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

function renderResetInfo(limit: EvaluatedLimit) {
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
        {limit.durationLabel
          ? `Window (${limit.durationLabel}) — reset time missing`
          : 'Window present — reset time missing'}
      </Text>
    )
  }
  return (
    <Text muted size="xs">
      Resets <RelativeTime at={limit.resetsAt} />
      {limit.durationLabel ? ` (${limit.durationLabel})` : ''}
    </Text>
  )
}

function renderSkippedList(title: string, items: readonly SyntheticSkippedAccount[]) {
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
              {item.reason}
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
  const error = read(lastError)

  if (!state) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={2}>OMP Quota</Heading>
          <Badge tone="accent">SYNTHETIC PROTOTYPE</Badge>
        </Row>
        {error ? (
          <Stack gap="sm">
            <Text tone="danger" size="sm">
              {error}
            </Text>
            <Button
              icon="refresh"
              size="sm"
              disabled={busy}
              onPress={() => void runRequest(() => plugin.request('quota.getState'))}
            >
              Retry
            </Button>
          </Stack>
        ) : (
          <Row gap="sm" align="center">
            <Spinner label="Loading synthetic quota snapshot" />
            <Text muted size="sm">
              Loading synthetic snapshot...
            </Text>
          </Row>
        )}
      </Stack>
    )
  }

  const { evaluated } = state

  return (
    <Stack gap="md">
      <Row justify="between" align="center" wrap>
        <Heading level={2}>OMP Quota</Heading>
        <Badge tone="accent">SYNTHETIC PROTOTYPE</Badge>
      </Row>

      <Card
        title="Synthetic Status Summary"
        description="Synthetic-only local prototype. No live OMP CLI, credentials, network, or polling."
      >
        <Stack gap="sm">
          <Row justify="between" align="center" wrap>
            <Badge tone={evaluated.statusBar.tone}>{evaluated.statusBar.text}</Badge>
            <Text muted size="xs">
              Refresh #{state.refreshCount} · Generated <RelativeTime at={evaluated.generatedAt} />
            </Text>
          </Row>
          <Row gap="xs" wrap>
            <Button
              icon="refresh"
              size="sm"
              disabled={busy}
              onPress={() => void runRequest(() => plugin.request('quota.refresh'))}
            >
              Refresh Synthetic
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
          <Select
            label="Prototype Fixture (Synthetic Only)"
            value={state.fixtureId}
            disabled={busy}
            options={FIXTURE_OPTIONS}
            onChange={(value) =>
              void runRequest(() =>
                plugin.request('quota.setFixture', { fixtureId: value as SyntheticFixtureId })
              )
            }
          />
          {error ? (
            <Text tone="danger" size="xs">
              {error}
            </Text>
          ) : null}
        </Stack>
      </Card>

      <Separator />

      {evaluated.reports.length === 0 ? (
        <EmptyState
          title="No synthetic reports"
          description="Select a prototype fixture or refresh to generate synthetic quota reports."
          icon="gauge"
        />
      ) : (
        <Stack gap="sm">
          {evaluated.reports.map((report, idx) => (
            <Card
              key={`${report.pinKey ?? 'unidentified'}-${report.provider}-${idx}`}
              title={report.provider}
              description={formatIdentitySummary(report)}
            >
              <Stack gap="sm">
                <Row justify="between" align="center" wrap>
                  <Row gap="xs" align="center">
                    {report.identityStatus === 'missing' ? (
                      <Badge tone="warning">Missing identity</Badge>
                    ) : null}
                    {report.identityStatus === 'ambiguous' ? (
                      <Badge tone="warning">Ambiguous identity</Badge>
                    ) : null}
                    {report.isPinned ? <Badge tone="accent">Pinned</Badge> : null}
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

                <Stack gap="xs">
                  {report.limits.map((limit) => (
                    <Stack key={limit.id} gap="xs">
                      <Row justify="between" align="center" wrap>
                        <Text size="sm" weight="medium">
                          {limit.label} ({limit.scope})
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
                          {typeof limit.used === 'number' && typeof limit.limit === 'number'
                            ? `${limit.used} / ${limit.limit}${limit.unit ? ` ${limit.unit}` : ''}`
                            : limit.unit
                              ? `Unit: ${limit.unit} (raw usage unavailable)`
                              : 'Raw usage unavailable'}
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

      {renderSkippedList('Accounts Without Usage (Synthetic)', evaluated.accountsWithoutUsage)}
      {renderSkippedList('Disabled Credentials (Synthetic)', evaluated.disabledCredentials)}
    </Stack>
  )
}
