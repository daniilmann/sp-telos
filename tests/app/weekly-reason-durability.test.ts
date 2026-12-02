import { expect, it, vi } from 'vitest';
import { offersWeeklyAction, createWeeklyTaskDraft } from '../../src/app/weekly-task-draft';
import { weeklyReasonFromDraft } from '../../src/app/weekly-task-input';
import { createDraftStore, type Draft } from '../../src/platform/draft-store';
import type { WeeklyDraftSaveMethod } from '../../src/platform/weekly-task-api';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';
import { createDeferred } from '../fakes/fake-facade';
import { accepted, candidate, week } from '../fakes/weekly-plan-overview-fixture';

const taskId = 'target';
const key = 'weekly:target';
const token = 'shown-token';
const planned = {
  row: {
    taskId,
    source: 'active',
    state: 'planned',
    lifecycleToken: token,
    writeAvailability: { available: true },
    availableActions: ['cancel', 'unplan'],
  },
  week,
} as const;
const cancelled = {
  row: {
    ...planned.row,
    state: 'cancelled',
    lifecycleToken: 'cancelled-token',
    availableActions: ['reopen'],
  },
  week,
} as const;

const confirm: WeeklyDraftSaveMethod['applyWeeklyTaskSave'] = async (proof, attempt) => {
  const guard = new AbortController();
  const probe = await attempt.prepare(guard.signal);
  if (!attempt.isCurrent()) return { state: 'unknown', reason: 'inactive' };
  return new Promise((resolve) => {
    function finish(draft: 'absent' | 'deleteQueued') {
      attempt.applySaved(proof);
      guard.abort();
      resolve({ state: 'saved', draft });
    }
    if (!probe) {
      finish('absent');
      return;
    }
    probe(
      guard.signal,
      (inspection) => {
        if (inspection.kind === 'absent') finish('absent');
        else if (inspection.kind === 'matched' && inspection.enqueueDelete())
          finish('deleteQueued');
        else resolve({ state: 'unknown', reason: 'draftChanged' });
        return undefined;
      },
      () => {
        resolve({ state: 'unknown', reason: 'storage' });
        return undefined;
      },
    );
  });
};

function fixture() {
  const db = createFakeDraftDatabase();
  const stored = () => db.committedRows('sp-telos-drafts').get(key);
  async function mutation(index: number) {
    await vi.waitFor(() => {
      expect(db.mutations[index]?.pendingKeys).toEqual([key]);
    });
    return db.mutations[index]!;
  }
  async function commit(index: number) {
    const tx = await mutation(index);
    tx.succeedRequest();
    tx.complete();
  }
  type Dependencies = Parameters<typeof createWeeklyTaskDraft>[0];
  const sendIntent = vi.fn<Dependencies['sendIntent']>().mockResolvedValue(accepted);
  const currentPlan = vi.fn<NonNullable<Dependencies['currentPlan']>>().mockReturnValue(planned);
  function open() {
    const drafts = createDraftStore(db.factory);
    const onStatus = vi.fn<Dependencies['onStatus']>();
    const onInput = vi.fn<NonNullable<Dependencies['onInput']>>();
    const readSaveState = vi.fn<Dependencies['readSaveState']>().mockResolvedValue(candidate);
    const applyWeeklyTaskSave = vi.fn(confirm);
    const model = createWeeklyTaskDraft({
      drafts,
      currentPlan,
      sendIntent,
      readSaveState,
      applyWeeklyTaskSave,
      onStatus,
      onInput,
    });
    return {
      drafts,
      model,
      onStatus,
      readSaveState,
      applyWeeklyTaskSave,
      input: () => onInput.mock.lastCall![1]!,
    };
  }
  return { db, stored, mutation, commit, open, currentPlan, sendIntent };
}

