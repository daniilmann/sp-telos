import { expect, it, vi } from 'vitest';
import { weeklyReasonFromDraft } from '../../src/app/weekly-task-input';
import { createDeferred } from '../fakes/fake-facade';
import { candidate, week } from '../fakes/weekly-plan-overview-fixture';
import {
  fixture,
  key,
  planned,
  taskId,
  withEarlierSubmit,
} from '../fakes/weekly-reason-durability-fixture';

async function afterQueuedDeletion() {
  const f = fixture();
  const session = f.open();
  await session.model.select(planned, 'cancel');
  const firstEdit = session.model.editReason(taskId, session.input(), 'Причина А');
  await f.commit(0);
  await firstEdit;
  const submit = session.model.applyReason(planned, session.input());
  await f.commit(1);
  const cleanup = await f.mutation(2);
  expect(session.onStatus).toHaveBeenLastCalledWith({
    taskId,
    state: 'saved',
    savedAt: candidate.savedAt,
  });
  const original = f.stored();
  expect(original).toMatchObject({ fields: { intent: { reason: 'Причина А' } } });
  cleanup.succeedRequest();
  return { f, session, submit, cleanup, original };
}

it.each(['overview', 'goal'] as const)(
  'commits the newer reason after the queued deletion completes on the %s',
  async (screen) => {
    const { f, session, submit, cleanup, original } = await afterQueuedDeletion();
    const editing = session.model.editReason(taskId, session.input(), 'Причина Б');
    const input = session.input();
    if (screen === 'goal') {
      session.model.suspend();
      session.onStatus.mockClear();
      session.onInput.mockClear();
    }
    expect(f.stored()).toEqual(original);
    cleanup.complete();
    await Promise.race([editing, f.commit(3)]);
    await Promise.all([submit, editing]);
    expect.soft(f.stored()).toMatchObject({
      baseVer: input.expectedToken,
      fields: { input },
    });
    expect((await session.drafts.read(key)).value?.fields.intent).toBeUndefined();
    if (screen === 'goal') {
      expect(session.onStatus).not.toHaveBeenCalled();
      expect(session.onInput).not.toHaveBeenCalled();
    } else {
      expect(session.onStatus).toHaveBeenLastCalledWith({ taskId, state: 'settled' });
    }
  },
);

it('keeps A on abort and writes B using the exact surviving record', async () => {
  const { f, session, submit, cleanup, original } = await afterQueuedDeletion();
  const editing = session.model.editReason(taskId, session.input(), 'Причина Б');
  session.model.suspend();
  cleanup.abort();
  expect(f.stored()).toEqual(original);
  await f.commit(3);
  await Promise.all([editing, submit]);
  expect(f.stored()).toMatchObject({
    fields: { intent: { reason: 'Причина А' }, input: session.input() },
  });
});

it('does not claim an absent key from an aborted deletion', async () => {
  const { f, session, submit, cleanup, original } = await afterQueuedDeletion();
  const other = f.open();
  other.drafts.remove(key);
  session.model.suspend();
  cleanup.abort();
  expect(f.stored()).toEqual(original);
  await f.commit(3);
  await other.drafts.flush();

  await session.model.editReason(taskId, session.input(), 'Причина Б');
  await submit;
  expect(f.db.mutations).toHaveLength(4);
  expect(f.stored()).toBeUndefined();
  expect(session.onInputWrite).toHaveBeenLastCalledWith(taskId, false);
});

it('does not clear a newly opened form when the old deletion completes', async () => {
  const { f, session, submit, cleanup } = await afterQueuedDeletion();
  session.model.suspend();
  await session.model.select(planned, 'unplan');
  const input = session.input();
  session.onStatus.mockClear();
  session.onInput.mockClear();
  cleanup.complete();
  await submit;
  const edit = session.model.editReason(taskId, input, 'Другая причина');
  await Promise.race([edit, f.commit(3)]);
  await edit;
  expect(session.onStatus).not.toHaveBeenCalled();
  expect(session.onInput).toHaveBeenCalledOnce();
  expect(weeklyReasonFromDraft((await session.drafts.read(key)).value)).toEqual(session.input());
});

