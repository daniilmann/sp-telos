import {
  assistantJcs,
  isDigest,
  sameKrLine,
  type KrLine,
  type Sha256,
} from './assistant-kr-format';
import {
  anchorKrWorkingCut,
  makeKrSnapshotAnchor,
  readKrWorkingReference,
  replayKrWorkingReference,
  sameKrPosition,
  sameKrWorkingReference,
  type KrConfirmedOperation,
  type KrLocatedRecord,
  type KrPosition,
  type KrServerReadback,
  type KrSnapshotAnchor,
  type KrStockRecord,
  type KrStockValue,
  type KrWorkingReference,
} from './assistant-kr-stock';

export interface KrRestorationReference {
  readonly format: number;
  readonly sqlDigest: string;
  readonly cut: KrSnapshotAnchor;
  readonly observedHead: KrPosition;
  // Includes the ordered interval (cut.source, observedHead] and the full inventory path.
  readonly working: KrWorkingReference;
}

interface KrSqlIdentity {
  readonly sqlDigest: string;
  readonly position: KrPosition;
}

interface KrSqlPrefix extends KrSqlIdentity {
  readonly line: KrLine;
  readonly operations: readonly KrPosition[];
}

export interface KrRestorationCandidate extends KrSqlPrefix {
  // Independently read from the isolated database and any retained operation archives.
  readonly values: readonly KrStockValue[];
}

export interface KrRestorationTail {
  readonly observedHead: KrPosition;
  readonly readback: KrServerReadback;
}

export interface KrRestorationPointer {
  readonly referenceDigest: string;
}

export interface VerifiedKrRestoration {
  readonly working: KrWorkingReference;
  readonly lateWipes: readonly KrLocatedRecord[];
}

function readPrefix(working: KrWorkingReference, head: number, sha256: Sha256) {
  return head === working.head
    ? Promise.resolve(working)
    : replayKrWorkingReference(
        { line: working.line, head, operations: working.operations.slice(0, head) },
        working.line,
        working.initial,
        sha256,
      );
}

function positionAt(reference: KrWorkingReference, head: number): KrPosition | undefined {
  const operation = reference.operations[head - 1];
  if (!operation) return undefined;
  const { serverSeq, opId, wireDigest } = operation;
  return { serverSeq, opId, wireDigest };
}

async function readThroughObservedHead(
  { observedHead, readback }: KrRestorationTail,
  line: KrLine,
  initial: KrSnapshotAnchor | undefined,
  sha256: Sha256,
) {
  if (
    readback.head !== observedHead.serverSeq ||
    !sameKrPosition(readback.operations[readback.head - 1], observedHead)
  )
    return undefined;
  return readKrWorkingReference(readback, line, initial, sha256);
}

export async function captureKrRestorationReference(
  sql: KrSqlIdentity,
  live: KrRestorationTail,
  trustedLine: KrLine,
  initial: KrSnapshotAnchor | undefined,
  sha256: Sha256,
): Promise<KrRestorationReference | undefined> {
  if (!isDigest(sql.sqlDigest)) return undefined;
  const working = await readThroughObservedHead(live, trustedLine, initial, sha256);
  return working && captureWorkingReference(sql, working, sha256);
}

async function captureWorkingReference(
  sql: KrSqlIdentity,
  working: KrWorkingReference,
  sha256: Sha256,
): Promise<KrRestorationReference | undefined> {
  if (!sameKrPosition(positionAt(working, sql.position.serverSeq), sql.position)) return undefined;
  const observedHead = positionAt(working, working.head);
  const atCut = await readPrefix(working, sql.position.serverSeq, sha256);
  const cut = atCut && (await anchorKrWorkingCut(atCut, sha256));
  return cut && observedHead && { format: 2, sqlDigest: sql.sqlDigest, cut, observedHead, working };
}

export function digestKrRestorationReference(reference: KrRestorationReference, sha256: Sha256) {
  return sha256(assistantJcs(['planner.assistant-kr.restoration.v2', reference]));
}

function lateWipes(working: KrWorkingReference, cut: number): readonly KrLocatedRecord[] {
  return working.operations.slice(cut).flatMap((operation) => {
    if (operation.kind !== 'delta') return [];
    const position = positionAt(working, operation.serverSeq);
    return operation.changes.flatMap((change) =>
      change.kind === 'put' && change.record.kind === 'wipe' && position
        ? [{ ...change.record, position }]
        : [],
    );
  });
}

export async function verifyKrRestoration(
  pointer: KrRestorationPointer,
  reference: KrRestorationReference,
  candidate: KrRestorationCandidate,
  live: KrRestorationTail,
  sha256: Sha256,
): Promise<VerifiedKrRestoration | undefined> {
  try {
    const { working } = reference;
    const candidateCut = await makeKrSnapshotAnchor(
      candidate.line,
      candidate.position,
      candidate.values,
      sha256,
    );
    if (!candidateCut) return undefined;
    const restored = await readThroughObservedHead(live, working.line, working.initial, sha256);
    if (!restored || !matchSqlPrefix(candidate, restored)) return undefined;
    return await verifyWorkingRestoration(
      pointer,
      reference,
      candidate.sqlDigest,
      candidateCut,
      restored,
      sha256,
    );
  } catch {
    return undefined;
  }
}

