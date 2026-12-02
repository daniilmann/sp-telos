import { expect, test, vi } from 'vitest';
import { projectQuarterSnapshot } from '../../src/app/quarter-review';
import { readMeasurements } from '../../src/app/kr-value-drafts';
import { assistantJcs } from '../../src/core/assistant-kr-format';
import { readProtectedOutcome } from '../../src/core/assistant-kr-outcome';
import {
  captureKrRestorationReference,
  digestKrRestorationReference,
  verifyKrRestoration,
} from '../../src/core/assistant-kr-restoration';
import {
  makeKrSnapshotAnchor,
  matchesKrSnapshotAnchor,
  readKrWorkingReference,
} from '../../src/core/assistant-kr-stock';
import { readProtectedKr } from '../../src/platform/assistant-kr-read';
import {
  decision,
  delta,
  digest,
  fact,
  fixture,
  importOperation,
  krKey,
  now,
  offered,
  operations,
  outcome,
  pair,
  position,
  put,
  scope,
  sha256,
  uuid,
  values,
} from './protected-kr-fixture';

async function project(
  observation: Awaited<ReturnType<typeof fixture>>['observation'],
  registry: Awaited<ReturnType<typeof fixture>>['registry'],
) {
  return readProtectedKr({
    readRegistry: () => Promise.resolve(registry),
    observe: () => Promise.resolve(observation),
  });
}

test('B3 canonical format checks precise keys, Unicode and Ed25519 bytes', async () => {
  expect(assistantJcs({ 2: 2, 10: 1 })).toBe('{"10":1,"2":2}');
  expect(() => assistantJcs('\uD800')).toThrow();
  expect(readProtectedOutcome(outcome.key, outcome.bytes + '\n')).toBeUndefined();
  expect(
    readProtectedOutcome(
      outcome.key,
      outcome.bytes.replace('"status":"applied"', '"modelText":"stray","status":"applied"'),
    ),
  ).toBeUndefined();
  const { observation, registry } = await fixture();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    expect((await project(observation, registry))().measurements).toMatchObject([
      { confirmation: 'applied', value: '13', krKey },
    ]);
  } finally {
    vi.restoreAllMocks();
  }
});

test('head, current links, independent key and originating receipt gate display', async () => {
  const { observation, registry } = await fixture();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    const own = { scope, clientId: pair.clientId, pairs: [pair] };
    const view = await project({ ...observation, own }, registry);
    expect(view().history).toMatchObject([
      { status: 'saved', offered: { value: 12 }, decision: { approvedValue: '13' } },
    ]);
    const foreign = await project(
      { ...observation, own: { ...own, clientId: 'foreign' } },
      registry,
    );
    expect(foreign().history[0]?.status).toBe('applied');
    const missing = await project(
      { ...observation, current: [offered, decision, outcome] },
      registry,
    );
    expect(missing().history[0]?.status).toBe('incomplete');
    expect(missing().measurements).toEqual([]);
    const untrusted = await project(observation, { ...registry, signers: [] });
    expect(untrusted().history[0]?.status).toBe('incomplete');
    clock.mockReturnValue(registry.until);
    expect(view().history).toEqual([]);
  } finally {
    vi.restoreAllMocks();
  }
});

test('pending requires a durable owned pair and a readable current chain', async () => {
  const { observation, registry } = await fixture();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    let current = true;
    const pending = await project(
      {
        ...observation,
        readback: { line: scope, head: 3, operations: operations.slice(0, 3) },
        own: { scope, clientId: pair.clientId, pairs: [pair] },
        isCurrent: () => current,
      },
      registry,
    );
    expect(pending().history[0]?.status).toBe('pending');
    expect(pending().measurements).toEqual([]);
    current = false;
    expect(pending().history).toEqual([]);
  } finally {
    vi.restoreAllMocks();
  }
});

