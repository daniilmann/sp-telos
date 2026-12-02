import { verifyKrAttestation } from './assistant-kr-evidence';
import type {
  KrProjectionObservation,
  KrProjectionPorts,
  KrProjectionRegistry,
  OwnedPair,
} from './assistant-kr-evidence';
export type {
  KrProjectionObservation,
  KrProjectionPorts,
  KrProjectionRegistry,
} from './assistant-kr-evidence';
import { assistantJcs, sameKrLine, sameSigningScope } from './assistant-kr-format';
import { readCanonical } from './assistant-kr-journal';
import {
  DECISION_PREFIX,
  OFFERED_PREFIX,
  type AssistantDecisionRecord,
  type AssistantOfferedRecord,
} from './assistant-kr-records';
import {
  FACT_PREFIX,
  OUTCOME_PREFIX,
  readProtectedFact,
  readProtectedOutcome,
  type ProtectedKrFact,
  type ProtectedKrOutcome,
} from './assistant-kr-outcome';
import {
  readKrWorkingReference,
  type KrLocatedRecord,
  verifyLocalKrStock,
  type VerifiedStock,
  type KrWorkingReference,
} from './assistant-kr-stock';
import { WIPE_KEY } from './records';

export type KrHistoryStatus =
  | 'offered'
  | 'deferred'
  | 'rejected'
  | 'pending'
  | 'applied'
  | 'saved'
  | 'deleted'
  | 'incomplete';

export interface KrHistoryRow {
  readonly proposalId: string;
  readonly status: KrHistoryStatus;
  readonly offered: AssistantOfferedRecord;
  readonly decision?: AssistantDecisionRecord;
  readonly fact?: ProtectedKrFact;
}

export type ProtectedMeasurement = ProtectedKrFact & {
  readonly key: string;
  readonly confirmation: 'applied' | 'saved';
};

export interface KrProjection {
  readonly measurements: readonly ProtectedMeasurement[];
  readonly history: readonly KrHistoryRow[];
  readonly incomplete: boolean;
}

export const incompleteKrProjection: KrProjection = {
  measurements: [],
  history: [],
  incomplete: true,
};

interface ProjectedChain {
  readonly offered: AssistantOfferedRecord;
  readonly offeredDigest: string;
  readonly head: number;
  readonly decision?: AssistantDecisionRecord;
  readonly decisionDigest?: string;
  readonly incomplete?: true;
}

function liveSource(stock: VerifiedStock, key: string): KrLocatedRecord | undefined {
  const row = stock.rows.get(key);
  return stock.exact.has(key) && !row?.removal ? row?.record : undefined;
}

function readChain(stock: VerifiedStock, key: string): ProjectedChain | undefined {
  const source = liveSource(stock, key);
  const bytes = stock.local.get(key)?.bytes;
  const offered = bytes === undefined ? undefined : readCanonical(key, bytes);
  if (!source || offered?.kind !== 'offered' || offered.lineId !== stock.reference.line.lineId)
    return undefined;
  let chain: ProjectedChain = {
    offered,
    offeredDigest: source.valueDigest,
    head: source.position.serverSeq,
  };
  const seen = new Set([offered.proposalId]);
  while (!chain.decision || chain.decision.status === 'deferred') {
    const next = DECISION_PREFIX + (chain.decision?.ver ?? offered.proposalId);
    if (!stock.rows.has(next) && !stock.local.has(next)) return chain;
    const link = liveSource(stock, next);
    const raw = stock.local.get(next)?.bytes;
    const decision = raw === undefined ? undefined : readCanonical(next, raw);
    if (
      !link ||
      link.position.serverSeq <= chain.head ||
      decision?.kind !== 'decision' ||
      decision.proposalId !== offered.proposalId ||
      decision.lineId !== offered.lineId ||
      decision.offeredVer !== offered.ver ||
      decision.previousDecisionVer !== chain.decision?.ver ||
      seen.has(decision.ver)
    )
      return { ...chain, incomplete: true };
    seen.add(decision.ver);
    chain = { ...chain, decision, decisionDigest: link.valueDigest, head: link.position.serverSeq };
  }
  return chain;
}

function ownsPair(
  observation: KrProjectionObservation,
  outcome: ProtectedKrOutcome,
  factDigest: string,
  outcomeDigest: string,
  stock: VerifiedStock,
): OwnedPair | undefined {
  const { payload } = outcome.attestation;
  const own = observation.own;
  if (!own || !sameSigningScope(own.scope, payload.scope)) return undefined;
  return own.pairs.find(
    (pair) =>
      pair.clientId === own.clientId &&
      sameSigningScope(pair.scope, payload.scope) &&
      pair.attemptId === outcome.attemptId &&
      pair.factOpId === payload.factOpId &&
      pair.outcomeOpId === payload.outcomeOpId &&
      pair.factDigest === factDigest &&
      pair.outcomeDigest === outcomeDigest &&
      pair.factWrapperDigest === stock.local.get(payload.factKey)?.wrapperDigest &&
      pair.outcomeWrapperDigest === stock.local.get(payload.outcomeKey)?.wrapperDigest,
  );
}

