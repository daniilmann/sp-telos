import { expect, it, vi } from 'vitest';
import { createDeferred } from '../fakes/fake-facade';
import {
  accepted,
  candidate,
  confirmedWeek,
  key,
  nextWeek,
  openOverview,
  planLabel,
  retryLabel,
  returnedRow,
  row,
  week,
} from '../fakes/weekly-plan-overview-fixture';

const unknown = { state: 'unknown' } as const;

async function beginUncertainPlan(f: ReturnType<typeof openOverview>) {
  await f.publish();
  const planning = f.press(f.button(planLabel)!);
  const write = await f.mutation(0);
  await f.publish(row, { ...confirmedWeek, timeStatus: 'crossesWeekBoundary' });
  write.succeedRequest();
  expect(f.sendIntent).not.toHaveBeenCalled();
  return { planning, write };
}

async function waitWithDraft(f: ReturnType<typeof openOverview>) {
  const { planning, write } = await beginUncertainPlan(f);
  write.complete();
  await planning;
  await f.settle();
  expect(f.sendIntent).not.toHaveBeenCalled();
  expect(f.onStatus).toHaveBeenLastCalledWith({ taskId: row.taskId, state: 'waiting' });
  const stored = (await f.drafts.read(key)).value;
  expect(stored?.fields.intent).toMatchObject({
    kind: 'plan',
    taskId: row.taskId,
    week,
    expectedToken: row.lifecycleToken,
  });
  return stored!;
}

async function commitFreshPlan(
  f: ReturnType<typeof openOverview>,
  index: number,
  previousSubmits: number,
) {
  const write = await vi.waitUntil(() => f.db.mutations[index]).catch(() => undefined);
  if (!write) {
    expect(f.sendIntent, 'submit after the previous attempt was released').toHaveBeenCalledTimes(
      previousSubmits + 1,
    );
    throw new Error('The fresh plan must commit its own draft.');
  }
  expect(write.pendingKeys).toEqual([key]);
  write.succeedRequest();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(f.sendIntent).toHaveBeenCalledTimes(previousSubmits);
  write.complete();
}

it('uses the first Backlog click while the saved draft removal awaits commit', async () => {
  const f = openOverview();
  f.readSaveState.mockResolvedValueOnce(candidate);
  await f.publish();
  const initial = f.press(f.button(planLabel)!);
  await f.commit(0);
  const removal = await f.mutation(1);
  removal.succeedRequest();
  const original = f.sendIntent.mock.calls[0]![0];

  let replacement: Promise<void>;
  try {
    expect(original.mode).toBe('submit');
    expect(f.onStatus).toHaveBeenLastCalledWith({
      taskId: row.taskId,
      state: 'saved',
      savedAt: candidate.savedAt,
    });
    await f.publish(returnedRow, nextWeek);
    await f.settle();
    expect(f.view()?.groups.backlog).toMatchObject([{ id: row.taskId, actionRow: returnedRow }]);
    expect(removal.finished).toBe(false);
    expect(f.onRemoval).not.toHaveBeenCalled();
    const button = f.button(planLabel);
    expect(button).toBeTypeOf('function');
    replacement = f.press(button!);
    expect(f.sendIntent).toHaveBeenCalledTimes(1);
  } finally {
    removal.complete();
  }

  await vi.waitFor(() => {
    expect(f.onRemoval).toHaveBeenCalledExactlyOnceWith(row.taskId, 'removed');
  });
  await commitFreshPlan(f, 2, 1);
  await Promise.all([initial, replacement]);
  expect(f.sendIntent).toHaveBeenCalledTimes(2);
  const fresh = f.sendIntent.mock.calls[1]![0];
  expect(fresh).toMatchObject({
    mode: 'submit',
    intent: {
      taskId: row.taskId,
      expectedToken: returnedRow.lifecycleToken,
      week: { startUtc: nextWeek.startUtc, endUtc: nextWeek.endUtc },
    },
  });
  expect(fresh.intent.requestId).toMatch(/\S/);
  expect(fresh.intent.requestId).not.toBe(original.intent.requestId);
  expect((await f.drafts.read(key)).value?.fields.intent).toEqual(fresh.intent);
});

