import { expect, it, vi } from 'vitest';
import { createWeeklyTaskDraft, type WeeklyDraftStatus } from '../../src/app/weekly-task-draft';
import { projectWeeklyTaskOverview } from '../../src/app/weekly-task-overview';
import { createDraftStore } from '../../src/platform/draft-store';
import type {
  WeeklyActionRow,
  WeeklyDraftSaveMethod,
  WeeklyIntentReply,
  WeeklyIntentRequest,
  WeeklyPlanIntent,
  WeeklySaveCandidate,
  WeeklyWeek,
} from '../../src/platform/weekly-task-api';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';

const row = {
  taskId: 'agenda',
  source: 'active',
  state: 'backlog',
  lifecycleToken: 'lifecycle',
  writeAvailability: { available: true },
  availableActions: ['plan'],
} as const;
const week = {
  startUtc: Date.parse('2026-11-29T21:00:00Z'),
  endUtc: Date.parse('2026-12-06T21:00:00Z'),
  endDate: '2026-12-06',
  zone: 'Europe/Moscow',
};
const key = `weekly:${row.taskId}`;
const accepted = { state: 'accepted', ref: { opId: 'op', resultId: 'result' } } as const;
const candidate: WeeklySaveCandidate = {
  state: 'saved',
  resultId: accepted.ref.resultId,
  savedAt: week.startUtc + 60_000,
  sync: 'ok',
};

type SendIntent = (request: WeeklyIntentRequest<WeeklyPlanIntent>) => Promise<WeeklyIntentReply>;

const applyCandidate: WeeklyDraftSaveMethod['applyWeeklyTaskSave'] = async (polled, attempt) => {
  expect(polled).toBe(candidate);
  const guard = new AbortController();
  const probe = await attempt.prepare(guard.signal);
  return new Promise((resolve, reject) => {
    probe!(
      guard.signal,
      (draft) => {
        if (draft.kind !== 'matched' || !draft.enqueueDelete()) {
          reject(new Error('Expected the original draft and its queued removal.'));
        } else {
          attempt.applySaved(polled);
          guard.abort();
          resolve({ state: 'saved', draft: 'deleteQueued' });
        }
        return undefined;
      },
      () => {
        reject(new Error('Draft inspection failed.'));
        return undefined;
      },
    );
  });
};

type PlanTarget = { readonly row: WeeklyActionRow; readonly week: WeeklyWeek };
type DraftModel = ReturnType<typeof createWeeklyTaskDraft> & {
  overviewChanged?: () => Promise<void>;
};

function waitingPlan() {
  const db = createFakeDraftDatabase();
  const drafts = createDraftStore(db.factory);
  const currentPlan = vi
    .fn<(taskId: string) => PlanTarget | undefined>()
    .mockReturnValue({ row, week });
  const sendIntent = vi.fn<SendIntent>().mockResolvedValue(accepted);
  const onStatus = vi.fn<(status: WeeklyDraftStatus) => void>();
  const model: DraftModel = createWeeklyTaskDraft({
    drafts,
    currentPlan,
    sendIntent,
    onStatus,
    readSaveState: vi.fn().mockResolvedValue({ state: 'pending', sync: 'offline' }),
    applyWeeklyTaskSave: vi.fn(),
  });

  function publish(target: PlanTarget) {
    currentPlan.mockReturnValue(target);
    // This future notification has no effect on the RED baseline.
    return model.overviewChanged?.();
  }

  async function mutation(index: number) {
    await vi.waitFor(() => {
      expect(db.mutations[index]?.pendingKeys).toEqual([key]);
    });
    return db.mutations[index]!;
  }

  async function beginPlanAtBoundary() {
    const planning = model.plan(row, week);
    const write = await mutation(0);
    currentPlan.mockReturnValue(undefined);
    write.succeedRequest();
    expect(sendIntent).not.toHaveBeenCalled();
    return { planning, write };
  }

  async function waitingDraft() {
    const { planning, write } = await beginPlanAtBoundary();
    write.complete();
    await planning;
    expect(sendIntent).not.toHaveBeenCalled();
    expect(onStatus).toHaveBeenLastCalledWith({ taskId: row.taskId, state: 'waiting' });
    const stored = (await drafts.read(key)).value;
    expect(stored?.fields.intent).toMatchObject({
      kind: 'plan',
      taskId: row.taskId,
      expectedToken: row.lifecycleToken,
      week,
    });
    return stored!;
  }

  return { db, drafts, model, sendIntent, publish, mutation, beginPlanAtBoundary, waitingDraft };
}

it('continues the same unsent plan after the host confirms its original preconditions', async () => {
  const f = waitingPlan();
  const stored = await f.waitingDraft();

  await Promise.all([f.publish({ row, week }), f.publish({ row, week })]);

  expect(f.sendIntent).toHaveBeenCalledExactlyOnceWith({
    mode: 'submit',
    intent: stored.fields.intent,
  });
  expect(f.db.mutations).toHaveLength(1);
});

it('uses the first click when the overview becomes ready before the draft commit', async () => {
  const f = waitingPlan();
  const { planning, write } = await f.beginPlanAtBoundary();
  const fresh = [f.publish({ row, week }), f.publish({ row, week })];
  expect(f.sendIntent).not.toHaveBeenCalled();
  write.complete();
  await Promise.all([planning, ...fresh]);

  const stored = (await f.drafts.read(key)).value;
  expect(f.sendIntent).toHaveBeenCalledExactlyOnceWith({
    mode: 'submit',
    intent: stored?.fields.intent,
  });
  expect(f.db.mutations).toHaveLength(1);
});

