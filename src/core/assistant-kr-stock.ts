import {
  assistantJcs,
  compareCodeUnits,
  isDigest,
  isKrLine,
  sameKrLine,
  type KrLine,
  type Sha256,
} from './assistant-kr-format';
import { readCanonical } from './assistant-kr-journal';
import {
  isProtectedKrKey,
  readProtectedFact,
  readProtectedOutcome,
  FACT_PREFIX,
  OUTCOME_PREFIX,
} from './assistant-kr-outcome';
import { isUuid } from './record-codec';
import { decodeRecord, WIPE_KEY } from './records';

export interface KrPosition {
  readonly serverSeq: number;
  readonly opId: string;
  // Digest of the exact authenticated wire operation, supplied by the readback adapter.
  readonly wireDigest: string;
}

export interface KrStockValue {
  readonly key: string;
  // Decoded Telos record and digest of its exact host persistence wrapper.
  readonly bytes: string;
  readonly wrapperDigest: string;
}

export interface KrStockRecord {
  readonly key: string;
  readonly ver: string;
  readonly valueDigest: string;
  readonly wrapperDigest: string;
  readonly kind: 'value' | 'tombstone' | 'wipe';
}

export interface KrSnapshotAnchor {
  readonly format: number;
  readonly line: KrLine;
  readonly source: KrPosition;
  readonly stockDigest: string;
}

export type KrStockChange =
  | { readonly kind: 'put'; readonly value: KrStockValue }
  | { readonly kind: 'delete'; readonly key: string };

export type KrServerOperation = KrPosition &
  (
    | {
        readonly kind: 'initial-import';
        readonly encrypted: boolean;
        readonly values: readonly KrStockValue[];
      }
    | {
        readonly kind: 'delta';
        readonly changes: readonly KrStockChange[];
        readonly clientId: string;
      }
  );

export interface KrServerReadback {
  readonly line: KrLine;
  readonly head: number;
  // All positions, including unrelated operations as empty deltas. Only an authenticated
  // production reader can supply this input. Unknown protected mutations must fail there.
  readonly operations: readonly KrServerOperation[];
}

export interface KrLocatedRecord extends KrStockRecord {
  readonly position: KrPosition;
}

interface KrRemoval {
  readonly position: KrPosition;
  readonly tombstone?: KrStockRecord;
  readonly confirmed?: {
    readonly position: KrPosition;
    readonly tombstone: KrStockRecord;
  };
}

export interface KrStockRow {
  readonly key: string;
  readonly record?: KrLocatedRecord;
  readonly removal?: KrRemoval;
}

export type KrConfirmedOperation = KrPosition &
  (
    | { readonly kind: 'initial-import' }
    | {
        readonly kind: 'delta';
        readonly clientId: string;
        readonly changes: readonly (
          | { readonly kind: 'put'; readonly record: KrStockRecord }
          | { readonly kind: 'delete'; readonly key: string }
        )[];
      }
  );

export interface KrWorkingReference {
  readonly format: 2;
  readonly line: KrLine;
  readonly head: number;
  readonly operations: readonly KrConfirmedOperation[];
  readonly initial?: KrSnapshotAnchor;
  readonly rows: readonly KrStockRow[];
  readonly physical: readonly KrStockRecord[];
  readonly wipe?: KrLocatedRecord;
}

export function isStockKey(key: string): boolean {
  return key === WIPE_KEY || isProtectedKrKey(key);
}

function validPosition(source: KrPosition): boolean {
  return (
    Number.isSafeInteger(source.serverSeq) &&
    source.serverSeq > 0 &&
    isUuid(source.opId) &&
    isDigest(source.wireDigest)
  );
}

function exactPosition({ serverSeq, opId, wireDigest }: KrPosition): KrPosition {
  return { serverSeq, opId, wireDigest };
}

export function sameKrPosition(a: KrPosition | undefined, b: KrPosition): boolean {
  return a?.serverSeq === b.serverSeq && a.opId === b.opId && a.wireDigest === b.wireDigest;
}

function exactLine({ lineId, httpsOrigin, accountId }: KrLine): KrLine {
  return { lineId, httpsOrigin, accountId };
}

function byKey(a: { key: string }, b: { key: string }): number {
  return compareCodeUnits(a.key, b.key);
}

export async function describeKrStock(
  { key, bytes, wrapperDigest }: KrStockValue,
  sha256: Sha256,
): Promise<KrStockRecord | undefined> {
  if (!isStockKey(key) || !isDigest(wrapperDigest)) return undefined;
  const marker = decodeRecord(WIPE_KEY, bytes);
  if (marker.ok && key === WIPE_KEY)
    return {
      key,
      ver: marker.value.ver,
      kind: 'wipe',
      valueDigest: await sha256(bytes),
      wrapperDigest,
    };
  if (key === WIPE_KEY) return undefined;
  const tombstone = decodeRecord('kr:' + key.slice(key.indexOf(':') + 1), bytes);
  if (tombstone.ok && 'deleted' in tombstone.value && tombstone.value.v === 2) {
    return {
      key,
      ver: tombstone.value.ver,
      kind: 'tombstone',
      valueDigest: await sha256(bytes),
      wrapperDigest,
    };
  }
  let value;
  if (key.startsWith(FACT_PREFIX)) value = readProtectedFact(key, bytes);
  else if (key.startsWith(OUTCOME_PREFIX)) value = readProtectedOutcome(key, bytes);
  else value = readCanonical(key, bytes);
  return (
    value && { key, ver: value.ver, kind: 'value', valueDigest: await sha256(bytes), wrapperDigest }
  );
}

