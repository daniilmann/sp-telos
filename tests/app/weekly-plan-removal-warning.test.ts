import { expect, it } from 'vitest';
import {
  candidate,
  key,
  nextWeek,
  openOverview,
  planLabel,
  returnedRow,
  row,
} from '../fakes/weekly-plan-overview-fixture';

it('keeps the failed removal visible until the replacement draft commits', async () => {
  const f = openOverview();
  f.readSaveState.mockResolvedValueOnce(candidate);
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
  expect(f.sendIntent).toHaveBeenCalledTimes(1);
  write.complete();
  await Promise.all([original, replacement]);

  expect(f.sendIntent).toHaveBeenCalledTimes(2);
  expect(f.onStatus).toHaveBeenLastCalledWith({ taskId: row.taskId, state: 'retry' });
});
