import { expect, it, vi } from 'vitest';
import { createWeeklyTaskDraft, type WeeklyDraftStatus } from '../../src/app/weekly-task-draft';
import { projectWeeklyTaskOverview } from '../../src/app/weekly-task-overview';
import { createDraftStore } from '../../src/platform/draft-store';
import type {
  WeeklyDraftSaveMethod,
  WeeklyIntentReply,
  WeeklyIntentRequest,
  WeeklyPlanIntent,
  WeeklySaveCandidate,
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

it('continues the same unsent plan after the host confirms its original preconditions', async () => {
  const db = createFakeDraftDatabase();
  const drafts = createDraftStore(db.factory);
  const currentPlan = vi.fn<() => { row: typeof row; week: typeof week } | undefined>();
  const sendIntent = vi.fn<SendIntent>().mockResolvedValue(accepted);
  const onStatus = vi.fn();
  const model = createWeeklyTaskDraft({
    drafts,
    currentPlan,
    sendIntent,
    onStatus,
    readSaveState: vi.fn().mockResolvedValue({ state: 'pending', sync: 'offline' }),
    applyWeeklyTaskSave: vi.fn(),
  });
  const planning = model.plan(row, week);
  await vi.waitFor(() => {
    expect(db.mutations[0]?.pendingKeys).toEqual([key]);
  });
  db.mutations[0]!.succeedRequest();
  db.mutations[0]!.complete();
  await planning;
  const stored = await drafts.read(key);
  expect(sendIntent).not.toHaveBeenCalled();
  expect(onStatus).toHaveBeenLastCalledWith({ taskId: row.taskId, state: 'waiting' });

  currentPlan.mockReturnValue({ row, week });
  await model.plan(row, week);
  expect(sendIntent).toHaveBeenCalledExactlyOnceWith({
    mode: 'submit',
    intent: stored.value?.fields.intent,
  });
  expect(db.mutations).toHaveLength(1);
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
