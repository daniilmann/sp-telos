import { expect, it, vi } from 'vitest';
import { weeklyReasonError } from '../../src/app/weekly-task-command';
import { createWeeklyTaskDraft } from '../../src/app/weekly-task-draft';
import { weeklyReasonFromDraft } from '../../src/app/weekly-task-input';
import { createDraftStore } from '../../src/platform/draft-store';
import type { WeeklyDraftSaveMethod } from '../../src/platform/weekly-task-api';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';
import { createDeferred } from '../fakes/fake-facade';
import { accepted, candidate, week } from '../fakes/weekly-plan-overview-fixture';

const planned = {
  row: {
    taskId: 'target',
    source: 'active',
    state: 'planned',
    lifecycleToken: 'shown-token',
    writeAvailability: { available: true },
    availableActions: ['unplan', 'close', 'cancel'],
  },
  week,
} as const;
const key = 'weekly:target';

type Dependencies = Parameters<typeof createWeeklyTaskDraft>[0];

function setup(overrides: Partial<Dependencies> = {}) {
  const db = createFakeDraftDatabase();
  const drafts = createDraftStore(db.factory);
  const onInput = vi.fn<NonNullable<Dependencies['onInput']>>();
  const onStatus = vi.fn<Dependencies['onStatus']>();
  const sendIntent = vi.fn<Dependencies['sendIntent']>().mockResolvedValue(accepted);
  const currentPlan = vi.fn<NonNullable<Dependencies['currentPlan']>>().mockReturnValue(planned);
  const model = createWeeklyTaskDraft({
    drafts,
    onInput,
    onStatus,
    sendIntent,
    currentPlan,
    readSaveState: () => Promise.resolve({ state: 'pending', sync: 'offline' }),
    applyWeeklyTaskSave: () => Promise.resolve({ state: 'unknown', reason: 'proof' }),
    ...overrides,
  });
  async function mutation(index: number, draftKey = key) {
    await vi.waitFor(() => {
      expect(db.mutations[index]?.pendingKeys).toEqual([draftKey]);
    });
    return db.mutations[index]!;
  }
  return {
    drafts,
    model,
    onStatus,
    currentPlan,
    sendIntent,
    mutation,
    input: () => onInput.mock.lastCall![1]!,
  };
}

it('keeps the original reason through a token change before submit and applies the shown revision once', async () => {
  const f = setup();
  await f.model.select(planned, 'unplan');
  const reason = '  Причина «А»\nСрок сдвинулся  ';
  const editing = f.model.editReason(planned.row.taskId, f.input(), reason);
  const write = await f.mutation(0);
  write.succeedRequest();
  write.complete();
  await editing;
  const stored = (await f.drafts.read(key)).value;
  expect(weeklyReasonFromDraft(stored)).toEqual(f.input());
  expect(weeklyReasonFromDraft(stored)).toMatchObject({
    kind: 'unplan',
    reason,
    expectedToken: planned.row.lifecycleToken,
  });
  const previous = f.model.applyReason(planned, f.input());
  const intentWrite = await f.mutation(1);
  const fresh = { ...planned, row: { ...planned.row, lifecycleToken: 'fresh-token' } };
  f.currentPlan.mockReturnValue(fresh);
  await f.model.overviewChanged?.();
  intentWrite.succeedRequest();
  intentWrite.complete();
  await previous;
  expect(f.sendIntent).not.toHaveBeenCalled();
  expect(f.onStatus).toHaveBeenLastCalledWith({ taskId: planned.row.taskId, state: 'changed' });
  expect(weeklyReasonFromDraft((await f.drafts.read(key)).value)?.reason).toBe(reason);
  expect(f.input().expectedToken).toBe(planned.row.lifecycleToken);

  const applying = f.model.applyReason(fresh, f.input());
  const freshWrite = await f.mutation(2);
  freshWrite.succeedRequest();
  expect(f.sendIntent).not.toHaveBeenCalled();
  freshWrite.complete();
  await applying;
  expect(f.sendIntent).toHaveBeenCalledExactlyOnceWith({
    mode: 'submit',
    intent: {
      version: 1,
      taskId: planned.row.taskId,
      kind: 'unplan',
      reason,
      expectedToken: fresh.row.lifecycleToken,
      requestId: expect.stringMatching(/\S/u),
    },
  });
});

