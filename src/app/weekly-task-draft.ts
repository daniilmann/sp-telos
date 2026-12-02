import { canonicalJson, isObject } from '../core/records';
import type {
  Draft,
  WeeklyDraftProbe,
  WeeklyDraftStore,
  WeeklyRemovalOutcome,
} from '../platform/draft-store';
import { newId, now } from '../platform/facade';
import type {
  AcceptedRef,
  WeeklyActionRow,
  WeeklyDraftSaveMethod,
  WeeklyIntentReply,
  WeeklyIntentRequest,
  WeeklyPlanIntent,
  WeeklySaveCandidate,
  WeeklyTaskSaveState,
  WeeklyWeek,
} from '../platform/weekly-task-api';

type Status =
  | {
      readonly state: 'unknown';
      readonly draftError?: true;
      readonly checking?: true;
      readonly retryOnly?: true;
    }
  | { readonly state: 'pending' | 'retry' | 'superseded' | 'changed' | 'waiting' | 'rejected' };

export type WeeklyDraftStatus = { readonly taskId: string } & (
  | Status
  | { readonly state: 'saved'; readonly savedAt: number }
);

const retryOnly = { state: 'unknown', retryOnly: true } as const;

interface PlanTarget {
  readonly row: WeeklyActionRow;
  readonly week: WeeklyWeek;
}

interface Dependencies extends WeeklyDraftSaveMethod {
  readonly drafts: WeeklyDraftStore;
  readonly sendIntent: (
    request: WeeklyIntentRequest<WeeklyPlanIntent>,
  ) => Promise<WeeklyIntentReply>;
  readonly readSaveState: (ref: AcceptedRef['ref']) => Promise<WeeklyTaskSaveState>;
  readonly onStatus: (status: WeeklyDraftStatus) => void;
  readonly onAccepted?: () => void;
  readonly onRemoval?: (taskId: string, outcome: WeeklyRemovalOutcome) => void;
  readonly currentPlan?: (taskId: string) => PlanTarget | undefined;
}

interface DraftIntent {
  readonly intent: WeeklyPlanIntent;
  readonly draft: Draft;
  phase: 'waiting' | 'changed' | 'sent' | 'cold' | 'coldUnknown' | 'rejected' | 'settled';
  ref?: AcceptedRef['ref'];
}

type Action =
  | { readonly kind: 'plan'; readonly target: PlanTarget }
  | { readonly kind: 'resume' | 'retry' };

interface Attempt {
  readonly taskId: string;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly status: (value: Status) => void;
}

function exactWeek({ startUtc, endUtc, endDate, zone }: WeeklyWeek): WeeklyWeek {
  return { startUtc, endUtc, endDate, zone };
}

export function canPlan(row: WeeklyActionRow | undefined): row is WeeklyActionRow {
  return Boolean(
    row?.source === 'active' &&
    row.state === 'backlog' &&
    row.lifecycleToken &&
    row.writeAvailability.available &&
    row.availableActions.includes('plan'),
  );
}

function isWeek(week: unknown): week is WeeklyWeek {
  return (
    isObject(week) &&
    typeof week.startUtc === 'number' &&
    Number.isFinite(week.startUtc) &&
    typeof week.endUtc === 'number' &&
    Number.isFinite(week.endUtc) &&
    week.endUtc > week.startUtc &&
    typeof week.endDate === 'string' &&
    typeof week.zone === 'string'
  );
}

function isPlanIntent(intent: unknown, taskId: string): intent is WeeklyPlanIntent {
  return (
    isObject(intent) &&
    intent.version === 1 &&
    intent.kind === 'plan' &&
    intent.taskId === taskId &&
    typeof intent.requestId === 'string' &&
    intent.requestId.length > 0 &&
    typeof intent.expectedToken === 'string' &&
    isWeek(intent.week)
  );
}

function sameTarget(intent: WeeklyPlanIntent, { row, week }: PlanTarget): boolean {
  return (
    row.taskId === intent.taskId &&
    row.source === 'active' &&
    row.state === 'backlog' &&
    row.lifecycleToken === intent.expectedToken &&
    canonicalJson(exactWeek(week)) === canonicalJson(intent.week)
  );
}

function planAvailability(intent: WeeklyPlanIntent, target: PlanTarget | undefined) {
  if (!target) return 'waiting';
  const availability = target.row.writeAvailability;
  if (
    !availability.available &&
    (availability.reason === 'uncertainTime' || availability.reason === 'incompleteSnapshot')
  )
    return 'waiting';
  if (!sameTarget(intent, target)) return 'changed';
  return canPlan(target.row) ? 'ready' : 'waiting';
}

