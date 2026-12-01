import { describe, expect, it, vi } from 'vitest';
import { createDraftStore, type Draft, type DraftStore } from '../../src/platform/draft-store';
import { createFakeDraftDatabase } from './fake-draft-database';

const databaseName = 'sp-telos-drafts';
const key = 'weekly:task-X';
const draftA = { fields: { reason: 'A' }, baseVer: 'v1', at: 100 };
const draftB = { fields: { reason: 'B' }, baseVer: 'v1', at: 101 };
const listed = { keys: [key], failed: false };
const clean = { ok: true };
const failed = { ok: false, reason: 'failed', keys: [key] };
const timeout = { ok: false, reason: 'timeout', keys: [key] };
const put = ['put', key];
const deletion = ['delete', key];

type Inspection =
  | { kind: 'absent' | 'different' }
  | { kind: 'matched'; enqueueDelete: () => boolean };

type WeeklyDraftProbe = (
  signal: AbortSignal,
  inspected: (draft: Inspection) => undefined,
  failed: () => undefined,
) => undefined;

type Request = readonly ['put' | 'delete', IDBValidKey | IDBKeyRange | undefined];

// Record request issuance while the existing fake controls success, abort, and commit.
function traceRequests(transaction: IDBTransaction, requests: Request[]): void {
  const objectStore = transaction.objectStore.bind(transaction);
  vi.spyOn(transaction, 'objectStore').mockImplementation((name) => {
    const store = objectStore(name);
    const write = store.put.bind(store);
    const remove = store.delete.bind(store);
    vi.spyOn(store, 'put').mockImplementation((value: unknown, key) => {
      const request = write(value, key);
      requests.push(['put', key]);
      return request;
    });
    vi.spyOn(store, 'delete').mockImplementation((key) => {
      const request = remove(key);
      requests.push(['delete', key]);
      return request;
    });
    return store;
  });
}

function observeRequests(database: ReturnType<typeof createFakeDraftDatabase>) {
  const requests: Request[] = [];
  const factory: Pick<IDBFactory, 'open'> = {
    open(name, version) {
      const request = database.factory.open(name, version);
      request.addEventListener('success', () => {
        const connection = request.result;
        const transaction = connection.transaction.bind(connection);
        vi.spyOn(connection, 'transaction').mockImplementation((names, mode, options) => {
          const opened = transaction(names, mode, options);
          if (mode === 'readwrite') traceRequests(opened, requests);
          return opened;
        });
      });
      return request;
    },
  };
  return { factory, requests };
}

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

async function seedDraft() {
  const database = createFakeDraftDatabase();
  const { factory, requests } = observeRequests(database);
  const store = createDraftStore(factory);
  function mutation(index: number) {
    const transaction = database.mutations[index];
    expect(transaction).toBeDefined();
    expect(transaction?.pendingKeys).toEqual([key]);
    return transaction!;
  }
  store.write(key, draftA);
  await settle();
  const seed = mutation(0);
  seed.succeedRequest();
  seed.complete();
  await settle();
  expect(requests).toEqual([put]);

  return {
    database,
    store,
    mutation,
    requests,
    stored: () => database.committedRows(databaseName).get(key),
  };
}

async function inspectWeeklyDraft(store: ReturnType<typeof createDraftStore>, expected: Draft) {
  const attempt = new AbortController();
  const guard = new AbortController();
  const probe: WeeklyDraftProbe = await store.prepareWeeklyRemoval(
    key,
    expected,
    () => !attempt.signal.aborted,
    attempt.signal,
  );
  const queued = vi.fn<(result: boolean) => void>();
  const inspected = vi.fn((draft: Inspection): undefined => {
    if (draft.kind === 'matched') {
      queued(draft.enqueueDelete());
      // The guard closes as soon as the delete is queued.
      guard.abort();
    }
    return undefined;
  });
  const storageFailed = vi.fn<() => undefined>(() => undefined);
  probe(guard.signal, inspected, storageFailed);
  await settle();
  return { attempt, inspected, queued, storageFailed };
}

async function queueWeeklyRemoval(scenario: Awaited<ReturnType<typeof seedDraft>>) {
  const result = await inspectWeeklyDraft(scenario.store, structuredClone(draftA));
  expect(result.inspected).toHaveBeenCalledExactlyOnceWith({
    kind: 'matched',
    enqueueDelete: expect.any(Function),
  });
  expect(result.queued).toHaveBeenCalledExactlyOnceWith(true);
  expect(result.storageFailed).not.toHaveBeenCalled();
  expect(scenario.requests).toEqual([put, deletion]);
  return { removing: scenario.mutation(1), attempt: result.attempt };
}

async function expectDraftB(store: DraftStore, failed: boolean): Promise<void> {
  const read = await store.read(key);
  expect(read).toEqual({ value: draftB, failed });
  const reread = await store.read(key);
  expect(reread.value?.fields).toEqual(draftB.fields);
  expect(reread.value?.fields).not.toBe(read.value?.fields);
  expect(await store.list()).toEqual(listed);
}

