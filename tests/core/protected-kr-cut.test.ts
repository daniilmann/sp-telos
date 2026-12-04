import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, expect, test } from 'vitest';
import {
  captureKrRestorationReference,
  digestKrRestorationReference,
  verifyKrRestoration,
} from '../../src/core/assistant-kr-restoration';
import { compareCodeUnits } from '../../src/core/assistant-kr-format';
import { krActiveStock, type KrServerOperation } from '../../src/core/assistant-kr-stock';
import {
  delta,
  digest,
  fact,
  fixture,
  now,
  operations,
  position,
  put,
  scope,
  sha256,
  uuid,
  values,
} from './protected-kr-fixture';

const wipe = put('meta:wipe', { v: 2, ver: uuid(98), at: now });
const tombstone = put(fact.key, { v: 2, ver: uuid(90), at: now, deleted: true });
const sequence = [...operations, delta(6, wipe), delta(7, tombstone)];

function readTail(stream: readonly KrServerOperation[], observed = stream.length) {
  return {
    observedHead: position(observed),
    readback: { line: scope, head: stream.length, operations: stream },
  };
}

function readIsolatedSql(sql: string, lastSeq: number, stock: typeof values) {
  return {
    sqlDigest: digest(sql),
    line: scope,
    position: position(lastSeq),
    values: stock,
    operations: Array.from({ length: lastSeq }, (_, i) => position(i + 1)),
  };
}

test('retains the independent working head when a wipe lands after the SQL capture', async () => {
  const { initial } = await fixture();
  const candidate = readIsolatedSql('synthetic SQL before wipe', 5, values);
  const live = readTail(sequence.slice(0, 6));
  const reference = await captureKrRestorationReference(candidate, live, scope, initial, sha256);
  assert(reference);
  expect(reference.cut.source).toEqual(position(5));
  expect(reference.observedHead).toEqual(position(6));
  expect(reference.working.operations.slice(5)).toMatchObject([
    {
      ...position(6),
      changes: [
        {
          record: {
            key: wipe.key,
            ver: uuid(98),
            valueDigest: digest(wipe.bytes),
            wrapperDigest: wipe.wrapperDigest,
          },
        },
      ],
    },
  ]);

  const truncated = readTail(operations);
  expect(
    await captureKrRestorationReference(
      candidate,
      { ...truncated, observedHead: live.observedHead },
      scope,
      initial,
      sha256,
    ),
  ).toBeUndefined();
  const cutOnly = await captureKrRestorationReference(candidate, truncated, scope, initial, sha256);
  assert(cutOnly);
  const pointer = { referenceDigest: await digestKrRestorationReference(reference, sha256) };
  expect(await verifyKrRestoration(pointer, cutOnly, candidate, truncated, sha256)).toBeUndefined();
  expect(
    await verifyKrRestoration(pointer, reference, candidate, truncated, sha256),
  ).toBeUndefined();

  const directory = await mkdtemp(join(tmpdir(), 'telos-kr-cut-'));
  const referenceFile = join(directory, 'protected-reference.json');
  let independentlyReloaded: typeof reference;
  try {
    await writeFile(referenceFile, JSON.stringify(reference));
    independentlyReloaded = JSON.parse(await readFile(referenceFile, 'utf8')) as typeof reference;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  const restored = await verifyKrRestoration(
    pointer,
    independentlyReloaded,
    candidate,
    live,
    sha256,
  );
  assert(restored);
  expect(restored.lateWipes).toMatchObject([{ key: wipe.key, position: position(6) }]);
  expect(krActiveStock(restored.working).map(({ key }) => key)).toEqual([wipe.key]);
  expect(restored.working.physical.map(({ key }) => key)).toEqual(
    [...values.map(({ key }) => key), wipe.key].sort(compareCodeUnits),
  );
  expect(restored.working.rows.every(({ record }) => record === undefined)).toBe(true);
});

test('a normal intervening operation is retained even when the protected stock is unchanged', async () => {
  const { initial } = await fixture();
  const candidate = readIsolatedSql('synthetic SQL before unrelated operation', 5, values);
  const updated = [...operations, delta(6)];
  const live = readTail(updated);
  const reference = await captureKrRestorationReference(candidate, live, scope, initial, sha256);
  assert(reference);
  expect(reference.cut.source).toEqual(position(5));
  expect(reference.working.operations.slice(5)).toMatchObject([{ ...position(6), changes: [] }]);
  const pointer = { referenceDigest: await digestKrRestorationReference(reference, sha256) };
  expect(await verifyKrRestoration(pointer, reference, candidate, live, sha256)).toBeDefined();
  expect(
    await verifyKrRestoration(pointer, reference, candidate, readTail(operations), sha256),
  ).toBeUndefined();
});

test('SQL captured after wipe binds stale physical rows, archived operations and later tombstones', async () => {
  const { initial } = await fixture();
  const candidate = readIsolatedSql('synthetic SQL with pre-wipe rows', 6, [...values, wipe]);
  const live = readTail(sequence);
  const reference = await captureKrRestorationReference(candidate, live, scope, initial, sha256);
  assert(reference);
  const pointer = { referenceDigest: await digestKrRestorationReference(reference, sha256) };
  const restored = await verifyKrRestoration(pointer, reference, candidate, live, sha256);
  assert(restored);
  expect(restored.lateWipes).toEqual([]);
  expect(restored.working.physical.find(({ key }) => key === fact.key)).toMatchObject({
    kind: 'tombstone',
    ver: uuid(90),
  });
  expect(restored.working.rows.find(({ key }) => key === fact.key)).not.toHaveProperty(
    'removal.confirmed',
  );
  expect(
    await verifyKrRestoration(pointer, reference, { ...candidate, values: [wipe] }, live, sha256),
  ).toBeUndefined();
  const missingArchivedOperation = candidate.operations.filter(({ serverSeq }) => serverSeq !== 3);
  expect(
    await verifyKrRestoration(
      pointer,
      reference,
      { ...candidate, operations: missingArchivedOperation },
      live,
      sha256,
    ),
  ).toBeUndefined();

  const replaced = [
    ...sequence.slice(0, 6),
    delta(7, put(fact.key, { v: 2, ver: uuid(91), at: now, deleted: true })),
  ];
  expect(
    await verifyKrRestoration(pointer, reference, candidate, readTail(replaced), sha256),
  ).toBeUndefined();
});
