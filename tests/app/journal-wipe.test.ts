import { expect, it, vi } from 'vitest';
import { createDraftWipe } from '../../src/app/draft-wipe';
import type { Draft } from '../../src/platform/draft-store';
import { createDeferred } from '../fakes/fake-facade';

const previous = '10000000-0000-4000-8000-000000000001';
const wipe = '10000000-0000-4000-8000-000000000002';
const nextWipe = '10000000-0000-4000-8000-000000000003';
const goalKey = 'annual-goal:00000000-0000-4000-8000-000000000001';
const krKey = 'kr:00000000-0000-4000-8000-000000000002';
const journalKey = 'journal-entry:00000000-0000-4000-8000-000000000003';
const legacyKey = 'journal-entry:00000000-0000-4000-8000-000000000004';
const replacedKey = 'journal-entry:00000000-0000-4000-8000-000000000005';
const newKey = 'journal-entry:00000000-0000-4000-8000-000000000006';

const goal = { fields: { statement: 'Цель' }, baseVer: 'absent', at: 1 };
const kr = {
  fields: { statement: 'Результат' },
  baseVer: 'absent',
  at: 2,
  intentId: '20000000-0000-4000-8000-000000000001',
};
const legacy = { fields: { text: 'Текст дневника' }, baseVer: 'absent', at: 3 };
const journal = { ...legacy, intentId: '20000000-0000-4000-8000-000000000002' };

type Snapshot = {
  readonly handledVer: string | undefined;
  readonly rows: readonly { readonly key: string; readonly draft: Draft }[];
};
type TransactionResult = 'processed' | 'stale';

function fixture(initial: Iterable<readonly [string, Draft]> = []) {
  const rows = new Map(initial);
  let handledVer: string | undefined = previous;

  const ports = {
    readSnapshot: vi.fn(
      (): Promise<Snapshot> =>
        Promise.resolve({
          handledVer,
          rows: [...rows].map(([key, draft]) => ({ key, draft: structuredClone(draft) })),
        }),
    ),
    removeIfCurrent: vi.fn(
      (
        key: string,
        expectedHandledVer: string | undefined,
        matches: (current: Draft) => boolean,
      ): Promise<TransactionResult> => {
        if (handledVer !== expectedHandledVer) return Promise.resolve('stale');
        const current = rows.get(key);
        if (current && matches(structuredClone(current))) rows.delete(key);
        return Promise.resolve('processed');
      },
    ),
    markHandled: vi.fn(
      (ver: string, expectedHandledVer: string | undefined): Promise<TransactionResult> => {
        if (handledVer !== expectedHandledVer) return Promise.resolve('stale');
        handledVer = ver;
        return Promise.resolve('processed');
      },
    ),
    flush: vi.fn(),
  };

  return { ports, rows, handled: () => handledVer, controller: createDraftWipe(ports) };
}

it('asks once for the committed Goal, KR and Journal snapshot, and keeps every row on request', async () => {
  // There are only local drafts. No corresponding live records are needed.
  const initial = new Map<string, Draft>([
    [goalKey, goal],
    [krKey, kr],
    [journalKey, journal],
  ]);
  const { controller, ports, rows, handled } = fixture(initial);
  const readComplete = createDeferred();
  const read = ports.readSnapshot.getMockImplementation()!;
  ports.readSnapshot.mockImplementationOnce(async () => {
    const snapshot = await read();
    await readComplete.promise;
    return snapshot;
  });

  const observing = controller.observe(wipe);
  const sameObservation = controller.observe(wipe);
  await vi.waitFor(() => {
    expect(ports.readSnapshot).toHaveBeenCalledTimes(1);
  });
  expect(controller.view().phase).not.toBe('question');
  expect(ports.flush).not.toHaveBeenCalled();
  expect(ports.removeIfCurrent).not.toHaveBeenCalled();
  expect(ports.markHandled).not.toHaveBeenCalled();
  readComplete.resolve();
  await Promise.all([observing, sameObservation]);

  expect(controller.view()).toEqual({ phase: 'question', ver: wipe, count: 3 });
  await controller.observe(wipe);
  expect(ports.readSnapshot).toHaveBeenCalledTimes(1);
  expect(ports.flush).not.toHaveBeenCalled();
  expect(ports.removeIfCurrent).not.toHaveBeenCalled();
  expect(ports.markHandled).not.toHaveBeenCalled();

  await controller.answer('keep');
  expect(ports.markHandled).toHaveBeenCalledExactlyOnceWith(wipe, previous);
  expect(ports.removeIfCurrent).not.toHaveBeenCalled();
  expect(rows).toEqual(initial);
  expect(handled()).toBe(wipe);

  const reopened = createDraftWipe(ports);
  await reopened.observe(wipe);
  expect(reopened.view().phase).toBe('idle');
  await reopened.observe(nextWipe);
  expect(reopened.view()).toEqual({ phase: 'question', ver: nextWipe, count: 3 });
  expect(ports.markHandled).toHaveBeenCalledTimes(1);
});

it('does not ask or write when the snapshot has no drafts', async () => {
  const { controller, ports } = fixture();

  await controller.observe(wipe);

  expect(controller.view().phase).toBe('idle');
  expect(ports.readSnapshot).toHaveBeenCalledTimes(1);
  expect(ports.flush).not.toHaveBeenCalled();
  expect(ports.removeIfCurrent).not.toHaveBeenCalled();
  expect(ports.markHandled).not.toHaveBeenCalled();
});