async function queueAfterRemoval() {
  const scenario = await seedDraft();
  const { removing, attempt } = await queueWeeklyRemoval(scenario);
  const reading = scenario.store.read(key);
  scenario.store.write(key, draftB);
  attempt.abort();
  expect(await reading).toEqual({ value: draftB, failed: false });
  await expectDraftB(scenario.store, false);
  removing.succeedRequest();
  await settle();
  expect(scenario.stored()).toEqual(draftA);
  expect(scenario.requests).toEqual([put, deletion]);
  return { ...scenario, removing };
}

export function registerDraftRemovalScenarios(): void {
  describe('legacy conditional mutations', () => {
    it('keeps removeConfirmed hidden and retries its exact deletion after abort', async () => {
      const { store, mutation, requests, stored } = await seedDraft();
      const removal = store.removeConfirmed(key, draftA, () => true, true);
      expect(removal).toEqual({ state: 'pending' });
      await settle();
      expect(requests).toEqual([put, deletion]);
      expect(await store.read(key)).toEqual({
        value: undefined,
        failed: false,
        confirmedRemoval: removal,
      });
      expect(await store.list()).toEqual({ keys: [], failed: false });
      const removing = mutation(1);
      removing.succeedRequest();
      removing.abort();
      await settle();
      expect(stored()).toEqual(draftA);
      expect(await store.read(key)).toEqual({
        value: undefined,
        failed: true,
        confirmedRemoval: removal,
      });
      expect(await store.list()).toEqual({ keys: [], failed: false });
      expect(requests).toEqual([put, deletion]);
      const retry = store.flush();
      await settle();
      const retryDelete = mutation(2);
      retryDelete.succeedRequest();
      expect(stored()).toEqual(draftA);
      retryDelete.complete();
      await expect(retry).resolves.toEqual(clean);
      expect(requests).toEqual([put, deletion, deletion]);
      expect(stored()).toBeUndefined();
      expect(removal).toEqual({ state: 'removed' });
    });

    it('keeps the markObserved version visible and retries its put after abort', async () => {
      const { store, mutation, requests, stored } = await seedDraft();
      const observed = { ...draftA, baseVer: 'v2' };
      const update = store.markObserved(key, draftA, observed.baseVer, () => true);
      expect(update).toEqual({ state: 'pending' });
      await settle();
      expect(requests).toEqual([put, put]);
      expect(await store.read(key)).toEqual({ value: observed, failed: false });
      expect(await store.list()).toEqual(listed);
      const writing = mutation(1);
      writing.succeedRequest();
      writing.abort();
      await settle();
      expect(stored()).toEqual(draftA);
      expect(await store.read(key)).toEqual({ value: observed, failed: true });
      expect(await store.list()).toEqual(listed);
      expect(requests).toEqual([put, put]);
      const retry = store.flush();
      await settle();
      const retryPut = mutation(2);
      retryPut.succeedRequest();
      expect(stored()).toEqual(draftA);
      retryPut.complete();
      await expect(retry).resolves.toEqual(clean);
      expect(requests).toEqual([put, put, put]);
      expect(stored()).toEqual(observed);
      expect(update).toEqual({ state: 'updated' });
    });
  });

  describe('weekly conditional draft removal', () => {
    it('keeps A visible and consumes its deletion when A aborts without another edit', async () => {
      const scenario = await seedDraft();
      const { store, requests, stored } = scenario;
      const { removing } = await queueWeeklyRemoval(scenario);
      removing.succeedRequest();
      await settle();
      expect(stored()).toEqual(draftA);
      const reading = store.read(key);
      const listing = store.list();
      await settle();
      removing.abort();
      await settle();
      expect.soft(await reading).toEqual({ value: draftA, failed: false });
      expect.soft(await listing).toEqual(listed);
      expect(stored()).toEqual(draftA);
      expect.soft(await store.read(key)).toEqual({ value: draftA, failed: false });
      expect.soft(await store.list()).toEqual(listed);

      const flushed = store.flush();
      await settle();
      expect.soft(requests).toEqual([put, deletion]);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await flushed).toEqual(clean);
      expect(stored()).toEqual(draftA);
    });

    it('keeps a draft with matching fields and base version but a different timestamp', async () => {
      const { store, requests, stored } = await seedDraft();
      const result = await inspectWeeklyDraft(store, { ...draftA, at: draftA.at - 1 });
      expect(result.inspected).toHaveBeenCalledExactlyOnceWith({ kind: 'different' });
      expect(result.queued).not.toHaveBeenCalled();
      expect(result.storageFailed).not.toHaveBeenCalled();
      expect(requests).toEqual([put]);
      expect(stored()).toEqual(draftA);
      expect(await store.flush()).toEqual(clean);
    });

    it.each([
      { row: 'A with an extra own field', value: { ...draftA, extra: true } },
      { row: 'a stored undefined value', value: undefined },
    ])('reports different and preserves $row', async ({ value }) => {
      const database = createFakeDraftDatabase();
      const { factory, requests } = observeRequests(database);
      const store = createDraftStore(factory);

      const absent = await inspectWeeklyDraft(store, draftA);
      expect(absent.inspected).toHaveBeenCalledExactlyOnceWith({ kind: 'absent' });
      expect(absent.storageFailed).not.toHaveBeenCalled();
      expect(requests).toEqual([]);
      expect(await store.list()).toEqual({ keys: [], failed: false });
      expect(database.committedRows(databaseName).has(key)).toBe(false);

      const opening = factory.open(databaseName);
      await settle();
      const seed = opening.result.transaction('drafts', 'readwrite');
      seed.objectStore('drafts').put(value, key);
      await settle();
      const writing = database.mutations[0]!;
      writing.succeedRequest();
      writing.complete();
      opening.result.close();

      const persisted = new Map([[key, value]]);
      expect(requests).toEqual([put]);
      expect(await store.list()).toEqual(listed);
      expect(database.committedRows(databaseName)).toStrictEqual(persisted);

      const result = await inspectWeeklyDraft(store, draftA);
      const removing = database.mutations[1];
      if (removing) {
        removing.succeedRequest();
        removing.complete();
        await settle();
      }

      expect.soft(result.inspected).toHaveBeenCalledExactlyOnceWith({ kind: 'different' });
      expect.soft(result.storageFailed).not.toHaveBeenCalled();
      expect.soft(requests.filter(([kind]) => kind === 'delete')).toEqual([]);
      expect.soft(await store.list()).toEqual(listed);
      expect.soft(database.committedRows(databaseName)).toStrictEqual(persisted);
    });

    it.each(['abort', 'timeout'] as const)(
      'shares one explicit write of B and one deadline after A aborts (%s)',
      async (outcome) => {
        const { store, removing, mutation, requests, stored } = await queueAfterRemoval();
        const early = store.flush();
        const completedEarly = vi.fn();
        void early.then(completedEarly);
        await settle();
        expect(completedEarly).not.toHaveBeenCalled();
        removing.abort();
        await settle();
        expect(completedEarly).toHaveBeenCalledExactlyOnceWith(failed);
        await vi.advanceTimersByTimeAsync(5000);
        await expectDraftB(store, true);
        expect(stored()).toEqual(draftA);
        expect(requests).toEqual([put, deletion]);

        const first = store.flush();
        const firstResult = vi.fn();
        void first.then(firstResult);
        await vi.advanceTimersByTimeAsync(1000);
        const second = store.flush();
        expect(second).toBe(first);
        const secondResult = vi.fn();
        void second.then(secondResult);
        expect(requests).toEqual([put, deletion, put]);
        const writing = mutation(2);
        writing.succeedRequest();
        await settle();
        expect(stored()).toEqual(draftA);
        expect(firstResult).not.toHaveBeenCalled();
        expect(secondResult).not.toHaveBeenCalled();

        if (outcome === 'abort') {
          writing.abort();
          await settle();
          expect(firstResult).toHaveBeenCalledExactlyOnceWith(failed);
          expect(secondResult).toHaveBeenCalledExactlyOnceWith(failed);
          await expectDraftB(store, true);
          expect(stored()).toEqual(draftA);
        } else {
          await vi.advanceTimersByTimeAsync(3999);
          expect(firstResult).not.toHaveBeenCalled();
          expect(secondResult).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(firstResult).toHaveBeenCalledExactlyOnceWith(timeout);
          expect(secondResult).toHaveBeenCalledExactlyOnceWith(timeout);
          expect(writing.finished).toBe(false);
          await expectDraftB(store, true);
          expect(stored()).toEqual(draftA);
          writing.complete();
          await settle();
          expect(stored()).toEqual(draftB);
          await expectDraftB(store, false);
          expect(await store.flush()).toEqual(clean);
        }
        expect(requests).toEqual([put, deletion, put]);
      },
    );

    it('starts B on A commit and retries only B after its separate abort', async () => {
      const { database, store, removing, mutation, requests, stored } = await queueAfterRemoval();
      removing.complete();
      await settle();
      expect(stored()).toBeUndefined();
      expect(requests).toEqual([put, deletion, put]);
      await expectDraftB(store, false);

      const writing = mutation(2);
      writing.succeedRequest();
      expect(stored()).toBeUndefined();
      writing.abort();
      await settle();
      expect(stored()).toBeUndefined();
      expect(requests).toEqual([put, deletion, put]);
      await expectDraftB(store, true);

      const retry = store.flush();
      const finished = vi.fn();
      void retry.then(finished);
      await settle();
      expect(requests).toEqual([put, deletion, put, put]);
      const retryPut = mutation(3);
      retryPut.succeedRequest();
      await settle();
      expect(finished).not.toHaveBeenCalled();
      expect(stored()).toBeUndefined();
      retryPut.complete();
      await expect(retry).resolves.toEqual(clean);
      expect(stored()).toEqual(draftB);
      expect(requests).toEqual([put, deletion, put, put]);
      database.restart();
      await expectDraftB(createDraftStore(database.factory), false);
    });
  });
}
