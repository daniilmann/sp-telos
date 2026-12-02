import { afterEach, assert, beforeEach, expect, test, vi } from 'vitest';
import { readMeasurements } from '../../src/app/kr-value-drafts';
import type { KrProjectionReader } from '../../src/app/protected-kr-refresh';
import { projectQuarterSnapshot } from '../../src/app/quarter-review';
import type { KrProjectionObservation } from '../../src/core/assistant-kr-evidence';
import { incompleteKrProjection } from '../../src/core/assistant-kr-projection';
import { connectAssistantKr } from '../../src/platform/assistant-kr-document';
import {
  connectKrProtection,
  type ProtectedKrReadPort,
} from '../../src/platform/assistant-kr-read';
import {
  reviewChain,
  reviewEntries,
  reviewPeriod,
  reviewWrite,
} from '../fakes/quarter-review-data';
import {
  delta,
  fact,
  fixture,
  krKey,
  now,
  operations,
  pair,
  proposalId,
  put,
  scope,
  uuid,
  values,
} from '../core/protected-kr-fixture';

const own = { scope, clientId: pair.clientId, pairs: [pair] };
const tombstone = put(fact.key, { v: 2, ver: uuid(90), at: now, deleted: true });
const wipe = put('meta:wipe', { v: 2, ver: uuid(98), at: now });
const goal = reviewWrite(
  'annual-goal:' + uuid(51),
  { kind: 'annual-goal', status: 'active', statement: 'Goal' },
  51,
);
const manual = reviewChain(goal.key, 1);
const entries = reviewEntries(goal, manual.objective, manual.kr, manual.fact(53, '7'));
const quarterState = { kind: 'received' as const, stamp: 1, snapshot: { entries } };

async function liveFixture() {
  const { observation, registry } = await fixture();
  let state: KrProjectionObservation = { ...observation, own };
  let revision = 1;
  const listeners = new Set<() => void>();
  const host: ProtectedKrReadPort = {
    readRegistry: () => Promise.resolve(registry),
    observe() {
      const current = state;
      return Promise.resolve({ ...current, isCurrent: () => current === state });
    },
    revision: () => String(revision),
    onRevisionChange(invalidate) {
      listeners.add(invalidate);
      return () => {
        listeners.delete(invalidate);
      };
    },
  };
  return {
    host,
    update(change: Partial<KrProjectionObservation>) {
      state = { ...state, ...change };
      revision++;
      for (const invalidate of listeners) invalidate();
    },
  };
}

beforeEach(() => vi.spyOn(Date, 'now').mockReturnValue(now));
afterEach(() => vi.restoreAllMocks());

test.each([
  ['cursor', { readback: { line: scope, head: 6, operations: [...operations, delta(6)] } }],
  ['scope', { line: { ...scope, accountId: 'different' } }],
  ['keys', { current: values.filter(({ key }) => key !== fact.key) }],
  ['tombstone', { current: values.map((value) => (value.key === fact.key ? tombstone : value)) }],
  ['wipe', { current: [...values, wipe] }],
  ['receipt', { own: { ...own, pairs: [] } }],
  ['registry revision', { registryRevision: 'revoked' }],
] satisfies [string, Partial<KrProjectionObservation>][])(
  'the views and M7 recheck a received observation after a change in %s',
  async (_name, update) => {
    const { host, update: mutate } = await liveFixture();
    let presented: KrProjectionReader | undefined;
    const publishImmediately = vi.fn((invalidate: () => void) => {
      invalidate();
    });
    const controller = connectKrProtection(
      host,
      true,
      (read) => {
        presented = read;
      },
      publishImmediately,
    );
    controller.refresh();
    await vi.waitFor(() => {
      expect(presented?.().history[0]?.status).toBe('saved');
    });
    const delayedRead = presented;
    assert(delayedRead);
    const handle = connectAssistantKr(
      {
        protection: host,
        readOwnerTurn: () => Promise.resolve(undefined),
        readMeasurementSnapshot: () => Promise.resolve(undefined),
        readJournal: () => Promise.resolve(undefined),
        appendJournal: () => Promise.resolve(false),
      },
      () => scope,
    );
    const history = await handle({ operation: 'kr-read-history', scope, proposalId });
    assert(typeof history === 'object' && 'read' in history);
    expect(history.read().history[0]?.status).toBe('saved');
    expect(readMeasurements(krKey, entries, delayedRead()).map(({ value }) => value)).toEqual([
      '7',
      '13',
    ]);
    expect(
      projectQuarterSnapshot(quarterState, reviewPeriod, delayedRead()).objectives[0]?.keyResults[0]
        ?.facts,
    ).toHaveLength(2);

    mutate(update);
    expect(publishImmediately).toHaveBeenCalledTimes(1);
    expect(presented?.()).toBe(incompleteKrProjection);
    expect(history.read()).toBe(incompleteKrProjection);
    expect(readMeasurements(krKey, entries, delayedRead()).map(({ value }) => value)).toEqual([
      '7',
    ]);
    expect(
      projectQuarterSnapshot(
        quarterState,
        reviewPeriod,
        delayedRead(),
      ).objectives[0]?.keyResults[0]?.facts.map(({ value }) => value),
    ).toEqual(['7']);
    controller.close();
  },
);
