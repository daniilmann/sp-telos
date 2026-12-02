import { expect, it, vi } from 'vitest';
import type { WeeklyTarget } from '../../src/app/weekly-task-command';
import { createWeeklyTaskDraft, type WeeklyDraftStatus } from '../../src/app/weekly-task-draft';
import { weeklyDraftKey } from '../../src/app/weekly-task-input';
import { createDraftStore } from '../../src/platform/draft-store';
import type {
  AcceptedRef,
  WeeklyDraftSaveMethod,
  WeeklyIntentReply,
  WeeklyIntentRequest,
  WeeklySaveCandidate,
  WeeklyTaskSaveState,
} from '../../src/platform/weekly-task-api';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';

const taskId = 'check-list';
const target = {
  row: {
    taskId,
    source: 'active',
    state: 'backlog',
    lifecycleToken: 'lifecycle',
    priorityToken: 'before',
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

function finishDraftWrites(db: ReturnType<typeof createFakeDraftDatabase>) {
  let processed = 0;
  return async (work: Promise<void> | undefined) => {
    if (!work) throw new Error('Expected a priority attempt');
    let done = false;
    const finished = work.finally(() => {
      done = true;
    });
    await vi.waitFor(
      () => {
        for (const transaction of db.mutations.slice(processed)) {
          expect(transaction.pendingKeys).toEqual([weeklyDraftKey(taskId)]);
          transaction.succeedRequest();
          transaction.complete();
          processed++;
        }
        expect(done).toBe(true);
      },
      { timeout: 4_000 },
    );
    await finished;
  };
}

it('can finish the accepted priority receipt when a separate token read succeeds on retry', async () => {
  const db = createFakeDraftDatabase();
  const drafts = createDraftStore(db.factory);
  const finish = finishDraftWrites(db);
  const ref = { opId: 'original-operation', resultId: 'original-receipt' };
  const candidate: WeeklySaveCandidate = {
    state: 'saved',
    sync: 'ok',
    resultId: ref.resultId,
    savedAt: 1_200,
  };
  const status = vi.fn<(status: WeeklyDraftStatus) => void>();
  const sendIntent = vi.fn<(request: WeeklyIntentRequest) => Promise<WeeklyIntentReply>>(() =>
    Promise.resolve({ state: 'accepted', ref }),
  );
  const readSaveState = vi.fn<(ref: AcceptedRef['ref']) => Promise<WeeklyTaskSaveState>>(() =>
    Promise.resolve(candidate),
  );
  const readPriorityToken = vi
    .fn(() => Promise.resolve('after'))
    .mockRejectedValueOnce(new Error('Temporary overview read failure'));
  const applyWeeklyTaskSave: WeeklyDraftSaveMethod['applyWeeklyTaskSave'] = async (
    saved,
    attempt,
  ) => {
    expect(saved).toEqual(candidate);
    const probe = await attempt.prepare(attempt.signal);
    if (!probe) return { state: 'unknown', reason: 'inactive' };
    return new Promise((resolve) => {
      probe(
        attempt.signal,
        (draft) => {
          if (draft.kind === 'absent' || (draft.kind === 'matched' && draft.enqueueDelete())) {
            attempt.applySaved(saved);
            resolve({ state: 'saved', draft: draft.kind === 'absent' ? 'absent' : 'deleteQueued' });
          } else resolve({ state: 'unknown', reason: 'draftChanged' });
          return undefined;
        },
        () => {
          resolve({ state: 'unknown', reason: 'storage' });
          return undefined;
        },
      );
    });
  };
  const controller = createWeeklyTaskDraft({
    drafts,
    sendIntent,
    readSaveState,
    readPriorityToken,
    applyWeeklyTaskSave,
    onStatus: status,
  });

  await finish(controller.setPriority(target, 2, target.row.priorityToken));
  expect(sendIntent).toHaveBeenCalledExactlyOnceWith({
    mode: 'submit',
    intent: {
      version: 1,
      kind: 'setPriority',
      taskId,
      priority: 2,
      requestId: expect.stringMatching(/\S/u),
      expectedToken: 'lifecycle',
      expectedPriorityToken: 'before',
    },
  });
  expect(status).toHaveBeenCalledWith({ taskId, state: 'pending' });
  expect(readSaveState).toHaveBeenNthCalledWith(1, ref);
  expect(readPriorityToken).toHaveBeenNthCalledWith(1, taskId);
  expect(readSaveState.mock.invocationCallOrder[0]).toBeLessThan(
    readPriorityToken.mock.invocationCallOrder[0]!,
  );
  const saved = { taskId, state: 'saved', savedAt: candidate.savedAt, priorityToken: 'after' };
  if (!status.mock.calls.some(([event]) => event.state === 'saved'))
    await finish(controller.retry(taskId));

  expect(status).toHaveBeenLastCalledWith(saved);
  expect(readPriorityToken.mock.calls.length).toBeGreaterThanOrEqual(2);
  for (const [reference] of readSaveState.mock.calls) expect(reference).toEqual(ref);
  expect(sendIntent).toHaveBeenCalledTimes(1);
  expect(await drafts.read(weeklyDraftKey(taskId))).toEqual({ value: undefined, failed: false });
});
