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
import { assistantJcs, isDigest, sameKrLine, sameSigningScope } from './assistant-kr-format';
import {
  readChain,
  type ChainSource,
  type LocalStock,
  type ProjectedChain,
} from './assistant-kr-chain';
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
  describeKrStock,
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

function liveSource(stock: VerifiedStock, key: string): KrLocatedRecord | undefined {
  const row = stock.rows.get(key);
  return stock.exact.has(key) && !row?.removal ? row?.record : undefined;
}

function ownsPair(
  observation: KrProjectionObservation,
  outcome: ProtectedKrOutcome,
  factDigest: string,
  outcomeDigest: string,
  local: LocalStock,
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
      isDigest(pair.factWrapperDigest) &&
      isDigest(pair.outcomeWrapperDigest) &&
      pair.factWrapperDigest === local.get(payload.factKey)?.wrapperDigest &&
      pair.outcomeWrapperDigest === local.get(payload.outcomeKey)?.wrapperDigest &&
      pair.wipeWrapperDigest === (local.get(WIPE_KEY)?.wrapperDigest ?? null),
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
    return stock.exact.has(factKey) &&
      removal.confirmed &&
      removal.confirmed.position.serverSeq > outcomeSeq
      ? 'deleted'
      : 'incomplete';
  return isSaved(own, stock.reference, factRecord, outcomeRecord) ? 'saved' : 'applied';
}

type ProjectedPair = Pick<KrHistoryRow, 'status' | 'fact'> & { readonly deadline?: number };

async function readPair(
  local: LocalStock,
  chain: ProjectedChain,
  observation: KrProjectionObservation,
  registry: KrProjectionRegistry,
  ports: KrProjectionPorts,
  stock?: VerifiedStock,
): Promise<ProjectedPair> {
  const decision = chain.decision;
  if (chain.incomplete) return { status: 'incomplete' };
  if (decision?.status !== 'approved') return { status: decision?.status ?? 'offered' };
  const factKey = FACT_PREFIX + decision.ver;
  const outcomeKey = OUTCOME_PREFIX + decision.ver;
  const outcomeBytes = local.get(outcomeKey)?.bytes;
  const outcome =
    outcomeBytes === undefined ? undefined : readProtectedOutcome(outcomeKey, outcomeBytes);
  if (!outcome || outcomeBytes === undefined) return { status: 'incomplete' };
  const factBytes = stock?.rows.get(factKey)?.removal
    ? rebuildFact(chain, decision, outcomeKey)
    : local.get(factKey)?.bytes;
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
    ? ownsPair(observation, outcome, factDigest, outcomeDigest, local)
    : undefined;
  let status: KrHistoryStatus = own ? 'pending' : 'incomplete';
  if (stock)
    status = pairStatus(stock, chain, outcome, { fact: factDigest, outcome: outcomeDigest }, own);
  return status === 'pending' || status === 'applied' || status === 'saved'
    ? { status, fact, deadline }
    : { status, deadline };
}

async function projectStock(
  local: LocalStock,
  observation: KrProjectionObservation,
  registry: KrProjectionRegistry,
  ports: KrProjectionPorts,
  stock?: VerifiedStock,
): Promise<{ projection: KrProjection; deadline: number }> {
  let deadline = registry.until;
  const history: KrHistoryRow[] = [];
  const measurements: ProtectedMeasurement[] = [];
  const keys = new Set([...local.keys(), ...(stock?.rows.keys() ?? [])]);
  const known = new Set<string>([WIPE_KEY]);
  let incomplete = !stock;
  const localSources = stock ? undefined : await readLocalChainSources(local, ports);
  if (!stock && !localSources) return { projection: incompleteKrProjection, deadline };
  const sourceAt = (key: string) => (stock ? liveSource(stock, key) : localSources?.get(key));
  for (const key of keys) {
    if (!key.startsWith(OFFERED_PREFIX) || stock?.rows.get(key)?.removal) continue;
    const chain = readChain(local, registry.line.lineId, key, sourceAt, (key) => keys.has(key));
    if (!chain) {
      incomplete = true;
      continue;
    }
    const { offered, decision } = chain;
    const { deadline: effectDeadline, ...effect } = await readPair(
      local,
      chain,
      observation,
      registry,
      ports,
      stock,
    );
    if (!stock && effect.status !== 'pending') continue;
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
  incomplete ||= stock !== undefined && hasUnresolvedKeys(stock, keys, known);
  return { projection: { history, measurements, incomplete }, deadline };
}

async function readLocalChainSources(local: LocalStock, { sha256 }: KrProjectionPorts) {
  const sources = new Map<string, ChainSource>();
  const wipe = local.get(WIPE_KEY);
  if (wipe && !(await describeKrStock(wipe, sha256))) return undefined;
  for (const value of local.values()) {
    if (!value.key.startsWith(OFFERED_PREFIX) && !value.key.startsWith(DECISION_PREFIX)) continue;
    const source = await describeKrStock(value, sha256);
    if (source?.kind === 'value') sources.set(value.key, source);
  }
  return sources;
}

function hasUnresolvedKeys(
  stock: VerifiedStock,
  keys: ReadonlySet<string>,
  known: ReadonlySet<string>,
) {
  for (const key of keys) {
    if (stock.rows.get(key)?.removal || known.has(key)) continue;
    if (!stock.exact.has(key) || key.startsWith(FACT_PREFIX) || key.startsWith(OUTCOME_PREFIX))
      return true;
  }
  return false;
}

/** A read exposes protected results only while the host's scope and readback fence hold. */
export async function readKrProjection(ports: KrProjectionPorts): Promise<() => KrProjection> {
  try {
    const [registry, observation] = await Promise.all([ports.readRegistry(), ports.observe()]);
    if (
      !registry?.revision ||
      !observation ||
      observation.registryRevision !== registry.revision ||
      !sameKrLine(registry.line, observation.line)
    )
      return () => incompleteKrProjection;
    if (!observation.isCurrent()) return () => incompleteKrProjection;
    const stock = await readVerifiedStock(observation, registry, ports);
    if (!stock && (observation.readback || !observation.own)) return () => incompleteKrProjection;
    const local = stock?.local ?? new Map(observation.current.map((value) => [value.key, value]));
    if (local.size !== observation.current.length) return () => incompleteKrProjection;
    const { projection, deadline } = await projectStock(local, observation, registry, ports, stock);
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

async function readVerifiedStock(
  observation: KrProjectionObservation,
  registry: KrProjectionRegistry,
  { sha256 }: KrProjectionPorts,
) {
  if (!observation.readback) return undefined;
  const reference = await readKrWorkingReference(
    observation.readback,
    registry.line,
    registry.initial,
    sha256,
  );
  return reference && verifyLocalKrStock(reference, observation.current, sha256);
}