const backlog = {
  row: { ...planned.row, state: 'backlog', availableActions: ['cancel', 'plan'] },
  week,
} as const;

it.each([false, true])(
  'retires the plan a form saw and then edited (restart: %s)',
  async (restart) => {
    const f = fixture();
    f.currentPlan.mockReturnValue(backlog);
    const first = f.open();
    const held = createDeferred();
    first.readSaveState.mockImplementationOnce(async () => {
      await held.promise;
      return candidate;
    });
    await first.model.select(backlog, 'cancel');
    expect(first.input().reason).toBe('');
    const planning = first.model.plan(backlog.row, backlog.week);
    await f.commit(0);
    await vi.waitFor(() => {
      expect(first.readSaveState).toHaveBeenCalledOnce();
    });
    const original = f.sendIntent.mock.calls[0]![0];
    const edit = first.model.editReason(taskId, first.input(), 'Причина Б');
    await f.commit(1);
    await edit;
    const input = first.input();
    const before = (await first.drafts.read(key)).value!;
    expect(before.fields).toEqual({ intent: original.intent, input });

    let active = first;
    let settling = planning;
    if (restart) {
      first.model.close();
      f.db.restart();
    }
    held.resolve();
    if (restart) {
      await planning;
      active = f.open();
      f.sendIntent.mockResolvedValueOnce({ state: 'unknown' });
      await active.model.retry(taskId);
      expect(f.stored()).toEqual(before);
      expect(active.onStatus).toHaveBeenLastCalledWith({ taskId, state: 'unknown' });
      settling = active.model.retry(taskId);
    }
    await Promise.race([
      settling,
      f.mutation(2).then((cleanup) => {
        cleanup.succeedRequest();
        expect(f.stored()).toEqual(before);
        cleanup.complete();
      }),
    ]);
    await settling;
    expect(f.stored()).toEqual({ ...before, fields: { input } });
    expect(active.onStatus.mock.calls.some(([status]) => status.state === 'saved')).toBe(false);
    expect(f.sendIntent.mock.calls).toEqual(
      restart
        ? [[original], [{ ...original, mode: 'reconcile' }], [{ ...original, mode: 'reconcile' }]]
        : [[original]],
    );
  },
);

it('offers a retry after the conditional put aborts and allows another row to submit', async () => {
  const { f, first, held, submit, original, inputB, before } = await withEarlierSubmit();
  held.resolve();
  const cleanup = await f.mutation(3);
  cleanup.exceedQuota();
  await submit;
  expect(f.stored()).toEqual(before);
  expect.soft(first.onStatus).toHaveBeenLastCalledWith({
    taskId,
    state: 'settled',
    removalFailed: true,
    removalRetryAvailable: true,
  });

  const other = { ...backlog.row, taskId: 'other' };
  f.currentPlan.mockReturnValue({ row: other, week });
  first.readSaveState.mockResolvedValueOnce({ state: 'pending', sync: 'offline' });
  const planning = first.model.plan(other, week);
  await f.commit(4, 'weekly:other');
  await planning;
  expect(f.sendIntent.mock.calls[1]?.[0]).toMatchObject({
    mode: 'submit',
    intent: { taskId: other.taskId, kind: 'plan' },
  });

  const retry = first.model.retry(taskId);
  const removal = await f.mutation(5);
  removal.succeedRequest();
  expect(f.stored()).toEqual(before);
  removal.complete();
  await retry;
  expect(first.readSaveState.mock.calls[0]).toEqual(first.readSaveState.mock.calls[2]);
  expect(f.sendIntent.mock.calls[0]?.[0]).toEqual(original);
  expect(f.sendIntent).toHaveBeenCalledTimes(2);
  expect(f.stored()).toEqual({ ...before, fields: { input: inputB } });
  expect(first.onStatus).toHaveBeenLastCalledWith({ taskId, state: 'settled' });
  expect(first.onStatus.mock.calls.some(([status]) => status.state === 'saved')).toBe(false);
});
