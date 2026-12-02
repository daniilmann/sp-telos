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

export type WeeklyDraftStatus = { readonly taskId: string } & (
  | { readonly state: 'saved'; readonly savedAt: number }
  | { readonly state: 'unknown'; readonly draftError?: true; readonly checking?: true }
  | { readonly state: 'pending' | 'retry' | 'superseded' | 'changed' | 'waiting' | 'rejected' }
);

type Status = {
  readonly state: Exclude<WeeklyDraftStatus['state'], 'saved'>;
  readonly draftError?: true;
  readonly checking?: true;
};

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
  phase: 'unsent' | 'sent' | 'rejected';
  ref?: AcceptedRef['ref'];
}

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

  async function run(taskId: string, target?: PlanTarget): Promise<void> {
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
      const request = await loadIntent(attempt, target);
      if (!request || !isCurrent()) return;
      if (request.phase === 'unsent') {
        if (!(await submit(request, attempt, target))) return;
        if (!request.ref) status({ state: 'unknown', checking: true });
      }

      if (!request.ref) {
        const reply = await sendIntent({ mode: 'reconcile', intent: request.intent });
        if (!isCurrent()) return;
        if (reply.state === 'unknown') {
          status(reply);
          return;
        }
        request.ref = reply.ref;
        status({ state: 'pending' });
      }
      onAccepted?.();
      await poll(request.draft, request.ref, attempt);
    } catch {
      status({ state: 'unknown' });
    } finally {
      controller.abort();
      if (attempts.get(taskId) === controller) attempts.delete(taskId);
    }
  }

  async function loadIntent({ taskId, isCurrent, status }: Attempt, target?: PlanTarget) {
    const key = weeklyDraftKey(taskId);
    const { failed, value } = await drafts.read(key);
    if (!isCurrent()) return;
    if (failed) {
      status({ state: 'unknown', draftError: true });
      return;
    }
    let request = intents.get(taskId);
    if (value) {
      if (!request || canonicalJson(value) !== canonicalJson(request.draft)) {
        const { intent } = value.fields;
        if (!isPlanIntent(intent, taskId)) {
          status({ state: 'unknown', draftError: true });
          return;
        }
        // After reopening a view, a persisted intent may already have reached the host.
        request = { intent, draft: value, phase: 'sent' };
      }
    } else request = undefined;

    if (
      !request ||
      request.phase === 'rejected' ||
      (request.phase === 'unsent' && target && !sameTarget(request.intent, target))
    ) {
      if (!target || !canPlan(target.row)) {
        status({ state: 'changed' });
        return;
      }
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
      request = { intent, draft, phase: 'unsent' };
    }
    intents.set(taskId, request);
    return request;
  }

  async function submit(
    request: DraftIntent,
    { taskId, status, isCurrent }: Attempt,
    target?: PlanTarget,
  ) {
    const current = currentPlan ? currentPlan(taskId) : target;
    if (!current || !canPlan(current.row)) {
      status({ state: 'waiting' });
      return false;
    }
    if (!sameTarget(request.intent, current)) {
      status({ state: 'changed' });
      return false;
    }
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
    expected: Draft,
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
        else status({ state: 'unknown' });
        return;
      }
      if (reply.state === 'superseded' || reply.state === 'unknown') {
        status({ state: reply.state });
        return;
      }
      if (reply.state === 'failed' || reply.sync !== 'ok' || now() - started >= 20_000) {
        status({ state: 'retry' });
        return;
      }
      await waitForPoll(signal);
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
              expected,
              isCurrent,
              guard,
            );
            return application.probe;
          },
          applySaved(confirmed) {
            if (isCurrent() && !application.applied && confirmed.resultId === ref.resultId) {
              application.applied = true;
              onStatus({ taskId, state: 'saved', savedAt: confirmed.savedAt });
            }
            return undefined;
          },
        });
        if (!application.applied) {
          if (result.state === 'superseded') status({ state: 'superseded' });
          else {
            const draftError = result.state === 'unknown' && result.reason === 'storage';
            status({ state: 'unknown', ...(draftError && { draftError }) });
          }
        }
      } catch {
        if (!application.applied) status({ state: 'unknown' });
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
    for (const controller of active) controller.abort();
  }

  return {
    plan(row: WeeklyActionRow, week: WeeklyWeek): Promise<void> {
      return canPlan(row) ? run(row.taskId, { row, week }) : Promise.resolve();
    },
    retry(taskId: string): Promise<void> {
      return run(taskId);
    },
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
