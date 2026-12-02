import { readCanonical } from './assistant-kr-journal';
import {
  DECISION_PREFIX,
  type AssistantDecisionRecord,
  type AssistantOfferedRecord,
} from './assistant-kr-records';
import type { KrStockValue } from './assistant-kr-stock';

export interface ProjectedChain {
  readonly offered: AssistantOfferedRecord;
  readonly offeredDigest: string;
  readonly head: number;
  readonly decision?: AssistantDecisionRecord;
  readonly decisionDigest?: string;
  readonly incomplete?: true;
}

export type ChainSource = {
  readonly valueDigest: string;
  readonly position?: { readonly serverSeq: number };
};
export type LocalStock = ReadonlyMap<string, KrStockValue>;

export function readChain(
  local: LocalStock,
  lineId: string,
  key: string,
  sourceAt: (key: string) => ChainSource | undefined,
  hasEntry: (key: string) => boolean,
): ProjectedChain | undefined {
  const source = sourceAt(key);
  const bytes = local.get(key)?.bytes;
  const offered = bytes === undefined ? undefined : readCanonical(key, bytes);
  if (!source || offered?.kind !== 'offered' || offered.lineId !== lineId) return undefined;
  let chain: ProjectedChain = {
    offered,
    offeredDigest: source.valueDigest,
    head: source.position?.serverSeq ?? 0,
  };
  const seen = new Set([offered.proposalId]);
  while (!chain.decision || chain.decision.status === 'deferred') {
    const next = DECISION_PREFIX + (chain.decision?.ver ?? offered.proposalId);
    if (!hasEntry(next)) return chain;
    const link = sourceAt(next);
    const raw = local.get(next)?.bytes;
    const decision = raw === undefined ? undefined : readCanonical(next, raw);
    if (
      !link ||
      (link.position && link.position.serverSeq <= chain.head) ||
      decision?.kind !== 'decision' ||
      decision.proposalId !== offered.proposalId ||
      decision.lineId !== offered.lineId ||
      decision.offeredVer !== offered.ver ||
      decision.previousDecisionVer !== chain.decision?.ver ||
      seen.has(decision.ver)
    )
      return { ...chain, incomplete: true };
    seen.add(decision.ver);
    chain = {
      ...chain,
      decision,
      decisionDigest: link.valueDigest,
      head: link.position?.serverSeq ?? chain.head,
    };
  }
  return chain;
}
