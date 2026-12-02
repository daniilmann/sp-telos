import { afterEach, assert, beforeEach, expect, it, vi } from 'vitest';
import { createDraftStore } from '../../src/platform/draft-store';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';

const baseVer = '10000000-0000-4000-8000-000000000001';
const goalKey = 'annual-goal:00000000-0000-4000-8000-000000000001';
const first = { fields: { statement: 'Черновик' }, baseVer, at: 1 };

const settleEvents = () => vi.advanceTimersByTimeAsync(0);

function commitNext(database: ReturnType<typeof createFakeDraftDatabase>): void {
  const mutations = database.mutations.filter(({ finished }) => !finished);
  expect(mutations).toHaveLength(1);
  const [transaction] = mutations;
  assert(transaction);
  transaction.succeedRequest();
  transaction.complete();
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('does not acknowledge the wipe when opening the draft database fails', async () => {
  const database = createFakeDraftDatabase();
  const store = createDraftStore(database.factory);
  database.failNextOpen();
  await store.observeEmptyWipe(baseVer, () => true);
  expect(database.mutations).toHaveLength(0);
  expect(await store.readWipeVersion()).toBeUndefined();
});

it('does not replace a marker committed by another connection during the empty observation', async () => {
  const database = createFakeDraftDatabase();
  const observer = createDraftStore(database.factory);
  const writer = createDraftStore(database.factory);
  const newer = 'newer';
  await Promise.all([observer.readWipeVersion(), writer.readWipeVersion()]);
  const observed = observer.observeEmptyWipe(baseVer, () => true);
  // Queue a newer write after the observer starts its read, before its write transaction.
  queueMicrotask(() => {
    writer.writeWipeVersion(newer);
  });
  await settleEvents();
  commitNext(database);
  await observed;
  expect(await observer.readWipeVersion()).toBe(newer);
});

it('abandons empty observations invalidated before the marker request completes', async () => {
  const database = createFakeDraftDatabase();
  const store = createDraftStore(database.factory);
  let current = true;
  const observing = store.observeEmptyWipe(baseVer, () => current);
  await settleEvents();
  const [transaction] = database.mutations;
  expect(transaction?.pendingKeys).toEqual(['meta:last-handled-wipe']);
  current = false;
  assert(transaction);
  transaction.succeedRequest();
  await observing;
  expect(await store.readWipeVersion()).toBeUndefined();
});

it('cannot classify an in-flight local removal as an empty draft store', async () => {
  const database = createFakeDraftDatabase();
  const store = createDraftStore(database.factory);
  store.write(goalKey, first);
  await settleEvents();
  commitNext(database);
  store.remove(goalKey);
  await store.observeEmptyWipe(baseVer, () => true);
  expect(await store.readWipeVersion()).toBeUndefined();
  await settleEvents();
  commitNext(database);
});