function canReplace(request: DraftIntent, target: PlanTarget): boolean {
  const { phase, intent } = request;
  return (
    phase === 'changed' ||
    phase === 'coldUnknown' ||
    phase === 'rejected' ||
    phase === 'settled' ||
    (phase === 'waiting' && !sameTarget(intent, target))
  );
}

const rejectedCommands = new Set([
  'invalidInput',
  'unsupportedFormat',
  'requestIdConflict',
  'missingTask',
  'staleTask',
  'staleWeek',
  'uncertainTime',
  'incompleteSnapshot',
  'writeDisabled',
]);

export function weeklyDraftKey(taskId: string): string {
  return `weekly:${taskId}`;
}

export function createWeeklyTaskDraft({
  drafts,
  sendIntent,
  readSaveState,
  applyWeeklyTaskSave,
  onStatus,
  onAccepted,
  onRemoval,
  currentPlan,
}: Dependencies) {
  const intents = new Map<string, DraftIntent>();
  const attempts = new Map<string, AbortController>();
  let closed = false;

  async function run(taskId: string, action: Action): Promise<void> {
    if (closed || attempts.has(taskId)) return;
    const controller = new AbortController();
    attempts.set(taskId, controller);
    const isCurrent = () => !closed && attempts.get(taskId) === controller;
    const status = (value: Status) => {
      if (isCurrent()) onStatus({ taskId, ...value });
    };
    const attempt: Attempt = { taskId, signal: controller.signal, isCurrent, status };
    status({ state: 'pending' });

    try {
      const request = await loadIntent(attempt, action);
      if (!request || !isCurrent() || request.phase === 'changed') return;
      if (request.phase === 'waiting') {
        const selected = action.kind === 'plan' ? action.target : undefined;
        const current = currentPlan ? currentPlan(taskId) : selected;
        const availability = planAvailability(request.intent, current);
        if (availability !== 'ready') {
          request.phase = availability;
          status({ state: availability });
          return;
        }
        if (!(await submit(request, attempt))) return;
        if (!request.ref) status({ state: 'unknown', checking: true });
      }

      if (!request.ref) {
        if (request.phase === 'coldUnknown') request.phase = 'cold';
        const reply = await sendIntent({ mode: 'reconcile', intent: request.intent });
        if (!isCurrent()) return;
        if (reply.state === 'unknown') {
          const cold = request.phase === 'cold';
          if (cold) request.phase = 'coldUnknown';
          status(cold ? reply : retryOnly);
          return;
        }
        request.phase = 'sent';
        request.ref = reply.ref;
        status({ state: 'pending' });
      }
      onAccepted?.();
      await poll(request, request.ref, attempt);
    } catch {
      status(retryOnly);
    } finally {
      controller.abort();
      if (attempts.get(taskId) === controller) attempts.delete(taskId);
    }
  }

  async function loadIntent({ taskId, isCurrent, status }: Attempt, action: Action) {
    const key = weeklyDraftKey(taskId);
    const { failed, value } = await drafts.read(key);
    let request = intents.get(taskId);
    if (!isCurrent() || (action.kind === 'resume' && request?.phase !== 'waiting')) return;
    if (failed) {
      status({ state: 'unknown', draftError: true });
      return;
    }
    const matches = request && value && canonicalJson(value) === canonicalJson(request.draft);
    if (action.kind === 'resume') {
      if (matches) return request;
      intents.delete(taskId);
      status(retryOnly);
      return;
    }
    if (value) {
      if (!matches) {
        const { intent } = value.fields;
        if (!isPlanIntent(intent, taskId)) {
          status({ state: 'unknown', draftError: true });
          return;
        }
        // After reopening a view, a persisted intent may already have reached the host.
        request = { intent, draft: value, phase: 'cold' };
      }
    } else request = undefined;

    if (action.kind === 'plan' && (!request || canReplace(request, action.target))) {
      const { target } = action;
      const intent: WeeklyPlanIntent = {
        version: 1,
        kind: 'plan',
        taskId,
        requestId: newId(),
        expectedToken: target.row.lifecycleToken,
        week: exactWeek(target.week),
      };
      const draft: Draft = { fields: { intent }, at: now(), baseVer: intent.expectedToken };
      const claimed = await drafts.claimWeekly(key, draft, value);
      if (!isCurrent()) return;
      if (!claimed) {
        status({ state: 'unknown', draftError: true });
        return;
      }
      request = { intent, draft, phase: 'waiting' };
    }
    if (!request || request.phase === 'rejected' || request.phase === 'changed') {
      status({ state: 'changed' });
      return;
    }
    intents.set(taskId, request);
    return request;
  }

  async function submit(request: DraftIntent, { status, isCurrent }: Attempt) {
    request.phase = 'sent';
    try {
      const reply = await sendIntent({ mode: 'submit', intent: request.intent });
      if (reply.state === 'accepted') request.ref = reply.ref;
    } catch (error) {
      if (error instanceof Error && rejectedCommands.has(error.message)) {
        request.phase = 'rejected';
        status({ state: 'rejected' });
        return false;
      }
    }
    return isCurrent();
  }

  async function poll(
    request: DraftIntent,
    ref: AcceptedRef['ref'],
    { taskId, signal, isCurrent, status }: Attempt,
  ): Promise<void> {
    const started = now();
    while (isCurrent()) {
      const reply = await readSaveState(ref);
      if (!isCurrent()) return;
      if (reply.state === 'saved') {
        if (
          reply.resultId === ref.resultId &&
          Number.isFinite(reply.savedAt) &&
          Math.abs(reply.savedAt) <= 8.64e15
        )
          await applyCandidate(reply);
        else status(retryOnly);
        return;
      }
      if (reply.state === 'superseded' || reply.state === 'unknown') {
        if (reply.state === 'superseded') markSuperseded();
        else status(retryOnly);
        return;
      }
      if (reply.state === 'failed' || reply.sync !== 'ok' || now() - started >= 20_000) {
        status({ state: 'retry' });
        return;
      }
      await waitForPoll(signal);
    }

    function markSuperseded() {
      if (!isCurrent()) return;
      request.phase = 'settled';
      status({ state: 'superseded' });
    }

    async function applyCandidate(candidate: WeeklySaveCandidate): Promise<void> {
      const application: { applied: boolean; probe?: WeeklyDraftProbe } = { applied: false };
      try {
        const result = await applyWeeklyTaskSave(candidate, {
          signal,
          isCurrent: () => isCurrent() && !application.applied,
          async prepare(guard) {
            if (!isCurrent() || guard.aborted || application.applied) return null;
            application.probe = await drafts.prepareWeeklyRemoval(
              weeklyDraftKey(taskId),
              request.draft,
              isCurrent,
              guard,
            );
            return application.probe;
          },
          applySaved(confirmed) {
            if (isCurrent() && !application.applied && confirmed.resultId === ref.resultId) {
              application.applied = true;
              request.phase = 'settled';
              onStatus({ taskId, state: 'saved', savedAt: confirmed.savedAt });
            }
            return undefined;
          },
        });
        if (!application.applied) {
          if (result.state === 'superseded') markSuperseded();
          else {
            const draftError = result.state === 'unknown' && result.reason === 'storage';
            status({ ...retryOnly, ...(draftError && { draftError }) });
          }
        }
      } catch {
        if (!application.applied) status(retryOnly);
      }

      // The form still owns this outcome after the host has revoked its guard.
      const removal = application.probe?.queuedRemoval();
      if (removal) {
        const outcome = await removal;
        if (isCurrent()) onRemoval?.(taskId, outcome);
      }
    }
  }

  function suspend(): void {
    const active = [...attempts.values()];
    attempts.clear();
    for (const request of intents.values()) {
      if (request.phase === 'waiting' || request.phase === 'changed') request.phase = 'cold';
    }
    for (const controller of active) controller.abort();
  }

  async function overviewChanged(): Promise<void> {
    if (closed || !currentPlan) return;
    const resumed: Promise<void>[] = [];
    for (const [taskId, request] of intents) {
      if (request.phase !== 'waiting') continue;
      const availability = planAvailability(request.intent, currentPlan(taskId));
      if (availability === 'changed') {
        request.phase = 'changed';
        onStatus({ taskId, state: 'changed' });
      } else if (availability === 'ready') {
        resumed.push(run(taskId, { kind: 'resume' }));
      }
    }
    await Promise.all(resumed);
  }

  return {
    plan(row: WeeklyActionRow, week: WeeklyWeek): Promise<void> {
      return canPlan(row)
        ? run(row.taskId, { kind: 'plan', target: { row, week } })
        : Promise.resolve();
    },
    retry(taskId: string): Promise<void> {
      return run(taskId, { kind: 'retry' });
    },
    ...(currentPlan && { overviewChanged }),
    suspend,
    close(): void {
      closed = true;
      suspend();
      intents.clear();
    },
  };
}

function waitForPoll(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(finish, 1000);
    signal.addEventListener('abort', finish, { once: true });
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
  });
}
