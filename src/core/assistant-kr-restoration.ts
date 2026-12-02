import {
  assistantJcs,
  isDigest,
  sameKrLine,
  type KrLine,
  type Sha256,
} from './assistant-kr-format';
import {
  anchorKrWorkingCut,
  matchesKrSnapshotAnchor,
  readKrWorkingReference,
  sameKrPosition,
  sameKrWorkingReference,
  type KrLocatedRecord,
  type KrPosition,
  type KrServerReadback,
  type KrSnapshotAnchor,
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

export interface KrRestorationCandidate extends KrSqlIdentity {
  readonly line: KrLine;
  // Independently read from the isolated database and any retained operation archives.
  readonly operations: readonly KrPosition[];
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

function readPrefix(
  { readback }: KrRestorationTail,
  head: number,
  line: KrLine,
  initial: KrSnapshotAnchor | undefined,
  sha256: Sha256,
) {
  return readKrWorkingReference(
    { ...readback, head, operations: readback.operations.slice(0, head) },
    line,
    initial,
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
  if (!working || !sameKrPosition(positionAt(working, sql.position.serverSeq), sql.position))
    return undefined;
  const observedHead = positionAt(working, working.head);
  const atCut =
    working.head === sql.position.serverSeq
      ? working
      : await readPrefix(live, sql.position.serverSeq, trustedLine, initial, sha256);
  const cut = atCut && (await anchorKrWorkingCut(atCut, sha256));
  return cut && observedHead && { format: 2, sqlDigest: sql.sqlDigest, cut, observedHead, working };
}

export function digestKrRestorationReference(reference: KrRestorationReference, sha256: Sha256) {
  return sha256(assistantJcs(['planner.assistant-kr.restoration.v2', reference]));
}

function matchesSqlOperations(
  candidate: KrRestorationCandidate,
  working: KrWorkingReference,
): boolean {
  return (
    candidate.operations.length === candidate.position.serverSeq &&
    candidate.operations.every((position, index) =>
      sameKrPosition(working.operations[index], position),
    )
  );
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
    const { cut, working, observedHead, sqlDigest } = reference;
    if (
      reference.format !== 2 ||
      !isDigest(sqlDigest) ||
      !isDigest(pointer.referenceDigest) ||
      candidate.sqlDigest !== sqlDigest ||
      !sameKrLine(cut.line, working.line) ||
      !sameKrPosition(cut.source, candidate.position) ||
      !sameKrPosition(positionAt(working, working.head), observedHead) ||
      live.observedHead.serverSeq < observedHead.serverSeq ||
      (await digestKrRestorationReference(reference, sha256)) !== pointer.referenceDigest ||
      !(await matchesKrSnapshotAnchor(
        cut,
        candidate.line,
        candidate.position,
        candidate.values,
        sha256,
      ))
    )
      return undefined;
    const restored = await readThroughObservedHead(live, working.line, working.initial, sha256);
    if (!restored || !matchesSqlOperations(candidate, restored)) return undefined;
    const atCapture =
      restored.head === observedHead.serverSeq
        ? restored
        : await readPrefix(live, observedHead.serverSeq, working.line, working.initial, sha256);
    if (!atCapture || !sameKrWorkingReference(atCapture, working)) return undefined;
    const atCut =
      atCapture.head === cut.source.serverSeq
        ? atCapture
        : await readPrefix(live, cut.source.serverSeq, working.line, working.initial, sha256);
    const replayedCut = atCut && (await anchorKrWorkingCut(atCut, sha256));
    if (
      !replayedCut ||
      !sameKrPosition(replayedCut.source, cut.source) ||
      replayedCut.stockDigest !== cut.stockDigest
    )
      return undefined;
    return { working: restored, lateWipes: lateWipes(restored, cut.source.serverSeq) };
  } catch {
    return undefined;
  }
}
