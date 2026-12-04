import { assistantJcs } from './assistant-kr-format';
import {
  DECISION_PREFIX,
  decodeAssistantKrRecord,
  OFFERED_PREFIX,
  type AssistantDecision,
  type AssistantDecisionRecord,
  type AssistantOfferedRecord,
  type UnapprovedDecision,
} from './assistant-kr-records';
import { MODEL_VERSION } from './record-codec';

type Entries = Readonly<Record<string, string>>;

export interface AssistantJournalRecord<
  Prefix extends typeof OFFERED_PREFIX | typeof DECISION_PREFIX =
    | typeof OFFERED_PREFIX
    | typeof DECISION_PREFIX,
> {
  readonly key: `${Prefix}${string}`;
  readonly value: string;
}

type OfferedEntry = AssistantJournalRecord<typeof OFFERED_PREFIX>;
type DecisionEntry = AssistantJournalRecord<typeof DECISION_PREFIX>;

export interface AssistantKrSnapshot {
  readonly bytes: string;
  readonly wipeBytes: string | undefined;
}

export interface AssistantRegisteredOffer {
  readonly proposalId: string;
  readonly offered: OfferedEntry;
}

export interface AssistantKrProposalState extends AssistantRegisteredOffer {
  readonly decision?: DecisionEntry;
}

export type AssistantDecisionInput = {
  readonly proposalId: string;
  readonly ver: string;
  readonly at: number;
} & (
  | {
      readonly status: 'approved';
      readonly approvedValue: string;
      readonly snapshot: AssistantKrSnapshot;
    }
  | { readonly status: UnapprovedDecision }
);

export interface AssistantPreparedDecision extends AssistantKrProposalState {
  readonly decision: DecisionEntry;
  readonly previousDecision?: DecisionEntry;
  readonly snapshot: AssistantKrSnapshot | undefined;
}

export type AssistantJournalAppend =
  | {
      readonly kind: 'offered';
      readonly proposalId: string;
      readonly offered: OfferedEntry;
      readonly snapshot: AssistantKrSnapshot;
    }
  | ({ readonly kind: 'decision' } & AssistantPreparedDecision);

export interface Proposal {
  readonly offered: AssistantOfferedRecord;
  readonly offeredBytes: string;
  readonly decision?: AssistantDecisionRecord;
  readonly decisionBytes?: string;
}

export function readCanonical(key: string, bytes: string) {
  const record = decodeAssistantKrRecord(key, bytes);
  if (!record.ok) return undefined;
  try {
    return assistantJcs(record.value) === bytes ? record.value : undefined;
  } catch {
    return undefined;
  }
}

export function readProposal(journal: Entries, lineId: string, id: string): Proposal | undefined {
  const offeredKey = OFFERED_PREFIX + id;
  const offeredBytes = journal[offeredKey];
  if (offeredBytes === undefined) return undefined;
  const offered = readCanonical(offeredKey, offeredBytes);
  if (offered?.kind !== 'offered' || offered.lineId !== lineId) return undefined;

  let proposal: Proposal = { offered, offeredBytes };
  const seen = new Set<string>();
  while (!proposal.decision || proposal.decision.status === 'deferred') {
    // All decisions from the same head contend for one immutable key. A deferral
    // opens a new slot without changing the existing decision.
    const slot = proposal.decision?.ver ?? id;
    if (seen.has(slot)) return undefined;
    seen.add(slot);
    const key = DECISION_PREFIX + slot;
    const bytes = journal[key];
    if (bytes === undefined) break;
    const decision = readCanonical(key, bytes);
    if (
      decision?.kind !== 'decision' ||
      decision.proposalId !== id ||
      decision.lineId !== lineId ||
      decision.offeredVer !== offered.ver ||
      decision.previousDecisionVer !== proposal.decision?.ver ||
      seen.has(decision.ver)
    ) {
      return undefined;
    }
    proposal = { offered, offeredBytes, decision, decisionBytes: bytes };
  }
  return proposal;
}

export function openProposal(proposal: Proposal | undefined): proposal is Proposal {
  return proposal !== undefined && (!proposal.decision || proposal.decision.status === 'deferred');
}

export function exactProposal(proposal: Proposal): AssistantKrProposalState {
  const { offered, offeredBytes, decision, decisionBytes } = proposal;
  const { proposalId } = offered;
  return {
    proposalId,
    offered: { key: `${OFFERED_PREFIX}${proposalId}`, value: offeredBytes },
    ...(decision &&
      decisionBytes !== undefined && {
        decision: {
          key: `${DECISION_PREFIX}${decision.previousDecisionVer ?? proposalId}`,
          value: decisionBytes,
        },
      }),
  };
}

export function sameSnapshot(
  expected: AssistantKrSnapshot | undefined,
  current: AssistantKrSnapshot | undefined,
): boolean {
  return (
    !!expected && expected.bytes === current?.bytes && expected.wipeBytes === current.wipeBytes
  );
}

export function sameRecord(a?: AssistantJournalRecord, b?: AssistantJournalRecord): boolean {
  return a?.key === b?.key && a?.value === b?.value;
}

export function buildDecisionWrite(
  proposal: Proposal,
  resolution: AssistantDecision,
  ver: string,
  at: number,
): DecisionEntry | undefined {
  const { offered, decision } = proposal;
  const key = `${DECISION_PREFIX}${decision?.ver ?? offered.proposalId}` as const;
  const record: AssistantDecisionRecord = {
    kind: 'decision',
    v: MODEL_VERSION,
    ver,
    at,
    proposalId: offered.proposalId,
    lineId: offered.lineId,
    offeredVer: offered.ver,
    ...(decision && { previousDecisionVer: decision.ver }),
    ...resolution,
  };
  try {
    const value = assistantJcs(record);
    return decodeAssistantKrRecord(key, value).ok ? { key, value } : undefined;
  } catch {
    return undefined;
  }
}

export function prepareDecisionWrite(
  proposal: Proposal,
  resolution: AssistantDecision,
  ver: string,
  at: number,
  snapshot?: AssistantKrSnapshot,
): AssistantPreparedDecision | undefined {
  const { offered, decision } = proposal;
  if (ver === offered.proposalId || ver === decision?.ver) return undefined;
  const write = buildDecisionWrite(proposal, resolution, ver, at);
  if (!write) return undefined;
  const { decision: previousDecision, ...base } = exactProposal(proposal);
  return { ...base, decision: write, ...(previousDecision && { previousDecision }), snapshot };
}
