import { expect, vi } from 'vitest';
import { createWeeklyTaskDraft } from '../../src/app/weekly-task-draft';
import { createDraftStore } from '../../src/platform/draft-store';
import type { WeeklyDraftSaveMethod } from '../../src/platform/weekly-task-api';
import { createFakeDraftDatabase } from './fake-draft-database';
import { createDeferred } from './fake-facade';
import { accepted, candidate, week } from './weekly-plan-overview-fixture';

export const taskId = 'target';
export const key = 'weekly:target';
export const token = 'shown-token';
export const planned = {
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
export const cancelled = {
  row: {
    ...planned.row,
    state: 'cancelled',
    lifecycleToken: 'cancelled-token',
    availableActions: ['reopen'],
  },
  week,
} as const;

export const confirm: WeeklyDraftSaveMethod['applyWeeklyTaskSave'] = async (proof, attempt) => {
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

export function fixture() {
  const db = createFakeDraftDatabase();
  const stored = () => db.committedRows('sp-telos-drafts').get(key);
  async function mutation(index: number, draftKey = key) {
    await vi.waitFor(() => {
      expect(db.mutations[index]?.pendingKeys).toEqual([draftKey]);
    });
    return db.mutations[index]!;
  }
  async function commit(index: number, draftKey = key) {
    const tx = await mutation(index, draftKey);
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
    const onInputWrite = vi.fn<NonNullable<Dependencies['onInputWrite']>>();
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
      onInputWrite,
    });
    return {
      drafts,
      model,
      onStatus,
      onInput,
      onInputWrite,
      readSaveState,
      applyWeeklyTaskSave,
      input: () => onInput.mock.lastCall![1]!,
    };
  }
  return { db, stored, mutation, commit, open, currentPlan, sendIntent };
}

export async function withEarlierSubmit(kind: 'cancel' | 'unplan' = 'cancel') {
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
