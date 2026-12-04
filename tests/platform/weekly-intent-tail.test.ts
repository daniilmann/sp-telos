import type {
  JournalExecutorApiV1,
  JournalMessageContextV1,
  WeeklyIntentRequest,
  WeeklyMessageContext,
} from '@super-productivity/plugin-api';
import { afterEach, expect, expectTypeOf, it, vi } from 'vitest';
import { createDeferred, createFakeHost, goalWrite, manualPlan } from '../fakes/fake-facade';
import { context, creation, handoff, journalCommand } from '../fakes/journal-executor';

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
const weeklyMessage = { cmd: 'weeklyTaskIntent', ...weekly };
const journalRequest = { ...journalCommand(), requestId: '40000000-0000-4000-8000-000000000003' };

async function startHost(hasWeeklyMessage: boolean) {
  const host = createFakeHost();
  const { onWeeklyMessage, ...ordinaryApi } = host.api;
  const captureJournalWrite = vi.fn<JournalExecutorApiV1['captureJournalWrite']>(
    (_binding, request) => {
      host.receiveSync(request.key, request.value);
      return Promise.resolve({ state: 'committed', transferred: 1 });
    },
  );
  vi.stubGlobal('PluginAPI', {
    ...ordinaryApi,
    ...(hasWeeklyMessage && { onWeeklyMessage }),
    validateJournalProfileBinding: (binding: JournalMessageContextV1['journalBinding']) =>
      Promise.resolve(binding === context.journalBinding),
    captureJournalWrite,
  });
  await import('../../src/plugin');
  await host.ready();
  return { ...host, captureJournalWrite };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('registers separate handlers with their published contexts', async () => {
  const host = await startHost(true);
  expectTypeOf<Parameters<typeof host.deliver>[1]>().toEqualTypeOf<
    JournalMessageContextV1 | undefined
  >();
  expectTypeOf<Parameters<typeof host.deliverWeekly>[1]>().toEqualTypeOf<
    WeeklyMessageContext | undefined
  >();
  expect(host.api.onMessage).toHaveBeenCalledOnce();
  expect(host.api.onWeeklyMessage).toHaveBeenCalledOnce();

  const runWeeklyIntent = vi.fn<WeeklyMessageContext['runWeeklyIntent']>();
  await expect(host.deliver(weeklyMessage)).rejects.toThrow('Некорректная команда плагина.');
  await expect(
    host.deliverWeekly({ cmd: 'compatibility' }, { isCurrent: () => true, runWeeklyIntent }),
  ).rejects.toThrow('Некорректная команда плагина.');
  await expect(host.deliverWeekly(weeklyMessage)).rejects.toThrow('weeklyTaskUnavailable');
  expect(runWeeklyIntent).not.toHaveBeenCalled();
});

it('keeps journal handoff available on a host without weekly registration', async () => {
  const host = await startHost(false);

  await expect(host.deliver(journalRequest, context)).resolves.toEqual(handoff(creation));
  expect(host.captureJournalWrite).toHaveBeenCalledExactlyOnceWith(
    context.journalBinding,
    expect.objectContaining({
      requestId: journalRequest.requestId,
      key: creation.key,
      value: creation.value,
    }),
  );
  expect(host.committed().entries[creation.key]).toBe(creation.value);
});

it.each([false, true])(
  'serializes plans, weekly intents and journal writes (rejected=%s)',
  async (reject) => {
    const host = await startHost(true);

    const marks: string[] = [];
    const started = createDeferred();
    const release = createDeferred();
    host.beforeHandoff.mockImplementationOnce(async () => {
      marks.push('plan');
      started.resolve();
      await release.promise;
      if (reject) throw new Error('Legacy handoff failed');
    });
    const first = host.deliver({ cmd: 'apply', plan: manualPlan(goalWrite(1, 11)) });
    const firstOutcome = first.catch((error: unknown) => error);
    await started.promise;

    const weeklyStarted = createDeferred();
    const releaseWeekly = createDeferred();
    const accepted = { state: 'accepted', ref: { opId: 'op', resultId: 'result' } } as const;
    const run = vi.fn(async () => {
      marks.push('weekly');
      weeklyStarted.resolve();
      await releaseWeekly.promise;
      return accepted;
    });
    const runWeeklyIntent = vi.fn<WeeklyMessageContext['runWeeklyIntent']>((_request, enqueue) =>
      enqueue(run),
    );
    const secondOutcome = host
      .deliverWeekly(weeklyMessage, { isCurrent: () => true, runWeeklyIntent })
      .catch((error: unknown) => error);
    const thirdOutcome = host.deliver(journalRequest, context).catch((error: unknown) => error);

    try {
      expect(runWeeklyIntent).toHaveBeenCalledExactlyOnceWith(weekly, expect.any(Function));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(marks).toEqual(['plan']);
      expect(host.captureJournalWrite).not.toHaveBeenCalled();

      release.resolve();
      expect(await firstOutcome).toMatchObject(reject ? expect.any(Error) : { transferred: 1 });
      await Promise.race([weeklyStarted.promise, secondOutcome]);
      expect(marks).toEqual(['plan', 'weekly']);
      expect(host.captureJournalWrite).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      releaseWeekly.resolve();
    }
    expect(await secondOutcome).toBe(accepted);
    expect(await thirdOutcome).toEqual(handoff(creation));
  },
);