test('an empty admitted genesis requires an independent scope, source, position and stock commitment', async () => {
  const { initial } = await fixture();
  const head = { line: scope, head: 1, operations: [importOperation] };
  expect(await readKrWorkingReference(head, scope, initial, sha256)).toMatchObject({
    rows: [],
    head: 1,
  });
  expect(await readKrWorkingReference(head, scope, undefined, sha256)).toBeUndefined();
  const admittedNonempty = await makeKrSnapshotAnchor(scope, position(1), [offered], sha256);
  expect(admittedNonempty).toBeDefined();
  // Both observed copies omitted the same key. Their agreement cannot replace the expected stock.
  expect(await readKrWorkingReference(head, scope, admittedNonempty, sha256)).toBeUndefined();
  expect(
    await matchesKrSnapshotAnchor(initial, scope, { ...position(1), serverSeq: 2 }, [], sha256),
  ).toBe(false);
  expect(
    await matchesKrSnapshotAnchor(initial, scope, { ...position(1), opId: uuid(88) }, [], sha256),
  ).toBe(false);
  expect(
    await matchesKrSnapshotAnchor(initial, { ...scope, accountId: '43' }, position(1), [], sha256),
  ).toBe(false);
  expect(await matchesKrSnapshotAnchor(initial, scope, position(1), [offered], sha256)).toBe(false);
});

test('confirmed deletion hides the measurement, retains verified history and does not mask a manual fact', async () => {
  const { observation, registry } = await fixture();
  const tombstone = put(fact.key, { v: 2, ver: uuid(90), at: now, deleted: true });
  vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    const deleted = await project(
      {
        ...observation,
        current: [tombstone, decision, outcome, offered],
        readback: { line: scope, head: 6, operations: [...operations, delta(6, tombstone)] },
      },
      registry,
    );
    expect(deleted().history[0]?.status).toBe('deleted');
    expect(deleted().measurements).toEqual([]);
    const falseDelete = await project(
      { ...observation, current: [tombstone, decision, outcome, offered] },
      registry,
    );
    expect(falseDelete().history[0]?.status).toBe('incomplete');
    const manual = {
      ['kr-value:' + uuid(91)]: JSON.stringify({
        v: 2,
        ver: uuid(91),
        at: now,
        kind: 'kr-value',
        value: '7',
        krKey,
      }),
    };
    expect(readMeasurements(krKey, manual, falseDelete()).map(({ value }) => value)).toEqual(['7']);
  } finally {
    vi.restoreAllMocks();
  }
});

test('restoration binds the independently retained stock and replays a proven late wipe', async () => {
  const { initial } = await fixture();
  const sqlDigest = digest('fixture SQL');
  const candidate = {
    sqlDigest,
    line: scope,
    position: position(5),
    operations: Array.from({ length: 5 }, (_, i) => position(i + 1)),
    values,
  };
  const working = { observedHead: position(5), readback: { line: scope, head: 5, operations } };
  const reference = await captureKrRestorationReference(candidate, working, scope, initial, sha256);
  if (!reference) throw new Error('Expected working reference');
  const pointer = { referenceDigest: await digestKrRestorationReference(reference, sha256) };
  const wipe = put('meta:wipe', { v: 2, ver: uuid(98), at: now });
  const tail = {
    observedHead: position(6),
    readback: { line: scope, head: 6, operations: [...operations, delta(6, wipe)] },
  };
  const verified = await verifyKrRestoration(pointer, reference, candidate, tail, sha256);
  expect(verified?.working.wipe?.position.serverSeq).toBe(6);
  expect(verified?.lateWipes).toMatchObject([{ key: wipe.key, position: position(6) }]);
  expect(
    verified?.working.rows.every(
      ({ record, removal }) => !record && removal?.position.serverSeq === 6,
    ),
  ).toBe(true);
  expect(
    await verifyKrRestoration(pointer, reference, { ...candidate, values: [] }, tail, sha256),
  ).toBeUndefined();
  expect(
    await verifyKrRestoration(
      pointer,
      reference,
      { ...candidate, line: { ...scope, accountId: 'other' } },
      tail,
      sha256,
    ),
  ).toBeUndefined();
  expect(
    await verifyKrRestoration(
      pointer,
      reference,
      candidate,
      { ...tail, observedHead: position(7) },
      sha256,
    ),
  ).toBeUndefined();
  expect(
    await verifyKrRestoration(
      pointer,
      reference,
      candidate,
      { ...tail, readback: { ...tail.readback, operations: tail.readback.operations.slice(1) } },
      sha256,
    ),
  ).toBeUndefined();
});