/** The host supplies the exact source from the officially admitted clean pairing. */
export function anchorKrCleanGenesis(
  line: KrLine,
  source: KrPosition,
  sha256: Sha256,
): Promise<KrSnapshotAnchor | undefined> {
  return source.serverSeq === 1
    ? makeKrSnapshotAnchor(line, source, [], sha256)
    : Promise.resolve(undefined);
}

/** Same composition commitment for the initial live import and a restored snapshot. */
export async function makeKrSnapshotAnchor(
  line: KrLine,
  source: KrPosition,
  values: readonly KrStockValue[],
  sha256: Sha256,
): Promise<KrSnapshotAnchor | undefined> {
  if (!isKrLine(line) || !validPosition(source)) return undefined;
  const rows = new Map<string, KrStockRecord>();
  for (const value of values) {
    if (rows.has(value.key)) return undefined;
    const row = await describeKrStock(value, sha256);
    if (!row) return undefined;
    rows.set(row.key, row);
  }
  return anchorForStock(line, source, [...rows.values()].sort(byKey), sha256);
}

async function anchorForStock(
  line: KrLine,
  source: KrPosition,
  rows: readonly KrStockRecord[],
  sha256: Sha256,
): Promise<KrSnapshotAnchor> {
  const boundLine = exactLine(line);
  const position = exactPosition(source);
  const stockDigest = await sha256(
    assistantJcs(['planner.assistant-kr.stock.v1', boundLine, position, rows]),
  );
  return { format: 1, line: boundLine, source: position, stockDigest };
}

export async function matchesKrSnapshotAnchor(
  expected: KrSnapshotAnchor,
  observedLine: KrLine,
  observedSource: KrPosition,
  values: readonly KrStockValue[],
  sha256: Sha256,
): Promise<boolean> {
  if (expected.format !== 1 || !sameKrLine(expected.line, observedLine)) return false;
  const actual = await makeKrSnapshotAnchor(observedLine, observedSource, values, sha256);
  return (
    actual !== undefined &&
    sameKrPosition(expected.source, actual.source) &&
    expected.stockDigest === actual.stockDigest
  );
}

async function applyStockDelta(
  operation: Extract<KrServerOperation, { kind: 'delta' }>,
  rows: Map<string, KrStockRow>,
  physical: Map<string, KrStockRecord>,
  sha256: Sha256,
): Promise<Extract<KrConfirmedOperation, { kind: 'delta' }> | undefined> {
  const position = exactPosition(operation);
  const changes: Extract<KrConfirmedOperation, { kind: 'delta' }>['changes'][number][] = [];
  const touched = new Set<string>();
  for (const change of operation.changes) {
    const key = change.kind === 'put' ? change.value.key : change.key;
    if (!isStockKey(key) || touched.has(key)) return undefined;
    touched.add(key);
    const previous = rows.get(key);
    if (change.kind === 'delete') {
      if (key === WIPE_KEY) return undefined;
      physical.delete(key);
      rows.set(
        key,
        removedRow(key, { position, confirmed: previous?.removal?.confirmed }, previous?.record),
      );
      changes.push({ kind: 'delete', key });
      continue;
    }
    const record = await describeKrStock(change.value, sha256);
    if (!record) return undefined;
    physical.set(key, record);
    changes.push({ kind: 'put', record });
    if (record.kind === 'wipe') {
      if (previous?.record?.ver === record.ver) return undefined;
      // The wipe itself establishes the boundary even when tombstones arrive later.
      for (const oldKey of rows.keys()) {
        if (oldKey !== WIPE_KEY) rows.set(oldKey, removedRow(oldKey, { position }));
      }
    }
    if (record.kind === 'tombstone') {
      const confirmed =
        previous?.record && !previous.removal && previous.record.ver !== record.ver
          ? { position, tombstone: record }
          : undefined;
      rows.set(key, removedRow(key, { position, tombstone: record, confirmed }, previous?.record));
      continue;
    }
    if (previous && record.kind !== 'wipe') return undefined;
    rows.set(key, { key, record: { ...record, position } });
  }
  // The host must preserve the order of effects. A wipe cannot share its position with a put.
  return !touched.has(WIPE_KEY) || touched.size === 1
    ? { ...position, kind: 'delta', clientId: operation.clientId, changes }
    : undefined;
}