it('counts JSON quotes, escapes, and multibyte reason characters at the byte limit', () => {
  const boundary = 'я'.repeat(2046) + '\\';
  expect(weeklyReasonError(boundary)).toBeUndefined();
  expect(weeklyReasonError(boundary + 'x')).toMatch(/4096/u);
  expect(weeklyReasonError(' \n\t ')).toMatch(/причину/u);
});

it('lets another row submit during confirmation and poll before the first deletion commits', async () => {
  const hold = createDeferred();
  const otherRef = { opId: 'other-op', resultId: 'other-result' };
  const readSaveState = vi.fn<Dependencies['readSaveState']>((ref) =>
    Promise.resolve(
      ref.resultId === candidate.resultId ? candidate : { state: 'pending', sync: 'offline' },
    ),
  );
  const applyWeeklyTaskSave = vi.fn<WeeklyDraftSaveMethod['applyWeeklyTaskSave']>(
    async (proof, attempt) => {
      await hold.promise;
      const guard = new AbortController();
      const probe = await attempt.prepare(guard.signal);
      return new Promise((resolve, reject) => {
        probe!(
          guard.signal,
          (draft) => {
            if (draft.kind !== 'matched' || !draft.enqueueDelete()) {
              reject(new Error('Expected to queue the first draft removal'));
            } else {
              attempt.applySaved(proof);
              guard.abort();
              resolve({ state: 'saved', draft: 'deleteQueued' });
            }
            return undefined;
          },
          () => {
            reject(new Error('Draft inspection failed'));
            return undefined;
          },
        );
      });
    },
  );
  const f = setup({ readSaveState, applyWeeklyTaskSave });
  const other = { ...planned, row: { ...planned.row, taskId: 'other' } };
  f.currentPlan.mockImplementation((id) => (id === planned.row.taskId ? planned : other));
  f.sendIntent
    .mockResolvedValueOnce(accepted)
    .mockResolvedValueOnce({ state: 'accepted', ref: otherRef });
  const first = f.model.select(planned, 'close');
  const firstWrite = await f.mutation(0);
  firstWrite.succeedRequest();
  firstWrite.complete();
  await vi.waitFor(() => {
    expect(applyWeeklyTaskSave).toHaveBeenCalledTimes(1);
  });
  const next = f.model.select(other, 'close');
  const nextWrite = await f.mutation(1, 'weekly:other');
  nextWrite.succeedRequest();
  nextWrite.complete();
  await vi.waitFor(() => {
    expect(f.sendIntent).toHaveBeenCalledTimes(2);
  });
  expect(readSaveState.mock.calls).toEqual([[accepted.ref]]);

  hold.resolve();
  const removal = await f.mutation(2);
  await next;
  expect(readSaveState.mock.calls).toEqual([[accepted.ref], [otherRef]]);
  expect(removal.finished).toBe(false);
  removal.succeedRequest();
  removal.complete();
  await first;
});

it('uses the same reason when an input write aborts and the owner explicitly applies it', async () => {
  const f = setup();
  await f.model.select(planned, 'cancel');
  const reason = '  Встречу отменили  ';
  const editing = f.model.editReason(planned.row.taskId, f.input(), reason);
  const write = await f.mutation(0);
  write.abort();
  await editing;
  expect((await f.drafts.read(key)).value).toBeUndefined();
  expect(f.input().reason).toBe(reason);
  expect(f.sendIntent).not.toHaveBeenCalled();

  const applying = f.model.applyReason(planned, f.input());
  const claim = await f.mutation(1);
  claim.succeedRequest();
  expect(f.sendIntent).not.toHaveBeenCalled();
  claim.complete();
  await applying;
  expect(f.sendIntent).toHaveBeenCalledExactlyOnceWith({
    mode: 'submit',
    intent: {
      version: 1,
      kind: 'cancel',
      taskId: planned.row.taskId,
      expectedToken: planned.row.lifecycleToken,
      requestId: expect.stringMatching(/\S/u),
      reason,
    },
  });
});
