import { assert, expect, test } from 'vitest';
import { assistantJcs, compareCodeUnits } from '../../src/core/assistant-kr-format';
import {
  captureKrArchivedRestorationReference,
  captureKrRestorationReference,
  digestKrRestorationReference,
  verifyKrArchivedRestoration,
  verifyKrRestoration,
  type KrArchivedRestorationTail,
} from '../../src/core/assistant-kr-restoration';
import {
  anchorKrCleanGenesis,
  krActiveStock,
  makeKrSnapshotAnchor,
  type KrConfirmedOperation,
  type KrStockRecord,
  type KrStockValue,
} from '../../src/core/assistant-kr-stock';
import {
  delta,
  digest,
  fact,
  importOperation,
  now,
  position,
  put,
  scope,
  sha256,
  uuid,
  values,
} from './protected-kr-fixture';

const wipe = put('meta:wipe', { v: 2, ver: uuid(98), at: now });
const tombstone = put(fact.key, { v: 2, ver: uuid(90), at: now, deleted: true });

function archivedRecord(
  { key, bytes, wrapperDigest }: KrStockValue,
  ver: number,
  kind: KrStockRecord['kind'] = 'value',
): KrStockRecord {
  return { key, ver: uuid(ver), valueDigest: digest(bytes), wrapperDigest, kind };
}

function readSqlRow(op: { readonly id: string; readonly payload: string }, serverSeq: number) {
  return { serverSeq, opId: op.id, wireDigest: digest(assistantJcs(op)) };
}

async function setup() {
  const versions = [5, 4, 4, 4];
  const descriptors = values.map((value, i) => archivedRecord(value, versions[i]!));
  const wipeRecord = archivedRecord(wipe, 98, 'wipe');
  const removed = archivedRecord(tombstone, 90, 'tombstone');
  const rows = [undefined, ...descriptors, wipeRecord, removed, undefined].map((record, i) => {
    const { serverSeq, opId } = position(i + 1);
    const wire = { id: opId, payload: 'synthetic ciphertext ' + String(serverSeq) };
    return {
      position: readSqlRow(wire, serverSeq),
      clientId: 'fixture-client',
      changes: record ? ([{ kind: 'put', record }] as const) : [],
      wire: assistantJcs(wire),
    };
  });

  // Like the B1 adapter: preserve the position and the order of effects; omit wire from replay.
  const operations = rows.map(
    ({ position, clientId, changes }): KrConfirmedOperation =>
      position.serverSeq === 1
        ? { ...position, kind: 'initial-import' }
        : { ...position, kind: 'delta', clientId, changes },
  );
  const initial = await anchorKrCleanGenesis(scope, rows[0]!.position, sha256);
  assert(initial);
  const observedHead = rows.at(-1)!.position;
  const byKey = (a: KrStockRecord, b: KrStockRecord) => compareCodeUnits(a.key, b.key);
  const archive: KrArchivedRestorationTail = {
    line: scope,
    observedHead,
    operations,
    physical: [...descriptors.filter(({ key }) => key !== fact.key), wipeRecord, removed].sort(
      byKey,
    ),
  };
  const old = [
    importOperation,
    ...values.map((value, i) => delta(i + 2, value)),
    delta(6, wipe),
    delta(7, tombstone),
    delta(8),
  ];
  const readback = {
    observedHead,
    readback: {
      line: scope,
      head: old.length,
      operations: old.map((operation, i) => ({ ...operation, ...rows[i]!.position })),
    },
  };
  const sqlAt = (cut: number) => {
    const sqlRows = rows.slice(0, cut).map(({ wire, position: { serverSeq } }) => {
      const observed = JSON.parse(wire) as { id: string; payload: string };
      return readSqlRow(observed, serverSeq);
    });
    return {
      line: scope,
      sqlDigest: digest('synthetic SQL ' + String(cut)),
      position: sqlRows.at(-1)!,
      operations: sqlRows,
    };
  };
  return { initial, archive, readback, sqlAt };
}