function clientAt(reference: KrWorkingReference, serverSeq: number) {
  const operation = reference.operations[serverSeq - 1];
  return operation?.kind === 'delta' ? operation.clientId : undefined;
}

function isSaved(
  own: OwnedPair | undefined,
  reference: KrWorkingReference,
  fact: KrLocatedRecord,
  outcome: KrLocatedRecord,
): boolean {
  const receipt = own?.receipt;
  return (
    !!receipt &&
    receipt.opId === fact.position.opId &&
    receipt.serverSeq === reference.head &&
    receipt.valueSha256 === fact.valueDigest &&
    receipt.wrapperSha256 === fact.wrapperDigest &&
    clientAt(reference, fact.position.serverSeq) === own.clientId &&
    clientAt(reference, outcome.position.serverSeq) === own.clientId
  );
}

function matchesPair(
  chain: ProjectedChain,
  outcome: ProtectedKrOutcome,
  fact: ProtectedKrFact,
): boolean {
  return (
    outcome.offeredKey === OFFERED_PREFIX + chain.offered.proposalId &&
    outcome.decisionKey ===
      DECISION_PREFIX + (chain.decision?.previousDecisionVer ?? chain.offered.proposalId) &&
    fact.krKey === chain.offered.krRef &&
    fact.proposalId === chain.offered.proposalId &&
    outcome.proposalId === fact.proposalId &&
    outcome.attemptId === fact.ver &&
    chain.decision?.status === 'approved' &&
    chain.decision.approvedValue === fact.value &&
    chain.decision.ver === fact.ver &&
    chain.decision.at === fact.at
  );
}

function rebuildFact(
  chain: ProjectedChain,
  decision: AssistantDecisionRecord & { status: 'approved' },
  outcomeKey: string,
): string {
  return assistantJcs({
    kind: 'assistant-kr-value',
    v: 2,
    ver: decision.ver,
    at: decision.at,
    krKey: chain.offered.krRef,
    value: decision.approvedValue,
    proposalId: chain.offered.proposalId,
    outcomeKey,
  });
}

function pairStatus(
  stock: VerifiedStock,
  chain: ProjectedChain,
  outcome: ProtectedKrOutcome,
  digests: { fact: string; outcome: string },
  own: OwnedPair | undefined,
): KrHistoryStatus {
  const {
    factKey,
    outcomeKey,
    attestation: { payload },
  } = outcome;
  const factRow = stock.rows.get(factKey);
  const removal = factRow?.removal;
  const factRecord = removal ? factRow.record : liveSource(stock, factKey);
  const outcomeRecord = liveSource(stock, outcomeKey);
  if (!factRecord || !outcomeRecord) {
    // The host can prove a local transaction even while the server is missing its suffix.
    const waiting =
      own &&
      !removal &&
      !stock.rows.has(outcomeKey) &&
      (!factRow ||
        (factRecord?.position.opId === own.factOpId && factRecord.position.serverSeq > chain.head));
    return waiting ? 'pending' : 'incomplete';
  }
  const factSeq = factRecord.position.serverSeq;
  const outcomeSeq = outcomeRecord.position.serverSeq;
  if (
    factRecord.valueDigest !== digests.fact ||
    outcomeRecord.valueDigest !== digests.outcome ||
    chain.head >= factSeq ||
    factSeq >= outcomeSeq ||
    factRecord.position.opId !== payload.factOpId ||
    outcomeRecord.position.opId !== payload.outcomeOpId ||
    clientAt(stock.reference, factSeq) !== clientAt(stock.reference, outcomeSeq) ||
    (stock.reference.wipe?.position.serverSeq ?? 0) >= factSeq
  )
    return 'incomplete';
  if (removal)
    return stock.exact.has(factKey) && removal.position.serverSeq > outcomeSeq
      ? 'deleted'
      : 'incomplete';
  return isSaved(own, stock.reference, factRecord, outcomeRecord) ? 'saved' : 'applied';
}

type ProjectedPair = Pick<KrHistoryRow, 'status' | 'fact'> & { readonly deadline?: number };

