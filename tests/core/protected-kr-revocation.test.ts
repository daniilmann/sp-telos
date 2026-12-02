import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { KrProjectionObservation } from '../../src/core/assistant-kr-evidence';
import type { KrServerOperation } from '../../src/core/assistant-kr-stock';
import { readProtectedKr } from '../../src/platform/assistant-kr-read';
import {
  delta,
  fact,
  fixture,
  now,
  operations,
  pair,
  position,
  put,
  scope,
  uuid,
  values,
} from './protected-kr-fixture';

const withoutFact = values.filter(({ key }) => key !== fact.key);
const tombstone = put(fact.key, { v: 2, ver: uuid(90), at: now, deleted: true });
const wipe = put('meta:wipe', { v: 2, ver: uuid(98), at: now });
const own = { scope, clientId: pair.clientId, pairs: [pair] };

async function project(observation: KrProjectionObservation) {
  const { registry } = await fixture();
  const read = await readProtectedKr({
    readRegistry: () => Promise.resolve(registry),
    observe: () => Promise.resolve(observation),
  });
  return read();
}

function removeFact(seq: number): KrServerOperation {
  return {
    ...position(seq),
    clientId: pair.clientId,
    kind: 'delta',
    changes: [{ kind: 'delete', key: fact.key }],
  };
}

beforeEach(() => vi.spyOn(Date, 'now').mockReturnValue(now));
afterEach(() => vi.restoreAllMocks());

test('a bare physical delete is distinct from a confirmed versioned tombstone', async () => {
  const { observation } = await fixture();
  const deleted = await project({
    ...observation,
    current: withoutFact,
    readback: { line: scope, head: 6, operations: [...operations, removeFact(6)] },
  });
  expect(deleted.history[0]?.status).toBe('incomplete');
  expect(deleted.measurements).toEqual([]);

  const confirmed = await project({
    ...observation,
    current: withoutFact,
    readback: {
      line: scope,
      head: 7,
      operations: [...operations, delta(6, tombstone), removeFact(7)],
    },
  });
  expect(confirmed.history[0]?.status).toBe('deleted');
  expect(confirmed.history[0]).not.toHaveProperty('fact');
  expect(confirmed.measurements).toEqual([]);
});

test('a late wipe cuts off both histories and protected facts while old records remain physically present', async () => {
  const { observation } = await fixture();
  const current = [...withoutFact, tombstone, wipe];
  const wiped = await project({
    ...observation,
    current,
    own,
    readback: {
      line: scope,
      head: 7,
      operations: [...operations, delta(6, tombstone), delta(7, wipe)],
    },
  });
  expect(wiped.history).toEqual([]);
  expect(wiped.measurements).toEqual([]);
});

test('only an exact durable owned commit can be pending without remote readback', async () => {
  const { observation } = await fixture();
  const { registryRevision, line, current, isCurrent } = observation;
  const local = { registryRevision, line, current, isCurrent };
  const pending = await project({ ...local, own });
  expect(pending.history[0]?.status).toBe('pending');
  expect(pending.measurements).toEqual([]);
  expect(pending.incomplete).toBe(true);
  for (const change of [
    { own: { ...own, pairs: [] } },
    { current: withoutFact, own },
    { current: [...values, wipe], own },
    { current: [...withoutFact, tombstone], own },
    { own: { ...own, pairs: [{ ...pair, factDigest: pair.outcomeDigest }] } },
  ]) {
    expect((await project({ ...local, ...change })).history).toEqual([]);
  }
  expect((await project(local)).history).toEqual([]);
});