function removedRow(
  key: string,
  {
    position,
    tombstone,
    confirmed,
  }: Omit<KrRemoval, 'confirmed'> & { confirmed?: KrRemoval['confirmed'] },
  record?: KrLocatedRecord,
): KrStockRow {
  return {
    key,
    ...(record && { record }),
    removal: { position, ...(tombstone && { tombstone }), ...(confirmed && { confirmed }) },
  };
}

/** Produce an independently storable reference from authenticated readback and C1's anchor. */
export async function readKrWorkingReference(
  source: KrServerReadback,
  trustedLine: KrLine,
  initial: KrSnapshotAnchor | undefined,
  sha256: Sha256,
): Promise<KrWorkingReference | undefined> {
  if (
    !isKrLine(trustedLine) ||
    !sameKrLine(source.line, trustedLine) ||
    source.head !== source.operations.length
  )
    return undefined;
  const line = exactLine(trustedLine);
  const rows = new Map<string, KrStockRow>();
  const physical = new Map<string, KrStockRecord>();
  const seen = new Set<string>();
  const operations: KrConfirmedOperation[] = [];
  let anchored: KrSnapshotAnchor | undefined;
  for (const operation of source.operations) {
    if (
      !validPosition(operation) ||
      operation.serverSeq !== operations.length + 1 ||
      seen.has(operation.opId)
    )
      return undefined;
    seen.add(operation.opId);
    if (operation.kind === 'initial-import') {
      // An official *new* line has no protected keys in its initial full import.
      // Even an empty observed set requires the independently retained commitment.
      if (
        operation.serverSeq !== 1 ||
        !operation.encrypted ||
        operation.values.length ||
        !initial ||
        !(await matchesKrSnapshotAnchor(initial, line, operation, operation.values, sha256))
      )
        return undefined;
      anchored = {
        format: 1,
        line,
        source: exactPosition(operation),
        stockDigest: initial.stockDigest,
      };
      operations.push({ ...exactPosition(operation), kind: 'initial-import' });
    } else {
      if (!operation.clientId) return undefined;
      const confirmed = await applyStockDelta(operation, rows, physical, sha256);
      if (!confirmed) return undefined;
      operations.push(confirmed);
    }
  }
  if (initial !== undefined && !anchored) return undefined;
  const wipe = rows.get(WIPE_KEY)?.record;
  return {
    format: 2,
    line,
    head: source.head,
    operations,
    ...(anchored && { initial: anchored }),
    rows: [...rows.values()].filter(({ key }) => key !== WIPE_KEY).sort(byKey),
    physical: [...physical.values()].sort(byKey),
    ...(wipe && { wipe }),
  };
}

/** Candidate SQL/Export and the observed tail are checked against independent references. */
export function sameKrWorkingReference(
  expected: KrWorkingReference,
  observed: KrWorkingReference,
): boolean {
  return assistantJcs(expected) === assistantJcs(observed);
}

// The expected cut comes from this function on the verified working reference.
export async function anchorKrWorkingCut(
  reference: KrWorkingReference,
  sha256: Sha256,
): Promise<KrSnapshotAnchor | undefined> {
  const source = reference.operations[reference.head - 1];
  return source && anchorForStock(reference.line, source, reference.physical, sha256);
}

export function krActiveStock(reference: KrWorkingReference): readonly KrStockRecord[] {
  return [
    ...reference.rows.flatMap(({ record, removal }) => {
      if (removal) return removal.tombstone ? [removal.tombstone] : [];
      return record ? [unlocate(record)] : [];
    }),
    ...(reference.wipe ? [unlocate(reference.wipe)] : []),
  ].sort(byKey);
}

function unlocate({ key, ver, kind, valueDigest, wrapperDigest }: KrLocatedRecord): KrStockRecord {
  return { key, ver, kind, valueDigest, wrapperDigest };
}

export interface VerifiedStock {
  readonly reference: KrWorkingReference;
  readonly rows: ReadonlyMap<string, KrStockRow>;
  readonly local: ReadonlyMap<string, KrStockValue>;
  readonly exact: ReadonlySet<string>;
}

export async function verifyLocalKrStock(
  reference: KrWorkingReference,
  current: readonly KrStockValue[],
  sha256: Sha256,
): Promise<VerifiedStock | undefined> {
  const rows = new Map(reference.rows.map((row) => [row.key, row]));
  const expected = new Map(krActiveStock(reference).map((row) => [row.key, row]));
  const local = new Map<string, KrStockValue>();
  const exact = new Set<string>();
  for (const value of current) {
    if (local.has(value.key)) return undefined;
    local.set(value.key, value);
    const descriptor = await describeKrStock(value, sha256);
    if (descriptor && assistantJcs(descriptor) === assistantJcs(expected.get(value.key) ?? null))
      exact.add(value.key);
  }
  if (local.has(WIPE_KEY) !== !!reference.wipe || (reference.wipe && !exact.has(WIPE_KEY)))
    return undefined;
  for (const { key, removal } of reference.rows) {
    if (removal && !removal.tombstone && !local.has(key)) exact.add(key);
  }
  return { reference, rows, local, exact };
}