it('uses the first new-week click while the old resume is reading the draft', async () => {
  const f = openOverview();
  const stored = await waitWithDraft(f);
  const release = createDeferred();
  const readDraft = f.drafts.read.bind(f.drafts);
  const read = vi.spyOn(f.drafts, 'read').mockImplementationOnce(async (draftKey) => {
    const result = await readDraft(draftKey);
    await release.promise;
    return result;
  });

  let replacement: Promise<void>;
  try {
    await f.publish();
    expect(read).toHaveBeenNthCalledWith(1, key);
    expect(f.onStatus).toHaveBeenLastCalledWith({ taskId: row.taskId, state: 'pending' });
    expect(f.sendIntent).not.toHaveBeenCalled();

    await f.publish(row, nextWeek);
    expect(f.view()?.week).toEqual(nextWeek);
    expect(f.onStatus).toHaveBeenLastCalledWith({ taskId: row.taskId, state: 'changed' });
    const button = f.button(planLabel);
    expect(button).toBeTypeOf('function');
    replacement = f.press(button!);
    expect(f.sendIntent).not.toHaveBeenCalled();
  } finally {
    release.resolve();
  }

  await commitFreshPlan(f, 1, 0);
  await Promise.all([replacement, f.settle()]);
  expect(f.sendIntent).toHaveBeenCalledTimes(1);
  const fresh = f.sendIntent.mock.calls[0]![0];
  expect(fresh).toMatchObject({
    mode: 'submit',
    intent: {
      taskId: row.taskId,
      expectedToken: row.lifecycleToken,
      week: { startUtc: nextWeek.startUtc, endUtc: nextWeek.endUtc },
    },
  });
  expect(fresh.intent.requestId).toMatch(/\S/);
  expect(stored.fields.intent).not.toHaveProperty('requestId', fresh.intent.requestId);
  expect((await f.drafts.read(key)).value?.fields.intent).toEqual(fresh.intent);
});

it('offers a new plan from the open Backlog after saved and superseded outcomes', async () => {
  for (const outcome of [candidate, { state: 'superseded', sync: 'ok' }] as const) {
    const f = openOverview();
    f.readSaveState.mockResolvedValueOnce(outcome);
    await f.publish();
    const initial = f.press(f.button(planLabel)!);
    await f.commit(0);
    await vi.waitFor(() => {
      expect(f.sendIntent).toHaveBeenCalledOnce();
    });
    await f.publish({ ...row, state: 'planned', availableActions: [] });
    expect(f.view()?.groups.planned).toMatchObject([{ id: row.taskId }]);
    const outcomeStatus = {
      taskId: row.taskId,
      state: outcome.state,
      ...(outcome.state === 'saved' && { savedAt: outcome.savedAt }),
    };
    if (outcome.state === 'saved') await f.commit(1);
    await initial;
    expect(f.onStatus).toHaveBeenLastCalledWith(outcomeStatus);
    expect(f.readSaveState).toHaveBeenCalledExactlyOnceWith(accepted.ref);
    const original = f.sendIntent.mock.calls[0]![0].intent;

    await f.publish(returnedRow, nextWeek);
    await f.settle();
    expect(f.view()?.groups.backlog).toMatchObject([
      { id: row.taskId, actionRow: returnedRow, lastReturn: { endDate: week.endDate } },
    ]);
    expect(f.sendIntent).toHaveBeenCalledTimes(1);
    const freshPlan = f.button(planLabel);
    expect.soft(freshPlan, `available Backlog plan after ${outcome.state}`).toBeTypeOf('function');
    if (!freshPlan) continue;

    const nextAccepted = {
      state: 'accepted',
      ref: { opId: 'next-op', resultId: 'next-result' },
    } as const;
    f.sendIntent.mockResolvedValueOnce(nextAccepted);
    f.readSaveState.mockResolvedValueOnce({ state: 'failed', sync: 'ok' });
    const next = f.press(freshPlan);
    await f.commit(outcome.state === 'saved' ? 2 : 1);
    await next;
    const newIntent = f.sendIntent.mock.calls[1]![0].intent;
    expect(newIntent.requestId).toMatch(/\S/);
    expect(newIntent.requestId).not.toBe(original.requestId);
    expect(newIntent.expectedToken).toBe(returnedRow.lifecycleToken);
    expect(newIntent.week.startUtc).toBe(nextWeek.startUtc);
    expect(f.sendIntent.mock.calls).toEqual([
      [{ mode: 'submit', intent: original }],
      [{ mode: 'submit', intent: newIntent }],
    ]);
    expect(f.readSaveState.mock.calls).toEqual([[accepted.ref], [nextAccepted.ref]]);
    expect(f.onStatus.mock.calls.filter(([status]) => status.state === outcome.state)).toEqual([
      [outcomeStatus],
    ]);
    expect(f.onStatus).toHaveBeenLastCalledWith({ taskId: row.taskId, state: 'retry' });
  }
});