it.each([
  {
    changed: 'week',
    target: {
      row,
      week: {
        ...week,
        startUtc: week.endUtc,
        endUtc: Date.parse('2026-12-13T21:00:00Z'),
        endDate: '2026-12-13',
      },
    },
  },
  { changed: 'lifecycle', target: { row: { ...row, lifecycleToken: 'changed' }, week } },
])('requires a new click when the $changed changes during the wait', async ({ target }) => {
  const f = waitingPlan();
  const stored = await f.waitingDraft();
  await f.publish(target);
  expect(f.sendIntent).not.toHaveBeenCalled();
  expect(f.db.mutations).toHaveLength(1);

  const replacement = f.model.plan(target.row, target.week);
  const write = await f.mutation(1);
  write.succeedRequest();
  write.complete();
  await replacement;
  expect(f.sendIntent).toHaveBeenCalledTimes(1);
  const request = f.sendIntent.mock.calls[0]![0];
  expect(request).toMatchObject({
    mode: 'submit',
    intent: { taskId: row.taskId, expectedToken: target.row.lifecycleToken, week: target.week },
  });
  expect(stored.fields.intent).not.toMatchObject({ requestId: request.intent.requestId });
});

it('does not resume a waiting plan after leaving the overview', async () => {
  const f = waitingPlan();
  const stored = await f.waitingDraft();
  f.model.suspend();

  await f.publish({ row, week });

  expect(f.sendIntent).not.toHaveBeenCalled();
  expect(f.db.mutations).toHaveLength(1);
  expect((await f.drafts.read(key)).value).toEqual(stored);
});

it('keeps the known cancellation reason and marks a native cancellation without one', () => {
  const reason = { transitionId: 'stopped', reason: 'Changes in scope' };
  const { groups } = projectWeeklyTaskOverview(
    {
      kind: 'weekly',
      active: {
        complete: true,
        tasks: [
          { id: 'legacy', state: 'cancelled' },
          { id: 'weekly', state: 'cancelled', cancellation: reason },
        ],
      },
      archive: { complete: true, tasks: [] },
    },
    { state: { entries: {} }, references: {} },
  );
  expect(groups.cancelled[0]).toMatchObject({ id: 'legacy', cancellationUnknown: true });
  expect(groups.cancelled[1]).toMatchObject({ id: 'weekly', cancellation: reason });
  expect(groups.cancelled[1]).not.toHaveProperty('cancellationUnknown');
});

it.each([
  ['commit', false],
  ['abort', false],
  ['abort', true],
] as const)(
  'reconciles the persisted intent after restart (%s, superseded=%s)',
  async (finish, suspend) => {
    const db = createFakeDraftDatabase();
    const initialDrafts = createDraftStore(db.factory);
    const initialSend = vi.fn<SendIntent>().mockResolvedValue({ state: 'unknown' });
    const initial = createWeeklyTaskDraft({
      drafts: initialDrafts,
      sendIntent: initialSend,
      readSaveState: vi.fn(),
      applyWeeklyTaskSave: vi.fn(),
      onStatus: vi.fn(),
    });
    const planning = initial.plan(row, week);
    await vi.waitFor(() => {
      expect(db.mutations[0]?.pendingKeys).toEqual([key]);
    });
    db.mutations[0]!.succeedRequest();
    db.mutations[0]!.complete();
    await planning;
    const original = initialSend.mock.calls[0]![0].intent;
    expect(initialSend.mock.calls.map(([request]) => request)).toEqual([
      { mode: 'submit', intent: original },
      { mode: 'reconcile', intent: original },
    ]);
    initial.close();

    const drafts = createDraftStore(db.factory);
    const stored = await drafts.read(key);
    const sendIntent = vi.fn<SendIntent>().mockResolvedValue(accepted);
    const readSaveState = vi.fn().mockResolvedValue(candidate);
    const onStatus = vi.fn<(status: WeeklyDraftStatus) => void>();
    const onRemoval = vi.fn();
    const restarted = createWeeklyTaskDraft({
      drafts,
      sendIntent,
      readSaveState,
      applyWeeklyTaskSave: applyCandidate,
      onStatus,
      onRemoval,
    });
    const reconciliation = restarted.retry(row.taskId);
    await vi.waitFor(() => {
      expect(db.mutations[1]?.pendingKeys).toEqual([key]);
    });
    expect(sendIntent).toHaveBeenCalledExactlyOnceWith({ mode: 'reconcile', intent: original });
    expect(readSaveState).toHaveBeenCalledExactlyOnceWith(accepted.ref);
    expect(onStatus).toHaveBeenLastCalledWith({
      taskId: row.taskId,
      state: 'saved',
      savedAt: candidate.savedAt,
    });
    expect(onRemoval).not.toHaveBeenCalled();
    if (suspend) restarted.suspend();

    db.mutations[1]!.succeedRequest();
    if (finish === 'commit') db.mutations[1]!.complete();
    else db.mutations[1]!.abort();
    await reconciliation;
    if (suspend) expect(onRemoval).not.toHaveBeenCalled();
    else
      expect(onRemoval).toHaveBeenCalledExactlyOnceWith(
        row.taskId,
        finish === 'commit' ? 'removed' : 'failed',
      );
    expect((await drafts.read(key)).value).toEqual(finish === 'commit' ? undefined : stored.value);
  },
);
