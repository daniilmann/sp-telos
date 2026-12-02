import { expect, it, vi } from 'vitest';
import type { WeeklyTarget } from '../../src/app/weekly-task-command';
import { createWeeklyTaskDraft } from '../../src/app/weekly-task-draft';
import { weeklyDraftKey } from '../../src/app/weekly-task-input';
import { createDraftStore } from '../../src/platform/draft-store';
import type {
  WeeklyDraftSaveMethod,
  WeeklyIntentReply,
  WeeklyIntentRequest,
  WeeklyManualIntent,
  WeeklyTaskSaveState,
} from '../../src/platform/weekly-task-api';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';

const taskId = 'weekly-priority-task';
const key = weeklyDraftKey(taskId);
const previous = {
  version: 1,
  kind: 'setPriority',
  taskId,
  requestId: 'original-gesture',
  expectedToken: 'original-lifecycle',
  expectedPriorityToken: 'original-priority',
  priority: 1,
} as const satisfies WeeklyManualIntent;
const current = {
  row: {
    taskId,
    source: 'active',
    state: 'backlog',
    lifecycleToken: 'current-lifecycle',
    priorityToken: 'current-priority',
    writeAvailability: { available: true },
    availableActions: ['setPriority'],
  },
  week: {
    startUtc: Date.parse('2026-11-29T21:00:00Z'),
    endUtc: Date.parse('2026-12-06T21:00:00Z'),
    endDate: '2026-12-07',
    zone: 'Europe/Moscow',
  },
} as const satisfies WeeklyTarget;

it('reconciles the old priority separately, then persists an explicit same-value intent with current tokens', async () => {
  const db = createFakeDraftDatabase();
  const initialStore = createDraftStore(db.factory);
  const previousDraft = { fields: { intent: previous }, baseVer: previous.expectedToken, at: 1 };
  const seed = initialStore.claimWeekly(key, previousDraft);
  const initialWrite = await vi.waitFor(() => {
    const transaction = db.mutations.at(-1);
    if (!transaction) throw new Error('Expected the original draft write');
    return transaction;
  });
  initialWrite.succeedRequest();
  initialWrite.complete();
  expect(await seed).toBe(true);
  db.restart();

  const drafts = createDraftStore(db.factory);
  const ref = { opId: 'current-operation', resultId: 'current-result' };
  let persistedAtSubmit: unknown;
  const sendIntent = vi.fn(async (request: WeeklyIntentRequest): Promise<WeeklyIntentReply> => {
    if (request.mode === 'reconcile') return { state: 'unknown' };
    persistedAtSubmit = (await drafts.read(key)).value?.fields.intent;
    return { state: 'accepted', ref };
  });
  const readSaveState = vi.fn<(reference: typeof ref) => Promise<WeeklyTaskSaveState>>();
  readSaveState.mockResolvedValue({ state: 'unknown', sync: 'ok' });
  const applyWeeklyTaskSave = vi.fn<WeeklyDraftSaveMethod['applyWeeklyTaskSave']>();
  const onStatus = vi.fn();
  const controller = createWeeklyTaskDraft({
    drafts,
    sendIntent,
    readSaveState,
    applyWeeklyTaskSave,
    onStatus,
    currentPlan: () => current,
  });

  await controller.overviewChanged?.();
  expect(sendIntent).not.toHaveBeenCalled();
  await controller.retry(taskId);
  expect(sendIntent.mock.calls).toEqual([[{ mode: 'reconcile', intent: previous }]]);
  expect(onStatus).toHaveBeenLastCalledWith({ taskId, state: 'unknown' });
  expect(await drafts.read(key)).toEqual({ value: previousDraft, failed: false });
  await controller.overviewChanged?.();
  expect(sendIntent).toHaveBeenCalledTimes(1);

  const selected = controller.setPriority(current, 1, current.row.priorityToken);
  const write = await vi.waitFor(() => {
    const transaction = db.mutations.at(-1);
    if (!transaction || transaction === initialWrite)
      throw new Error('Expected the new draft write');
    return transaction;
  });
  expect(sendIntent).toHaveBeenCalledTimes(1);
  write.succeedRequest();
  write.complete();
  await selected;

  const expected = {
    ...previous,
    requestId: expect.stringMatching(/\S/u),
    expectedToken: current.row.lifecycleToken,
    expectedPriorityToken: current.row.priorityToken,
  };
  expect(sendIntent).toHaveBeenCalledTimes(2);
  expect(sendIntent).toHaveBeenNthCalledWith(2, { mode: 'submit', intent: expected });
  expect(sendIntent.mock.calls[1]?.[0].intent.requestId).not.toBe(previous.requestId);
  expect(persistedAtSubmit).toEqual(expected);
  expect(await drafts.read(key)).toMatchObject({ value: { fields: { intent: expected } } });
  expect(readSaveState).toHaveBeenCalledExactlyOnceWith(ref);
  expect(applyWeeklyTaskSave).not.toHaveBeenCalled();
});