it('offers a separate fresh plan after cold reconciliation returns unknown', async () => {
  const initial = openOverview();
  const stored = await waitWithDraft(initial);
  initial.model.close();
  initial.db.restart();
  const f = openOverview(initial.db);
  await f.publish();
  await f.settle();
  expect(f.sendIntent).not.toHaveBeenCalled();
  expect(f.button(planLabel)).toBeUndefined();

  const reply = createDeferred();
  f.sendIntent.mockImplementationOnce(async () => {
    await reply.promise;
    return unknown;
  });
  const reconcile = f.press(f.button(retryLabel)!);
  try {
    await vi.waitFor(() => {
      expect(f.sendIntent).toHaveBeenCalledExactlyOnceWith({
        mode: 'reconcile',
        intent: stored.fields.intent,
      });
    });
    expect(f.button(planLabel)).toBeUndefined();
  } finally {
    reply.resolve();
    await reconcile;
  }
  await f.publish(row, { ...confirmedWeek, timeStatus: 'crossesWeekBoundary' });
  await f.settle();
  expect(f.button(planLabel)).toBeUndefined();
  await f.publish();
  await f.settle();
  expect(f.onStatus).toHaveBeenLastCalledWith({ taskId: row.taskId, state: 'unknown' });
  expect(f.sendIntent).toHaveBeenCalledTimes(1);
  expect(f.claim).not.toHaveBeenCalled();
  expect(f.db.mutations).toHaveLength(1);
  expect((await f.drafts.read(key)).value).toEqual(stored);
  expect(f.button(retryLabel)).toBeTypeOf('function');

  const freshPlan = f.button(planLabel);
  expect(freshPlan, 'fresh plan alongside retry of the old request').toBeTypeOf('function');
  const planning = f.press(freshPlan!);
  const write = await f.mutation(1);
  write.succeedRequest();
  expect(f.sendIntent).toHaveBeenCalledTimes(1);
  write.complete();
  await planning;
  const newIntent = f.sendIntent.mock.calls[1]![0].intent;
  const replacement = (await f.drafts.read(key)).value;
  expect(newIntent).toMatchObject({ taskId: row.taskId, expectedToken: row.lifecycleToken, week });
  expect(newIntent.requestId).toMatch(/\S/);
  expect(stored.fields.intent).not.toMatchObject({ requestId: newIntent.requestId });
  expect(replacement?.fields.intent).toEqual(newIntent);
  expect(f.claim).toHaveBeenCalledExactlyOnceWith(key, replacement, stored);
  expect(f.sendIntent.mock.calls).toEqual([
    [{ mode: 'reconcile', intent: stored.fields.intent }],
    [{ mode: 'submit', intent: newIntent }],
  ]);
});

it('retries the delivered request after reopening without a fresh choice', async () => {
  const initial = openOverview();
  initial.sendIntent.mockResolvedValue(unknown);
  await initial.publish();
  const planning = initial.press(initial.button(planLabel)!);
  await initial.commit(0);
  await planning;
  const original = initial.sendIntent.mock.calls[0]![0].intent;
  const stored = (await initial.drafts.read(key)).value;
  expect(initial.sendIntent.mock.calls).toEqual([
    [{ mode: 'submit', intent: original }],
    [{ mode: 'reconcile', intent: original }],
  ]);
  initial.model.close();
  initial.db.restart();

  const f = openOverview(initial.db);
  f.sendIntent.mockResolvedValue(unknown);
  await f.publish();
  await f.settle();
  expect(f.sendIntent).not.toHaveBeenCalled();
  await f.press(f.button(retryLabel)!);
  await f.publish();
  await f.settle();
  await f.press(f.button(retryLabel)!);

  expect(f.sendIntent.mock.calls).toEqual([
    [{ mode: 'reconcile', intent: original }],
    [{ mode: 'reconcile', intent: original }],
  ]);
  expect(f.claim).not.toHaveBeenCalled();
  expect(f.db.mutations).toHaveLength(1);
  expect((await f.drafts.read(key)).value).toEqual(stored);
});
