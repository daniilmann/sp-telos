import {
  DECISION_PREFIX,
  isUnapprovedDecision,
  OFFERED_PREFIX,
  readOfferedMeasurement,
  type AssistantDecision,
  type AssistantDecisionRecord,
  type AssistantOfferedRecord,
  type UnapprovedDecision,
} from '../core/assistant-kr-records';
import { matchesOwnerMeasurement } from '../core/assistant-kr-quote';
import {
  canonicalJson,
  decodeAssistantKrRecord,
  decodeRecord,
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
type JournalWrite = { readonly key: string; readonly value: string };

export interface AssistantKrPorts {
  getVerifiedScope(): AssistantKrScope | undefined;
  readOwnerTurn(turnId: string): Promise<
    | {
        readonly scope: AssistantKrScope;
        readonly text: string;
        readonly krEntries: Entries;
      }
    | undefined
  >;
  readSnapshot(): Promise<ReadSnapshot>;
  readJournal(lineId: string): Promise<Entries>;
  // Insert once by key. A repeat may acknowledge the same bytes but cannot replace them.
  appendJournal(lineId: string, write: JournalWrite): Promise<boolean>;
  now(): number;
  newId(): string;
}

interface Proposal {
  readonly offered: AssistantOfferedRecord;
  readonly offeredBytes: string;
  readonly decision?: AssistantDecisionRecord;
  readonly decisionBytes?: string;
}

interface KrSnapshot {
  readonly bytes: string;
  readonly wipeBytes: string | undefined;
}

interface Preview {
  readonly token: string;
  readonly scope: AssistantKrScope;
  readonly proposal: Proposal;
  readonly snapshot: KrSnapshot;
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

function currentKr(snapshot: ReadSnapshot, key: string): KrSnapshot | undefined {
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

function readCanonical(key: string, bytes: string) {
  const record = decodeAssistantKrRecord(key, bytes);
  return record.ok && canonicalJson(record.value) === bytes ? record.value : undefined;
}

function readProposal(journal: Entries, lineId: string, id: string): Proposal | undefined {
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

function openProposal(proposal: Proposal | undefined): proposal is Proposal {
  return proposal !== undefined && (!proposal.decision || proposal.decision.status === 'deferred');
}

// For preflight sizing only. Every valid decision UUID has the same encoded length.
const PREFLIGHT_DECISION_VER = '00000000-0000-4000-8000-000000000000';

function buildDecisionWrite(
  proposal: Proposal,
  resolution: AssistantDecision,
  ver: string,
  at: number,
): JournalWrite | undefined {
  const { offered, decision } = proposal;
  const key = DECISION_PREFIX + (decision?.ver ?? offered.proposalId);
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
  const value = canonicalJson(record);
  return decodeAssistantKrRecord(key, value).ok ? { key, value } : undefined;
}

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

  async function readJournal(scope: AssistantKrScope): Promise<Entries | undefined> {
    if (!isCurrent(scope)) return undefined;
    const journal = await ports.readJournal(scope.lineId);
    return isCurrent(scope) ? journal : undefined;
  }

  async function appendAndRead(scope: AssistantKrScope, write: JournalWrite) {
    if (!isCurrent(scope)) return undefined;
    try {
      await ports.appendJournal(scope.lineId, write);
    } catch {
      // A lost response can follow a completed append. Trust the readback.
    }
    return readJournal(scope);
  }

  async function readKr(scope: AssistantKrScope, key: string) {
    if (!isCurrent(scope)) return undefined;
    const snapshot = await ports.readSnapshot();
    return isCurrent(scope) ? currentKr(snapshot, key) : undefined;
  }

  async function loadProposal(scope: AssistantKrScope, proposalId: string) {
    if (!isUuid(proposalId)) return undefined;
    const journal = await readJournal(scope);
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

  async function storeDecision(
    scope: AssistantKrScope,
    proposal: Proposal,
    resolution: AssistantDecision,
  ) {
    const { offered, decision } = proposal;
    const ver = ports.newId();
    const at = ports.now();
    if (ver === offered.proposalId || ver === decision?.ver) return false;
    const write = buildDecisionWrite(proposal, resolution, ver, at);
    if (!write) return false;
    const stored = await appendAndRead(scope, write);
    return (
      stored?.[write.key] === write.value &&
      stored[OFFERED_PREFIX + offered.proposalId] === proposal.offeredBytes
    );
  }

  return {
    registerOffered(scope: AssistantKrScope, input: unknown): Promise<string | undefined> {
      return inScope(scope, async (active) => {
        const offer = readOfferedMeasurement(input);
        if (!offer) return undefined;
        const { krRef, quoteRef, turnId, value } = offer;
        const proposalId = await assistantOfferedId(active.lineId, turnId, krRef, quoteRef);
        if (!isCurrent(active)) return undefined;
        const owner = await ports.readOwnerTurn(turnId);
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
        const key = OFFERED_PREFIX + proposalId;
        const initial = await readJournal(active);
        if (!initial || admittedBytes === undefined) return undefined;
        let first = initial[key];
        // Byte equality also covers the version, closure fields and history.
        if ((await readKr(active, krRef))?.bytes !== admittedBytes) return undefined;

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
          first = (await appendAndRead(active, { key, value: proposed }))?.[key];
        }
        if (first === undefined) return undefined;
        const stored = readCanonical(key, first);
        if (stored?.kind !== 'offered') return undefined;
        // In a race, compare with the persisted winner, ignoring time and version.
        return canonicalJson({ ...body, at: stored.at, ver: stored.ver }) === first
          ? proposalId
          : undefined;
      });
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
          if (
            !snapshot ||
            snapshot.bytes !== preview.snapshot.bytes ||
            snapshot.wipeBytes !== preview.snapshot.wipeBytes
          ) {
            return false;
          }
          return storeDecision(active, proposal, {
            status: 'approved',
            approvedValue: preview.approvedValue,
          });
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
          return storeDecision(active, proposal, { status });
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
