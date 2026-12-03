import { expect, it } from 'vitest';
import {
  candidate,
  key,
  nextWeek,
  openOverview,
  planLabel,
  returnedRow,
  retryLabel,
  row,
} from '../fakes/weekly-plan-overview-fixture';

async function beginReplacementAfterFailedRemoval() {
  const f = openOverview();
  f.readSaveState.mockResolvedValueOnce(candidate);
  f.readSaveState.mockResolvedValueOnce({ state: 'failed', sync: 'ok' });
  await f.publish();
  const original = f.press(f.button(planLabel)!);
  await f.commit(0);
  const removal = await f.mutation(1);
  removal.succeedRequest();
  expect(f.onStatus).toHaveBeenLastCalledWith({
    taskId: row.taskId,
    state: 'saved',
    savedAt: candidate.savedAt,
  });

  await f.publish(returnedRow, nextWeek);
  const replacement = f.press(f.button(planLabel)!);
  removal.abort();
  const write = await f.mutation(2);
  return { f, original, replacement, write };
}

it('keeps the failed removal visible until the replacement draft commits', async () => {
  const { f, original, replacement, write } = await beginReplacementAfterFailedRemoval();
  expect(f.onRemoval).toHaveBeenCalledExactlyOnceWith(row.taskId, 'failed');
  expect(f.onStatus).toHaveBeenLastCalledWith({
    taskId: row.taskId,
    state: 'pending',
    removalFailed: true,
  });
  expect((await f.drafts.read(key)).value?.fields.intent).toEqual(
    f.sendIntent.mock.calls[0]![0].intent,
  );
  write.succeedRequest();
  expect(f.button(retryLabel)).toBeUndefined();
  expect(f.sendIntent).toHaveBeenCalledTimes(1);
  write.complete();
  await Promise.all([original, replacement]);

  expect(f.sendIntent).toHaveBeenCalledTimes(2);
  expect(f.onStatus).toHaveBeenLastCalledWith({ taskId: row.taskId, state: 'retry' });
  expect(f.button(retryLabel)).toBeTypeOf('function');
});

it('reads the replacement draft on return without the suspended removal warning', async () => {
  const { f, original, replacement, write } = await beginReplacementAfterFailedRemoval();
  write.succeedRequest();
  f.model.suspend();
  f.onStatus.mockClear();
  write.complete();
  await Promise.all([original, replacement]);

  expect(f.onStatus).not.toHaveBeenCalled();
  expect(f.onRemoval).toHaveBeenCalledExactlyOnceWith(row.taskId, 'failed');
  expect(f.sendIntent).toHaveBeenCalledTimes(1);

  await f.publish(returnedRow, nextWeek);
  const draft = f.view()?.groups.backlog[0]?.draft;
  expect(draft?.fields.intent).toMatchObject({ expectedToken: returnedRow.lifecycleToken });
  f.sendIntent.mockResolvedValueOnce({ state: 'unknown' });
  await f.model.retry(row.taskId);

  expect(f.sendIntent).toHaveBeenLastCalledWith({
    mode: 'reconcile',
    intent: draft?.fields.intent,
  });
  expect(f.onStatus.mock.calls).toEqual([
    [{ taskId: row.taskId, state: 'pending' }],
    [{ taskId: row.taskId, state: 'unknown' }],
  ]);
  expect(f.button(retryLabel)).toBeTypeOf('function');
});