async function readPair(
  stock: VerifiedStock,
  chain: ProjectedChain,
  observation: KrProjectionObservation,
  registry: KrProjectionRegistry,
  ports: KrProjectionPorts,
): Promise<ProjectedPair> {
  const decision = chain.decision;
  if (chain.incomplete) return { status: 'incomplete' };
  if (decision?.status !== 'approved') return { status: decision?.status ?? 'offered' };
  const factKey = FACT_PREFIX + decision.ver;
  const outcomeKey = OUTCOME_PREFIX + decision.ver;
  const outcomeBytes = stock.local.get(outcomeKey)?.bytes;
  const outcome =
    outcomeBytes === undefined ? undefined : readProtectedOutcome(outcomeKey, outcomeBytes);
  if (!outcome || outcomeBytes === undefined) return { status: 'incomplete' };
  const factBytes = stock.rows.get(factKey)?.removal
    ? rebuildFact(chain, decision, outcomeKey)
    : stock.local.get(factKey)?.bytes;
  const fact = factBytes === undefined ? undefined : readProtectedFact(factKey, factBytes);
  if (!fact || factBytes === undefined || !matchesPair(chain, outcome, fact))
    return { status: 'incomplete' };
  const [factDigest, outcomeDigest] = await Promise.all([
    ports.sha256(factBytes),
    ports.sha256(outcomeBytes),
  ]);
  const deadline = await verifyKrAttestation(
    chain,
    outcome,
    factDigest,
    outcomeDigest,
    registry,
    ports,
  );
  if (deadline === undefined) return { status: 'incomplete' };
  const own = Number.isFinite(deadline)
    ? ownsPair(observation, outcome, factDigest, outcomeDigest, stock)
    : undefined;
  const status = pairStatus(
    stock,
    chain,
    outcome,
    { fact: factDigest, outcome: outcomeDigest },
    own,
  );
  return status === 'pending' || status === 'applied' || status === 'saved'
    ? { status, fact, deadline }
    : { status, deadline };
}

async function projectStock(
  stock: VerifiedStock,
  observation: KrProjectionObservation,
  registry: KrProjectionRegistry,
  ports: KrProjectionPorts,
): Promise<{ projection: KrProjection; deadline: number }> {
  let deadline = registry.until;
  const history: KrHistoryRow[] = [];
  const measurements: ProtectedMeasurement[] = [];
  const keys = new Set([...stock.local.keys(), ...stock.rows.keys()]);
  const known = new Set<string>([WIPE_KEY]);
  let incomplete = false;
  for (const key of keys) {
    if (!key.startsWith(OFFERED_PREFIX) || stock.rows.get(key)?.removal) continue;
    const chain = readChain(stock, key);
    if (!chain) {
      incomplete = true;
      continue;
    }
    const { offered, decision } = chain;
    const { deadline: effectDeadline, ...effect } = await readPair(
      stock,
      chain,
      observation,
      registry,
      ports,
    );
    if (effectDeadline !== undefined) deadline = Math.min(deadline, effectDeadline);
    history.push({
      proposalId: offered.proposalId,
      offered,
      ...(decision && { decision }),
      ...effect,
    });
    if (effect.fact && (effect.status === 'applied' || effect.status === 'saved'))
      measurements.push({
        ...effect.fact,
        key: FACT_PREFIX + effect.fact.ver,
        confirmation: effect.status,
      });
    if (decision?.status === 'approved') {
      known.add(FACT_PREFIX + decision.ver);
      known.add(OUTCOME_PREFIX + decision.ver);
    }
    incomplete ||= effect.status === 'incomplete';
  }
  for (const key of keys) {
    if (!stock.rows.get(key)?.removal && !known.has(key) && !stock.exact.has(key))
      incomplete = true;
    if (
      (key.startsWith(FACT_PREFIX) || key.startsWith(OUTCOME_PREFIX)) &&
      !stock.rows.get(key)?.removal &&
      !known.has(key)
    )
      incomplete = true;
  }
  return { projection: { history, measurements, incomplete }, deadline };
}

/** A read exposes protected results only while the host's scope and readback fence hold. */
export async function readKrProjection(ports: KrProjectionPorts): Promise<() => KrProjection> {
  try {
    const [registry, observation] = await Promise.all([ports.readRegistry(), ports.observe()]);
    if (
      !registry?.revision ||
      !observation?.readback ||
      observation.registryRevision !== registry.revision ||
      !sameKrLine(registry.line, observation.line)
    )
      return () => incompleteKrProjection;
    const reference = await readKrWorkingReference(
      observation.readback,
      registry.line,
      registry.initial,
      ports.sha256,
    );
    if (!reference || !observation.isCurrent()) return () => incompleteKrProjection;
    const stock = await verifyLocalKrStock(reference, observation.current, ports.sha256);
    if (!stock) return () => incompleteKrProjection;
    const { projection, deadline } = await projectStock(stock, observation, registry, ports);
    return () => {
      try {
        return Number.isFinite(deadline) && ports.now() < deadline && observation.isCurrent()
          ? projection
          : incompleteKrProjection;
      } catch {
        return incompleteKrProjection;
      }
    };
  } catch {
    return () => incompleteKrProjection;
  }
}