async function verifyWorkingRestoration(
  pointer: KrRestorationPointer,
  reference: KrRestorationReference,
  candidateSqlDigest: string,
  candidateCut: KrSnapshotAnchor,
  restored: KrWorkingReference,
  sha256: Sha256,
): Promise<VerifiedKrRestoration | undefined> {
  const { cut, working, observedHead, sqlDigest } = reference;
  if (
    reference.format !== 2 ||
    !isDigest(sqlDigest) ||
    !isDigest(pointer.referenceDigest) ||
    candidateSqlDigest !== sqlDigest ||
    cut.format !== candidateCut.format ||
    !sameKrLine(cut.line, working.line) ||
    !sameKrLine(cut.line, candidateCut.line) ||
    !sameKrPosition(cut.source, candidateCut.source) ||
    candidateCut.stockDigest !== cut.stockDigest ||
    !sameKrPosition(positionAt(working, working.head), observedHead) ||
    restored.head < observedHead.serverSeq ||
    (await digestKrRestorationReference(reference, sha256)) !== pointer.referenceDigest
  )
    return undefined;
  const atCapture = await readPrefix(restored, observedHead.serverSeq, sha256);
  if (!atCapture || !sameKrWorkingReference(atCapture, working)) return undefined;
  const atCut = await readPrefix(atCapture, cut.source.serverSeq, sha256);
  const replayedCut = atCut && (await anchorKrWorkingCut(atCut, sha256));
  if (
    !replayedCut ||
    !sameKrPosition(replayedCut.source, cut.source) ||
    replayedCut.stockDigest !== cut.stockDigest
  )
    return undefined;
  return { working: restored, lateWipes: lateWipes(restored, cut.source.serverSeq) };
}

/** Normalized effects from a verified B1 archive and its independently retained head. */
export interface KrArchivedRestorationTail {
  readonly line: KrLine;
  readonly observedHead: KrPosition;
  readonly operations: readonly KrConfirmedOperation[];
  readonly physical: readonly KrStockRecord[];
}

/** Every position independently read from SQL and checked against the exact canonical B1 wire. */
export type KrArchivedSqlPrefix = KrSqlPrefix;

async function readArchivedHead(
  archive: KrArchivedRestorationTail,
  trustedLine: KrLine,
  initial: KrSnapshotAnchor,
  sha256: Sha256,
): Promise<KrWorkingReference | undefined> {
  const head = archive.observedHead.serverSeq;
  const working = await replayKrWorkingReference(
    { ...archive, head },
    trustedLine,
    initial,
    sha256,
  );
  if (
    !working?.initial ||
    !sameKrPosition(positionAt(working, head), archive.observedHead) ||
    assistantJcs(working.physical) !== assistantJcs(archive.physical)
  )
    return undefined;
  return working;
}

export async function captureKrArchivedRestorationReference(
  sql: KrSqlIdentity,
  archive: KrArchivedRestorationTail,
  trustedLine: KrLine,
  initial: KrSnapshotAnchor,
  sha256: Sha256,
): Promise<KrRestorationReference | undefined> {
  try {
    if (!isDigest(sql.sqlDigest)) return undefined;
    const working = await readArchivedHead(archive, trustedLine, initial, sha256);
    return working && (await captureWorkingReference(sql, working, sha256));
  } catch {
    return undefined;
  }
}

function matchSqlPrefix(
  { line, position, operations }: KrSqlPrefix,
  archived: KrWorkingReference,
): KrConfirmedOperation[] | undefined {
  if (
    !sameKrLine(line, archived.line) ||
    operations.length !== position.serverSeq ||
    !sameKrPosition(positionAt(archived, position.serverSeq), position)
  )
    return undefined;
  const matched: KrConfirmedOperation[] = [];
  for (let index = 0; index < operations.length; index++) {
    const observed = operations[index];
    const confirmed = archived.operations[index];
    if (!observed || !confirmed || !sameKrPosition(confirmed, observed)) return undefined;
    const { serverSeq, opId, wireDigest } = observed;
    matched.push({ ...confirmed, serverSeq, opId, wireDigest });
  }
  return matched;
}

/** The returned cut is derived from the matched SQL prefix; working is the verified live path. */
export async function verifyKrArchivedRestoration(
  pointer: KrRestorationPointer,
  reference: KrRestorationReference,
  sql: KrArchivedSqlPrefix,
  archive: KrArchivedRestorationTail,
  trustedLine: KrLine,
  initial: KrSnapshotAnchor,
  sha256: Sha256,
): Promise<(VerifiedKrRestoration & { readonly cut: KrSnapshotAnchor }) | undefined> {
  try {
    const restored = await readArchivedHead(archive, trustedLine, initial, sha256);
    const operations = restored && matchSqlPrefix(sql, restored);
    if (!restored || !operations) return undefined;
    const sqlReplay = await replayKrWorkingReference(
      { line: sql.line, head: sql.position.serverSeq, operations },
      trustedLine,
      initial,
      sha256,
    );
    const cut = sqlReplay && (await anchorKrWorkingCut(sqlReplay, sha256));
    if (!cut) return undefined;
    const verified = await verifyWorkingRestoration(
      pointer,
      reference,
      sql.sqlDigest,
      cut,
      restored,
      sha256,
    );
    return verified && { ...verified, cut };
  } catch {
    return undefined;
  }
}
