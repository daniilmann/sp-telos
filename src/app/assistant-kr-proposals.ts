import {
  buildDecisionWrite,
  exactProposal,
  openProposal,
  prepareDecisionWrite,
  readCanonical,
  readProposal,
  sameRecord,
  sameSnapshot,
  type AssistantDecisionInput,
  type AssistantJournalAppend,
  type AssistantJournalRecord,
  type AssistantKrProposalState,
  type AssistantKrSnapshot,
  type AssistantPreparedDecision,
  type AssistantRegisteredOffer,
  type Proposal,
} from '../core/assistant-kr-journal';
import {
  isUnapprovedDecision,
  OFFERED_PREFIX,
  readOfferedMeasurement,
  type AssistantOfferedRecord,
  type UnapprovedDecision,
} from '../core/assistant-kr-records';
import { matchesOwnerMeasurement } from '../core/assistant-kr-quote';
import {
  canonicalJson,
  decodeAssistantKrRecord,
  decodeRecord,
  isRecordKeyOfKind,
  isUuid,
  MAX_RECORD_BYTES,
  MODEL_VERSION,
  recordByteLength,
  WIPE_KEY,
} from '../core/records';
import { assistantOfferedId } from '../platform/assistant-offered-id';
import type { ReadSnapshot } from '../platform/facade';
import type { AssistantDraftScope } from './assistant-drafts';

export type AssistantKrScope = AssistantDraftScope & { readonly lineId: string };
type Entries = ReadSnapshot['entries'];
export interface AssistantKrPorts {
  getVerifiedScope(): AssistantKrScope | undefined;
  readOwnerTurn(
    turnId: string,
    krRef: string,
  ): Promise<
    | {
        readonly scope: AssistantKrScope;
        readonly text: string;
        readonly krEntries: Entries;
      }
    | undefined
  >;
  readSnapshot(krRef: string): Promise<ReadSnapshot>;
  readJournal(lineId: string, proposalId?: string): Promise<Entries>;
  // Insert once by key. A repeat may acknowledge the same bytes but cannot replace them.
  appendJournal(
    lineId: string,
    write: AssistantJournalRecord,
    append: AssistantJournalAppend,
  ): Promise<boolean>;
  now(): number;
  newId(): string;
}

interface Preview {
  readonly token: string;
  readonly scope: AssistantKrScope;
  readonly proposal: Proposal;
  readonly snapshot: AssistantKrSnapshot;
  readonly approvedValue: string;
}

function sameScope(scope: AssistantKrScope, current: AssistantKrScope | undefined): boolean {
  return (
    !!scope.lineId.trim() &&
    !!scope.profileId.trim() &&
    Number.isSafeInteger(scope.generation) &&
    scope.generation >= 0 &&
    scope.lineId === current?.lineId &&
    scope.profileId === current.profileId &&
    scope.generation === current.generation
  );
}

function liveKr(key: string, bytes: string | undefined): boolean {
  if (bytes === undefined) return false;
  const decoded = decodeRecord(key, bytes);
  return decoded.ok && 'kind' in decoded.value && decoded.value.kind === 'kr';
}

function currentKr(snapshot: ReadSnapshot, key: string): AssistantKrSnapshot | undefined {
  const { entries, unreadKeys, readOnlyReason } = snapshot;
  const bytes = entries[key];
  const wipeBytes = entries[WIPE_KEY];
  if (
    readOnlyReason ||
    unreadKeys?.includes(key) ||
    unreadKeys?.includes(WIPE_KEY) ||
    (wipeBytes !== undefined && !decodeRecord(WIPE_KEY, wipeBytes).ok) ||
    bytes === undefined ||
    !liveKr(key, bytes)
  ) {
    return undefined;
  }
  return { bytes, wipeBytes };
}

// For preflight sizing only. Every valid decision UUID has the same encoded length.
const PREFLIGHT_DECISION_VER = '00000000-0000-4000-8000-000000000000';