it('deletes only matching rows in the shown snapshot and marks after committed removals', async () => {
  const { controller, ports, rows, handled } = fixture([
    [goalKey, goal],
    [krKey, kr],
    [journalKey, journal],
    [legacyKey, legacy],
    [replacedKey, legacy],
  ]);
  await controller.observe(wipe);
  expect(controller.view()).toEqual({ phase: 'question', ver: wipe, count: 5 });

  const firstComplete = createDeferred();
  const restComplete = createDeferred();
  const remove = ports.removeIfCurrent.getMockImplementation()!;
  ports.removeIfCurrent
    .mockImplementationOnce(async (...args) => {
      await firstComplete.promise;
      return remove(...args);
    })
    .mockImplementation(async (...args) => {
      await restComplete.promise;
      return remove(...args);
    });
  const latestJournal = { ...journal, intentId: '20000000-0000-4000-8000-000000000003' };
  const latestLegacy = { ...legacy, at: legacy.at + 1 };
  const replacedLegacy = { ...legacy, intentId: '20000000-0000-4000-8000-000000000004' };
  const newJournal = { ...journal, intentId: '20000000-0000-4000-8000-000000000005' };
  rows.set(krKey, { ...kr, baseVer: previous });
  rows.set(journalKey, latestJournal);
  rows.set(legacyKey, latestLegacy);
  rows.set(replacedKey, replacedLegacy);
  rows.set(newKey, newJournal);

  const answering = controller.answer('delete');
  await vi.waitFor(() => {
    expect(ports.removeIfCurrent).toHaveBeenCalled();
  });
  expect(ports.markHandled).not.toHaveBeenCalled();
  expect(handled()).toBe(previous);
  firstComplete.resolve();
  await vi.waitFor(() => {
    expect(ports.removeIfCurrent.mock.calls.length).toBeGreaterThan(1);
  });
  expect(ports.markHandled).not.toHaveBeenCalled();
  restComplete.resolve();
  await answering;

  const attempted = ports.removeIfCurrent.mock.calls.map(([key]) => key);
  expect(attempted).toHaveLength(5);
  expect(new Set(attempted)).toEqual(new Set([goalKey, krKey, journalKey, legacyKey, replacedKey]));
  expect(rows).toEqual(
    new Map([
      [journalKey, latestJournal],
      [legacyKey, latestLegacy],
      [replacedKey, replacedLegacy],
      [newKey, newJournal],
    ]),
  );
  expect(ports.markHandled).toHaveBeenCalledExactlyOnceWith(wipe, previous);
  expect(handled()).toBe(wipe);
  expect(controller.view().phase).toBe('idle');
});

it('exposes a snapshot read error and offers the question after retry', async () => {
  const { controller, ports, rows, handled } = fixture([[journalKey, journal]]);
  ports.readSnapshot.mockRejectedValueOnce(new Error('Read transaction aborted'));

  await controller.observe(wipe);

  expect(controller.view()).toMatchObject({ phase: 'error', operation: 'read' });
  expect(ports.flush).not.toHaveBeenCalled();
  expect(ports.removeIfCurrent).not.toHaveBeenCalled();
  expect(ports.markHandled).not.toHaveBeenCalled();
  expect(rows.get(journalKey)).toEqual(journal);
  expect(handled()).toBe(previous);

  await controller.retry();
  expect(ports.readSnapshot).toHaveBeenCalledTimes(2);
  expect(controller.view()).toEqual({ phase: 'question', ver: wipe, count: 1 });
});

it('rereads the remaining rows after an aborted removal and lets the owner retry', async () => {
  const { controller, ports, rows, handled } = fixture([
    [goalKey, goal],
    [journalKey, journal],
  ]);
  const remove = ports.removeIfCurrent.getMockImplementation()!;
  ports.removeIfCurrent
    .mockImplementationOnce(remove)
    .mockRejectedValueOnce(new Error('Removal transaction aborted'));

  await controller.observe(wipe);
  await controller.answer('delete');

  expect(controller.view()).toMatchObject({ phase: 'error', operation: 'remove' });
  const [removed, remaining] = ports.removeIfCurrent.mock.calls;
  expect(rows.has(removed![0])).toBe(false);
  expect(rows.has(remaining![0])).toBe(true);
  expect(ports.readSnapshot).toHaveBeenCalledTimes(2);
  expect(ports.markHandled).not.toHaveBeenCalled();
  expect(handled()).toBe(previous);

  await controller.retry();
  expect(controller.view()).toEqual({ phase: 'question', ver: wipe, count: 1 });
  await controller.answer('delete');
  expect(ports.removeIfCurrent.mock.lastCall?.[0]).toBe(remaining![0]);
  expect(ports.removeIfCurrent).toHaveBeenCalledTimes(3);
  expect(rows.size).toBe(0);
  expect(handled()).toBe(wipe);
});

it('keeps the previous handled marker when marking aborts after deletion', async () => {
  const { controller, ports, rows, handled } = fixture([[journalKey, journal]]);
  await controller.observe(wipe);
  rows.set(newKey, legacy);
  ports.markHandled.mockRejectedValueOnce(new Error('Marker transaction aborted'));

  await controller.answer('delete');

  expect(controller.view()).toMatchObject({ phase: 'error', operation: 'mark' });
  expect(rows).toEqual(new Map([[newKey, legacy]]));
  expect(handled()).toBe(previous);
  expect(ports.readSnapshot).toHaveBeenCalledTimes(2);

  const reopened = createDraftWipe(ports);
  await reopened.observe(wipe);
  expect(reopened.view()).toEqual({ phase: 'question', ver: wipe, count: 1 });
  await reopened.answer('keep');
  expect(rows.get(newKey)).toEqual(legacy);
  expect(handled()).toBe(wipe);
  expect(reopened.view().phase).toBe('idle');
});