test.each([5, 6])('archive and byte readbacks agree at SQL position %i', async (head) => {
  const { initial, archive, readback, sqlAt } = await setup();
  const sql = sqlAt(head);
  const candidate = { ...sql, values: head === 5 ? values : [...values, wipe] };
  const reference = await captureKrRestorationReference(sql, readback, scope, initial, sha256);
  const archived = await captureKrArchivedRestorationReference(
    sql,
    archive,
    scope,
    initial,
    sha256,
  );
  assert(reference && archived);
  expect(archived).toEqual(reference);
  expect(archived.cut.source).toEqual(sql.position);
  const expectedCut = await makeKrSnapshotAnchor(scope, sql.position, candidate.values, sha256);
  expect(archived.cut).toEqual(expectedCut);

  const pointer = { referenceDigest: await digestKrRestorationReference(reference, sha256) };
  expect(await digestKrRestorationReference(archived, sha256)).toBe(pointer.referenceDigest);
  const old = await verifyKrRestoration(pointer, reference, candidate, readback, sha256);
  const verified = await verifyKrArchivedRestoration(
    pointer,
    JSON.parse(JSON.stringify(archived)),
    sql,
    archive,
    scope,
    initial,
    sha256,
  );
  assert(old && verified);
  expect(verified).toEqual({ ...old, cut: expectedCut });
  expect(verified.lateWipes).toEqual(
    head === 5 ? [{ ...archivedRecord(wipe, 98, 'wipe'), position: sqlAt(6).position }] : [],
  );
  expect(verified.working.physical).toEqual(archive.physical);
  expect(verified.working.physical.filter(({ kind }) => kind === 'value')).toHaveLength(3);
  expect(krActiveStock(verified.working).map(({ key }) => key)).toEqual([fact.key, wipe.key]);
  expect(verified.working.rows.find(({ key }) => key === fact.key)?.removal).toEqual({
    position: sqlAt(7).position,
    tombstone: archivedRecord(tombstone, 90, 'tombstone'),
  });
});

test('rejects a SQL prefix with a skipped, extra, repeated, wrong or reordered position', async () => {
  const { initial, archive, sqlAt } = await setup();
  const sql = sqlAt(5);
  const reference = await captureKrArchivedRestorationReference(
    sql,
    archive,
    scope,
    initial,
    sha256,
  );
  assert(reference);
  const pointer = { referenceDigest: await digestKrRestorationReference(reference, sha256) };
  const [first, second, ...rest] = sql.operations;
  assert(first && second);
  const badPrefixes = [
    [second, ...rest],
    [...sql.operations, sqlAt(6).position],
    [first, first, ...rest],
    [second, first, ...rest],
    [{ ...first, serverSeq: 0 }, second, ...rest],
    [{ ...first, opId: uuid(200) }, second, ...rest],
    [{ ...first, wireDigest: digest('different ciphertext') }, second, ...rest],
  ];
  for (const operations of badPrefixes) {
    expect(
      await verifyKrArchivedRestoration(
        pointer,
        reference,
        { ...sql, operations },
        archive,
        scope,
        initial,
        sha256,
      ),
    ).toBeUndefined();
  }
  expect(
    await verifyKrArchivedRestoration(
      pointer,
      reference,
      { ...sql, position: { ...sql.position, wireDigest: digest('different cut') } },
      archive,
      scope,
      initial,
      sha256,
    ),
  ).toBeUndefined();
});

test('requires a clean genesis, exact line and a complete archived head including the wipe', async () => {
  const { initial, archive, sqlAt } = await setup();
  const sql = sqlAt(5);
  const capture = (tail: KrArchivedRestorationTail, anchor = initial) =>
    captureKrArchivedRestorationReference(sql, tail, scope, anchor, sha256);
  const reference = await capture(archive);
  assert(reference);
  const pointer = { referenceDigest: await digestKrRestorationReference(reference, sha256) };
  const { operations, physical } = archive;
  const reordered = [...operations];
  [reordered[5], reordered[6]] = [operations[6]!, operations[5]!];
  const duplicateId = operations.map((operation, index) =>
    index === 5 ? { ...operation, opId: operations[0]!.opId } : operation,
  );
  const wrongPhysical = physical.filter(({ kind }) => kind !== 'value');
  const invalidArchives = [
    { ...archive, line: { ...scope, accountId: '43' } },
    { ...archive, operations: operations.slice(1) },
    { ...archive, operations: reordered },
    { ...archive, operations: duplicateId },
    { ...archive, physical: wrongPhysical },
    { ...archive, observedHead: { ...archive.observedHead, wireDigest: digest('bad head') } },
  ];
  for (const tail of invalidArchives) {
    expect(await capture(tail)).toBeUndefined();
    expect(
      await verifyKrArchivedRestoration(pointer, reference, sql, tail, scope, initial, sha256),
    ).toBeUndefined();
  }
  const nonempty = await makeKrSnapshotAnchor(scope, initial.source, values, sha256);
  assert(nonempty);
  expect(await capture(archive, nonempty)).toBeUndefined();
  expect(await capture(archive, { ...initial, source: sqlAt(2).position })).toBeUndefined();
  expect(
    await capture(archive, { ...initial, line: { ...scope, accountId: '43' } }),
  ).toBeUndefined();
});
