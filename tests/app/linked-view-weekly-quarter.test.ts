import { PluginHooks } from '@super-productivity/plugin-api';
import { expect, it, vi } from 'vitest';
import type { WeeklyOverviewRead } from '../../src/app/weekly-task-overview';
import { createDeferred } from '../fakes/fake-facade';
import { at, fixture, goal, openReview, settle } from '../fakes/linked-view';

const end = at + 1000;
function weekly(endUtc: number, title: string): WeeklyOverviewRead {
  return {
    kind: 'weekly',
    week: {
      startUtc: endUtc - 604800000,
      endUtc,
      endDate: '2026-11-18',
      zone: 'Europe/Moscow',
      timeStatus: 'confirmed',
    },
    active: { complete: true, tasks: [{ id: 'one', title, state: 'planned' }] },
    archive: { complete: true, tasks: [] },
  };
}

it('keeps the weekly load source when a later quarter read fails', async () => {
  const pending = createDeferred();
  const read = vi
    .fn<() => Promise<WeeklyOverviewRead>>()
    .mockResolvedValue(weekly(end + 100000, 'Initial'));
  const f = await fixture({ [goal.key]: goal.value }, undefined, undefined, {
    readWeeklyOverview: read,
  });
  await vi.waitFor(() => {
    expect(f.view().weekly?.groups.planned[0]?.title).toBe('Initial');
  });
  read.mockImplementationOnce(async () => {
    await pending.promise;
    return weekly(end + 100000, 'Weekly');
  });
  await f.signal(PluginHooks.DATA_CHANGED);
  const quarter = f.holdRead('rejected');
  await openReview(f);
  pending.resolve();
  await settle();
  quarter.resolve();
  await settle();
  const count = read.mock.calls.length;
  f.click('К списку');
  await settle();
  expect(read).toHaveBeenCalledTimes(count);
  expect(f.view().weekly?.readError).toBeUndefined();
  expect(f.view().weekly?.groups.planned[0]?.title).toBe('Weekly');
});

it('refreshes on return after the week boundary and ignores the earlier response', async () => {
  const pending = createDeferred();
  const read = vi.fn<() => Promise<WeeklyOverviewRead>>().mockResolvedValue(weekly(end, 'Old'));
  const f = await fixture({ [goal.key]: goal.value }, undefined, undefined, {
    readWeeklyOverview: read,
  });
  await vi.waitFor(() => {
    expect(f.view().weekly?.groups.planned[0]?.title).toBe('Old');
  });
  read.mockImplementationOnce(async () => {
    await pending.promise;
    return weekly(end, 'Late');
  });
  await f.signal(PluginHooks.DATA_CHANGED);
  await openReview(f);
  read.mockResolvedValue(weekly(end + 604800000, 'New'));
  await vi.advanceTimersByTimeAsync(1000);
  f.click('К списку');
  await settle();
  expect(f.view().weekly?.groups.planned[0]?.title).toBe('New');
  pending.resolve();
  await settle();
  expect(f.view().weekly?.groups.planned[0]?.title).toBe('New');
});
