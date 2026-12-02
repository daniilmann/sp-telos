import { afterEach, expect, it, vi } from 'vitest';
import type { WeeklyIntentRequest, WeeklyMessageContext } from '../../src/platform/weekly-task-api';
import { createDeferred, createFakeHost, goalWrite, manualPlan } from '../fakes/fake-facade';

const weekly: WeeklyIntentRequest = {
  mode: 'submit',
  intent: {
    version: 1,
    kind: 'plan',
    taskId: 'agenda',
    requestId: 'request',
    expectedToken: 'lifecycle',
    week: {
      startUtc: Date.parse('2026-11-29T21:00:00Z'),
      endUtc: Date.parse('2026-12-06T21:00:00Z'),
      endDate: '2026-12-06',
      zone: 'Europe/Moscow',
    },
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it.each([false, true])('runs the shared tail after a legacy plan (rejected=%s)', async (reject) => {
  const host = createFakeHost();
  vi.stubGlobal('PluginAPI', host.api);
  await import('../../src/plugin');
  await host.ready();

  const marks: string[] = [];
  const started = createDeferred();
  const release = createDeferred();
  host.beforeHandoff.mockImplementationOnce(async () => {
    marks.push('legacy 1');
    started.resolve();
    await release.promise;
    if (reject) throw new Error('Legacy handoff failed');
  });
  const first = host.deliver({ cmd: 'apply', plan: manualPlan(goalWrite(1, 11)) });
  const firstOutcome = first.catch((error: unknown) => error);
  await started.promise;

  const accepted = { state: 'accepted', ref: { opId: 'op', resultId: 'result' } } as const;
  const run = vi.fn(() => {
    marks.push('weekly');
    return Promise.resolve(accepted);
  });
  const runWeeklyIntent = vi.fn<WeeklyMessageContext['runWeeklyIntent']>((_request, enqueue) =>
    enqueue(run),
  );
  const handler = host.api.onMessage.mock.lastCall![0] as (
    message: unknown,
    context: WeeklyMessageContext,
  ) => Promise<unknown>;
  const second = handler(
    { cmd: 'weeklyTaskIntent', ...weekly },
    { isCurrent: () => true, runWeeklyIntent },
  );
  host.beforeHandoff.mockImplementationOnce(() => {
    marks.push('legacy 2');
    return Promise.resolve();
  });
  const third = host.deliver({ cmd: 'apply', plan: manualPlan(goalWrite(2, 12)) });

  try {
    expect(runWeeklyIntent).toHaveBeenCalledExactlyOnceWith(weekly, expect.any(Function));
    expect(marks).toEqual(['legacy 1']);
  } finally {
    release.resolve();
  }
  expect(await firstOutcome).toMatchObject(reject ? expect.any(Error) : { transferred: 1 });
  await expect(second).resolves.toBe(accepted);
  await expect(third).resolves.toMatchObject({ transferred: 1 });
  expect(marks).toEqual(['legacy 1', 'weekly', 'legacy 2']);
});