export function createAssistantKrCoordinator(ports: AssistantKrPorts) {
  const pending = new Map<string, { preview?: Preview }>();
  const isCurrent = (scope: AssistantKrScope) => sameScope(scope, ports.getVerifiedScope());

  async function inScope<Value>(
    requested: AssistantKrScope,
    run: (scope: AssistantKrScope) => Promise<Value>,
  ): Promise<Value | undefined> {
    const scope = { ...requested };
    try {
      if (!isCurrent(scope)) return undefined;
      const result = await run(scope);
      return isCurrent(scope) ? result : undefined;
    } catch {
      return undefined;
    }
  }

  async function readJournal(
    scope: AssistantKrScope,
    proposalId?: string,
  ): Promise<Entries | undefined> {
    if (!isCurrent(scope)) return undefined;
    const journal = await ports.readJournal(scope.lineId, proposalId);
    return isCurrent(scope) ? journal : undefined;
  }

  async function appendAndRead(
    scope: AssistantKrScope,
    write: AssistantJournalRecord,
    append: AssistantJournalAppend,
  ) {
    if (!isCurrent(scope)) return undefined;
    try {
      await ports.appendJournal(scope.lineId, write, append);
    } catch {
      // A lost response can follow a completed append. Trust the readback.
    }
    return readJournal(scope, append.proposalId);
  }

  async function readKr(scope: AssistantKrScope, key: string) {
    if (!isCurrent(scope) || !isRecordKeyOfKind(key, 'kr')) return undefined;
    const snapshot = await ports.readSnapshot(key);
    return isCurrent(scope) ? currentKr(snapshot, key) : undefined;
  }

  async function loadProposal(scope: AssistantKrScope, proposalId: string) {
    if (!isUuid(proposalId)) return undefined;
    const journal = await readJournal(scope, proposalId);
    return journal && readProposal(journal, scope.lineId, proposalId);
  }

  async function loadApproval(scope: AssistantKrScope, proposalId: string, approvedValue: string) {
    if (typeof approvedValue !== 'string' || !approvedValue.trim()) return undefined;
    const proposal = await loadProposal(scope, proposalId);
    if (!openProposal(proposal)) return undefined;
    const snapshot = await readKr(scope, proposal.offered.krRef);
    if (!snapshot) return undefined;
    const write = buildDecisionWrite(
      proposal,
      { status: 'approved', approvedValue },
      PREFLIGHT_DECISION_VER,
      ports.now(),
    );
    return write ? { proposal, snapshot } : undefined;
  }

  async function storeDecision(scope: AssistantKrScope, prepared: AssistantPreparedDecision) {
    const { offered, decision } = prepared;
    const stored = await appendAndRead(scope, decision, { kind: 'decision', ...prepared });
    return stored?.[decision.key] === decision.value && stored[offered.key] === offered.value;
  }

  function registerOfferedExact(
    scope: AssistantKrScope,
    input: unknown,
  ): Promise<AssistantRegisteredOffer | undefined> {
    return inScope(scope, async (active) => {
      const offer = readOfferedMeasurement(input);
      if (!offer) return undefined;
      const { krRef, quoteRef, turnId, value } = offer;
      const proposalId = await assistantOfferedId(active.lineId, turnId, krRef, quoteRef);
      if (!isCurrent(active)) return undefined;
      const owner = await ports.readOwnerTurn(turnId, krRef);
      if (
        !owner ||
        !isCurrent(active) ||
        !sameScope(active, owner.scope) ||
        typeof owner.text !== 'string' ||
        recordByteLength(owner.text) > MAX_RECORD_BYTES ||
        !matchesOwnerMeasurement(owner.text, quoteRef, value)
      ) {
        return undefined;
      }
      const admittedBytes = owner.krEntries[krRef];
      const key = `${OFFERED_PREFIX}${proposalId}` as const;
      const initial = await readJournal(active, proposalId);
      if (!initial || admittedBytes === undefined) return undefined;
      let first = initial[key];
      // Byte equality also covers the version, closure fields and history.
      const snapshot = await readKr(active, krRef);
      if (snapshot?.bytes !== admittedBytes) return undefined;

      const body: Omit<AssistantOfferedRecord, 'ver'> = {
        ...offer,
        kind: 'offered',
        v: MODEL_VERSION,
        proposalId,
        lineId: active.lineId,
      };
      if (first === undefined) {
        const record: AssistantOfferedRecord = { ...body, ver: ports.newId() };
        const proposed = canonicalJson(record);
        if (!decodeAssistantKrRecord(key, proposed).ok) return undefined;
        const offered = { key, value: proposed };
        first = (
          await appendAndRead(active, offered, {
            kind: 'offered',
            proposalId,
            offered,
            snapshot,
          })
        )?.[key];
      }
      if (first === undefined) return undefined;
      const stored = readCanonical(key, first);
      if (stored?.kind !== 'offered') return undefined;
      // In a race, compare with the persisted winner, ignoring time and version.
      return canonicalJson({ ...body, at: stored.at, ver: stored.ver }) === first
        ? { proposalId, offered: { key, value: first } }
        : undefined;
    });
  }

  return {
    registerOfferedExact,
    async registerOffered(scope: AssistantKrScope, input: unknown): Promise<string | undefined> {
      return (await registerOfferedExact(scope, input))?.proposalId;
    },

    readMeasurementSnapshot(scope: AssistantKrScope, krRef: string) {
      return inScope(scope, (active) => readKr(active, krRef));
    },

    readProposalState(
      scope: AssistantKrScope,
      proposalId: string,
    ): Promise<AssistantKrProposalState | undefined> {
      return inScope(scope, async (active) => {
        const proposal = await loadProposal(active, proposalId);
        return proposal && exactProposal(proposal);
      });
    },

    prepareDecision(scope: AssistantKrScope, input: AssistantDecisionInput) {
      return inScope(scope, async (active) => {
        const { proposalId, ver, at, status } = input;
        const proposal = await loadProposal(active, proposalId);
        if (!openProposal(proposal) || proposal.decision?.status === status) return undefined;
        if (status === 'approved') {
          const snapshot = await readKr(active, proposal.offered.krRef);
          if (!sameSnapshot(input.snapshot, snapshot)) return undefined;
          return prepareDecisionWrite(
            proposal,
            { status, approvedValue: input.approvedValue },
            ver,
            at,
            snapshot,
          );
        }
        return prepareDecisionWrite(proposal, { status }, ver, at);
      });
    },

    async appendDecision(
      scope: AssistantKrScope,
      prepared: AssistantPreparedDecision,
    ): Promise<boolean> {
      return (
        (await inScope(scope, async (active) => {
          const { proposalId, decision, offered, previousDecision, snapshot } = prepared;
          const record = readCanonical(decision.key, decision.value);
          const proposal = await loadProposal(active, proposalId);
          if (record?.kind !== 'decision' || !proposal || record.proposalId !== proposalId)
            return false;
          const current = exactProposal(proposal);
          if (!sameRecord(offered, current.offered)) return false;
          if (record.status === 'approved') {
            if (!sameSnapshot(snapshot, await readKr(active, proposal.offered.krRef))) return false;
          } else if (snapshot !== undefined) return false;
          if (sameRecord(decision, current.decision)) return true;
          if (
            !openProposal(proposal) ||
            !sameRecord(previousDecision, current.decision) ||
            proposal.decision?.status === record.status
          )
            return false;
          const resolution =
            record.status === 'approved'
              ? { status: record.status, approvedValue: record.approvedValue }
              : { status: record.status };
          const exact = prepareDecisionWrite(proposal, resolution, record.ver, record.at, snapshot);
          return !!exact && sameRecord(decision, exact.decision) && storeDecision(active, exact);
        })) ?? false
      );
    },

    async canPrepareApproval(
      scope: AssistantKrScope,
      proposalId: string,
      approvedValue: string,
    ): Promise<boolean> {
      const approval = await inScope(scope, (active) =>
        loadApproval(active, proposalId, approvedValue),
      );
      return approval !== undefined;
    },

    prepareApproval(
      scope: AssistantKrScope,
      proposalId: string,
      approvedValue: string,
    ): Promise<string | undefined> {
      return inScope(scope, async (active) => {
        if (!isUuid(proposalId)) return undefined;
        const request: { preview?: Preview } = {};
        pending.set(proposalId, request);
        try {
          const approval = await loadApproval(active, proposalId, approvedValue);
          if (!approval || pending.get(proposalId) !== request) return undefined;

          const token = ports.newId();
          if (!isUuid(token) || !isCurrent(active)) return undefined;
          request.preview = { token, scope: active, ...approval, approvedValue };
          return token;
        } finally {
          if (!request.preview && pending.get(proposalId) === request) pending.delete(proposalId);
        }
      });
    },

    async approve(scope: AssistantKrScope, token: string): Promise<boolean> {
      const row = [...pending.entries()].find(([, request]) => request.preview?.token === token);
      const preview = row?.[1].preview;
      if (!row || !preview) return false;
      const [proposalId] = row;
      pending.delete(proposalId);
      return (
        (await inScope(scope, async (active) => {
          if (!sameScope(active, preview.scope)) return false;
          const proposal = await loadProposal(active, proposalId);
          if (
            !openProposal(proposal) ||
            proposal.offeredBytes !== preview.proposal.offeredBytes ||
            proposal.decisionBytes !== preview.proposal.decisionBytes
          ) {
            return false;
          }
          const snapshot = await readKr(active, proposal.offered.krRef);
          if (!sameSnapshot(preview.snapshot, snapshot)) return false;
          const prepared = prepareDecisionWrite(
            proposal,
            { status: 'approved', approvedValue: preview.approvedValue },
            ports.newId(),
            ports.now(),
            snapshot,
          );
          return !!prepared && storeDecision(active, prepared);
        })) ?? false
      );
    },

    async decide(
      scope: AssistantKrScope,
      proposalId: string,
      status: UnapprovedDecision,
    ): Promise<boolean> {
      if (!isUnapprovedDecision(status)) return false;
      return (
        (await inScope(scope, async (active) => {
          const proposal = await loadProposal(active, proposalId);
          if (!openProposal(proposal) || proposal.decision?.status === status) return false;
          const prepared = prepareDecisionWrite(proposal, { status }, ports.newId(), ports.now());
          return !!prepared && storeDecision(active, prepared);
        })) ?? false
      );
    },

    async readHistory(scope: AssistantKrScope) {
      return (
        (await inScope(scope, async (active) => {
          const journal = await readJournal(active);
          if (!journal) return [];
          return Object.keys(journal)
            .filter((key) => key.startsWith(OFFERED_PREFIX))
            .flatMap((key) => {
              const proposalId = key.slice(OFFERED_PREFIX.length);
              const proposal = readProposal(journal, active.lineId, proposalId);
              if (!proposal) return [];
              const { offered, decision } = proposal;
              return [{ proposalId, offered, ...(decision && { decision }) }];
            });
        })) ?? []
      );
    },
  };
}