async function withEarlierSubmit(kind: 'cancel' | 'unplan' = 'cancel') {
  const f = fixture();
  const first = f.open();
  const held = createDeferred();
  first.readSaveState.mockImplementationOnce(async () => {
    await held.promise;
    return candidate;
  });
  await first.model.select(planned, kind);
  const editA = first.model.editReason(taskId, first.input(), 'Причина А');
  await f.commit(0);
  await editA;
  const submit = first.model.applyReason(planned, first.input())!;
  await f.commit(1);
  await vi.waitFor(() => {
    expect(first.readSaveState).toHaveBeenCalledOnce();
  });
  const original = f.sendIntent.mock.calls[0]![0];

  const editB = first.model.editReason(taskId, first.input(), 'Причина Б');
  await f.commit(2);
  await editB;
  const inputB = first.input();
  const before = (await first.drafts.read(key)).value!;
  expect(f.stored()).toEqual(before);
  expect(before.fields).toMatchObject({ intent: original.intent, input: inputB });

  return { f, first, held, submit, original, inputB, before };
}

it.each([
  { restart: false, kind: 'cancel' },
  { restart: true, kind: 'unplan' },
] as const)(
  'finishes $kind for A while keeping B (restart: $restart)',
  async ({ restart, kind }) => {
    const { f, first, held, submit, original, inputB, before } = await withEarlierSubmit(kind);
    let active = first;
    let settlement = submit;
    if (restart) {
      first.model.close();
      f.db.restart();
      held.resolve();
      await submit;
      active = f.open();
      f.sendIntent.mockResolvedValueOnce({ state: 'unknown' });
      await active.model.retry(taskId);
      expect(f.stored()).toEqual(before);
      settlement = active.model.retry(taskId);
    } else {
      held.resolve();
    }
    try {
      const cleanup = await f.mutation(3);
      expect(active.onStatus.mock.calls.some(([status]) => status.state === 'saved')).toBe(false);
      cleanup.succeedRequest();
      expect(f.stored()).toEqual(before);
      cleanup.complete();
      await settlement;
      expect(f.stored()).toEqual({ ...before, fields: { input: inputB } });
      expect(active.onStatus.mock.calls.some(([status]) => status.state === 'saved')).toBe(false);
      expect(offersWeeklyAction(active.onStatus.mock.lastCall?.[0], false)).toBe(true);
      expect(f.sendIntent.mock.calls).toEqual(
        restart
          ? [[original], [{ ...original, mode: 'reconcile' }], [{ ...original, mode: 'reconcile' }]]
          : [[original]],
      );
    } finally {
      held.resolve();
    }

    if (kind === 'cancel') {
      f.currentPlan.mockReturnValue(cancelled);
      active.readSaveState.mockResolvedValue({ state: 'pending', sync: 'offline' });
      const reopen = active.model.select(cancelled, 'reopen');
      await f.commit(4);
      await reopen;
      expect(f.sendIntent.mock.lastCall?.[0]).toMatchObject({
        mode: 'submit',
        intent: { kind: 'reopen', expectedToken: cancelled.row.lifecycleToken },
      });
      expect(weeklyReasonFromDraft((await active.drafts.read(key)).value)).toEqual(inputB);
    }
  },
);

it('keeps the existing exact receipt and deletes A only on completion when the input is unchanged', async () => {
  const f = fixture();
  const session = f.open();
  await session.model.select(planned, 'cancel');
  const edit = session.model.editReason(taskId, session.input(), 'Причина А');
  await f.commit(0);
  await edit;
  const submit = session.model.applyReason(planned, session.input());
  await f.commit(1);
  const cleanup = await f.mutation(2);
  expect(session.onStatus).toHaveBeenLastCalledWith({
    taskId,
    state: 'saved',
    savedAt: candidate.savedAt,
  });
  cleanup.succeedRequest();
  expect(f.stored()).toMatchObject({ fields: { intent: { reason: 'Причина А' } } });
  cleanup.complete();
  await submit;
  expect(f.stored()).toBeUndefined();
});

it('releases the command after supersession while retaining the later reason', async () => {
  const { f, first, held, submit, before, inputB } = await withEarlierSubmit();
  first.applyWeeklyTaskSave.mockResolvedValueOnce({ state: 'superseded' });
  held.resolve();
  await f.commit(3);
  await submit;
  expect(f.stored()).toEqual({ ...before, fields: { input: inputB } });
  expect(first.onStatus).toHaveBeenLastCalledWith({ taskId, state: 'superseded' });
});

