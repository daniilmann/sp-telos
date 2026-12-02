import { isDigest, sameKrLine, type KrLine, type Sha256 } from './assistant-kr-format';
import {
  anchorKrWorkingCut,
  matchesKrSnapshotAnchor,
  readKrWorkingReference,
  sameKrWorkingReference,
  type KrPosition,
  type KrServerReadback,
  type KrSnapshotAnchor,
  type KrStockValue,
  type KrWorkingReference,
} from './assistant-kr-stock';

export interface KrRestorationReference {
  // Retained outside SQL, Export and the restored account before switching off the live line.
  readonly sqlDigest: string;
  readonly cut: KrSnapshotAnchor;
  readonly working: KrWorkingReference;
}

interface KrRestorationCandidate {
  // Byte digest of the candidate SQL and cut metadata observed on the isolated stock restore.
  readonly sqlDigest: string;
  readonly line: KrLine;
  readonly position: KrPosition;
  readonly values: readonly KrStockValue[];
}

export async function verifyKrRestoration(
  expected: KrRestorationReference,
  candidate: KrRestorationCandidate,
  liveTail: KrServerReadback,
  sha256: Sha256,
): Promise<KrWorkingReference | undefined> {
  const { cut, working, sqlDigest } = expected;
  if (
    !isDigest(sqlDigest) ||
    candidate.sqlDigest !== sqlDigest ||
    !sameKrLine(cut.line, working.line) ||
    cut.source.serverSeq !== working.head ||
    liveTail.head < working.head ||
    !(await matchesKrSnapshotAnchor(
      cut,
      candidate.line,
      candidate.position,
      candidate.values,
      sha256,
    ))
  )
    return undefined;
  if ((await anchorKrWorkingCut(working, sha256))?.stockDigest !== cut.stockDigest)
    return undefined;
  const cutOperation = liveTail.operations[working.head - 1];
  if (cutOperation?.opId !== cut.source.opId || cutOperation.wireDigest !== cut.source.wireDigest)
    return undefined;
  const atCut = await readKrWorkingReference(
    { ...liveTail, head: working.head, operations: liveTail.operations.slice(0, working.head) },
    working.line,
    working.initial,
    sha256,
  );
  if (!atCut || !sameKrWorkingReference(working, atCut)) return undefined;
  return liveTail.head === working.head
    ? atCut
    : readKrWorkingReference(liveTail, working.line, working.initial, sha256);
}