test('refusal and original offered value reach the journal independently of measurements', async () => {
  const { observation, registry } = await fixture();
  const rejected = put(decision.key, {
    v: 2,
    ver: uuid(70),
    at: now,
    kind: 'decision',
    proposalId: uuid(3),
    lineId: scope.lineId,
    offeredVer: uuid(5),
    status: 'rejected',
  });
  const read = await project(
    {
      ...observation,
      current: [rejected, offered],
      readback: {
        line: scope,
        head: 3,
        operations: [importOperation, delta(2, offered), delta(3, rejected)],
      },
    },
    registry,
  );
  expect(read().history).toMatchObject([
    { status: 'rejected', offered: { value: 12 }, decision: { status: 'rejected' } },
  ]);
  expect(read().measurements).toEqual([]);
});

test('quarter and measurement card share the same verified fact while manual rows survive a registry revision', async () => {
  const { observation, registry } = await fixture();
  const goalKey = 'annual-goal:' + uuid(51);
  const objectiveKey = 'objective:' + uuid(52);
  const manualKey = 'kr-value:' + uuid(53);
  const rev = { v: 2, ver: uuid(54), at: now, status: 'active' };
  const entries = {
    [goalKey]: JSON.stringify({ ...rev, kind: 'annual-goal', statement: 'Goal' }),
    [objectiveKey]: JSON.stringify({
      ...rev,
      kind: 'objective',
      annualGoalKey: goalKey,
      statement: 'Objective',
      quarter: '2027-Q1',
    }),
    [krKey]: JSON.stringify({
      ...rev,
      kind: 'kr',
      objectiveKey,
      statement: 'KR',
      baseline: '0',
      target: '10',
      dataSource: 'Owner',
      history: [],
    }),
    [manualKey]: JSON.stringify({
      v: 2,
      ver: uuid(53),
      at: now - 1500,
      kind: 'kr-value',
      krKey,
      value: '7',
    }),
  };
  vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    const view = (await project(observation, registry))();
    expect(readMeasurements(krKey, entries, view).map(({ value }) => value)).toEqual(['7', '13']);
    const state = { kind: 'received' as const, stamp: 1, snapshot: { entries } };
    expect(
      projectQuarterSnapshot(state, '2027-Q1', view).objectives[0]?.keyResults[0]?.facts,
    ).toEqual(readMeasurements(krKey, entries, view));
    const rotated = (await project({ ...observation, registryRevision: 'rotated' }, registry))();
    const quarter = projectQuarterSnapshot(state, '2027-Q1', rotated);
    expect(quarter.protectedIncomplete).toBe(true);
    expect(quarter.objectives[0]?.keyResults[0]?.facts.map(({ value }) => value)).toEqual(['7']);
  } finally {
    vi.restoreAllMocks();
  }
});

test('closed generation checks independent outcome digests and cannot produce a current own receipt', async () => {
  const { observation, registry } = await fixture();
  const own = { scope, clientId: pair.clientId, pairs: [pair] };
  const binding = registry.signers[0];
  if (!binding) throw new Error('Expected fixture binding');
  const closed = {
    ...registry,
    signers: [
      { ...binding, trust: { state: 'closed' as const, outcomeDigests: [digest(outcome.bytes)] } },
    ],
  };
  const result = await project({ ...observation, own }, closed);
  expect(result().history[0]?.status).toBe('applied');
  const unlisted = await project(observation, {
    ...closed,
    signers: [
      { ...binding, trust: { state: 'closed', outcomeDigests: [digest('other outcome')] } },
    ],
  });
  expect(unlisted().history[0]?.status).toBe('incomplete');
});