it('accepts a further edit while the confirmed intent is being retired', async () => {
  const { f, first, held, submit, inputB } = await withEarlierSubmit();
  held.resolve();
  const cleanup = await f.mutation(3);
  const editing = first.model.editReason(taskId, first.input(), 'Причина В');
  cleanup.succeedRequest();
  cleanup.complete();
  await f.commit(4);
  await Promise.all([submit, editing]);
  expect(f.stored()).toMatchObject({
    fields: { input: { ...inputB, revision: first.input().revision, reason: 'Причина В' } },
    baseVer: inputB.expectedToken,
  });
  expect((await first.drafts.read(key)).value?.fields.intent).toBeUndefined();
  expect(first.onStatus.mock.calls.some(([status]) => status.state === 'saved')).toBe(false);
});

it.each(['removed', 'changed'] as const)(
  'checks the actual record after observing B if the key was %s before the conditional write',
  async (change) => {
    const { f, first, held, submit, before } = await withEarlierSubmit();
    const prepared = createDeferred();
    const inspect = createDeferred();
    first.applyWeeklyTaskSave.mockImplementationOnce((proof, attempt) =>
      confirm(proof, {
        ...attempt,
        async prepare(signal) {
          const probe = await attempt.prepare(signal);
          expect(probe).not.toBeNull();
          prepared.resolve();
          await inspect.promise;
          return probe;
        },
      }),
    );
    held.resolve();
    await prepared.promise;
    const other = createDraftStore(f.db.factory);
    // Same intent and input, different exact record.
    const next = { ...before, at: before.at + 1 };
    if (change === 'removed') other.remove(key);
    else other.write(key, next);
    await f.commit(3);
    inspect.resolve();
    await submit;
    expect(f.db.mutations).toHaveLength(4);
    expect(f.stored()).toEqual(change === 'removed' ? undefined : next);
    expect(first.onStatus.mock.calls.some(([status]) => status.state === 'saved')).toBe(false);
    if (change === 'removed')
      expect(offersWeeklyAction(first.onStatus.mock.lastCall?.[0], false)).toBe(true);
  },
);

it('cancels the staged intent-only write when the attempt is left', async () => {
  const { f, first, held, submit, before, original } = await withEarlierSubmit();
  held.resolve();
  const cleanup = await f.mutation(3);
  cleanup.succeedRequest();
  first.model.suspend();
  await submit;
  expect(cleanup.finished).toBe(true);
  expect(f.stored()).toEqual(before);
  const restored = first.model.retry(taskId);
  await f.commit(4);
  await restored;
  expect(f.stored()).toEqual({ ...before, fields: { input: before.fields.input } });
  expect(f.sendIntent.mock.calls).toEqual([[original]]);
});

const plan: Draft = {
  fields: {
    intent: { version: 1, taskId, kind: 'plan', requestId: 'original', expectedToken: token, week },
  },
  baseVer: token,
  at: 100,
};

it.each(['unseen', 'changed', 'unchanged'] as const)(
  'edits a plan record only if the form opened that exact record (%s)',
  async (state) => {
    const f = fixture();
    const session = f.open();
    if (state === 'unseen') await session.model.select(planned, 'cancel');
    session.drafts.write(key, plan);
    await f.commit(0);
    await session.drafts.flush();
    if (state !== 'unseen') await session.model.select(planned, 'cancel', plan);
    const changed = { ...plan, at: plan.at + 1 };
    if (state === 'changed') {
      session.drafts.write(key, changed);
      await f.commit(1);
      await session.drafts.flush();
    }
    const result = session.model.editReason(taskId, session.input(), 'Новый ввод');
    if (state === 'unchanged') {
      await f.commit(1);
      await result;
      expect(f.stored()).toMatchObject({
        fields: { intent: plan.fields.intent, input: session.input() },
      });
    } else {
      await Promise.race([
        result,
        f.mutation(state === 'changed' ? 2 : 1).then(() => {
          throw new Error('The form tried to replace a different plan record');
        }),
      ]);
      expect(f.stored()).toEqual(state === 'changed' ? changed : plan);
    }
  },
);
