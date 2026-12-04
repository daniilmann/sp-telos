import {
  toAssistantKrDisplayProjection,
  type AssistantKrDisplayProjection,
} from '../core/assistant-kr-display';
import { incompleteKrProjection, type KrProjection } from '../core/assistant-kr-projection';
import {
  readLiveProtectedKr,
  readVerifiedProtectedKr,
  type ProtectedKrRead,
  type ProtectedKrReadPort,
  type VerifiedKrEvidencePort,
} from './assistant-kr-read';
import { createAssistantKrCoordinator, type AssistantKrScope } from '../app/assistant-kr-proposals';
import type {
  AssistantDecisionInput,
  AssistantJournalAppend,
  AssistantJournalRecord,
  AssistantKrProposalState,
  AssistantKrSnapshot,
  AssistantPreparedDecision,
  AssistantRegisteredOffer,
} from '../core/assistant-kr-journal';
import type { AssistantOfferedMeasurement } from '../core/assistant-kr-records';
import { isObject, isUuid, WIPE_KEY } from '../core/records';

// Exposed by the verified document's preload, with every call bound to its live scope.
export interface AssistantKrHostPort {
  readonly protection?: ProtectedKrReadPort;
  // Return a cached turn only while it belongs to the live document and scope.
  readOwnerTurn(
    scope: AssistantKrScope,
    turnId: string,
    krRef: string,
  ): Promise<{ readonly text: string; readonly bytes: string } | undefined>;
  readMeasurementSnapshot(
    scope: AssistantKrScope,
    krRef: string,
  ): Promise<AssistantKrSnapshot | undefined>;
  // Read the first offered and its linked decisions for this proposal only.
  readJournal(
    scope: AssistantKrScope,
    proposalId: string,
  ): Promise<readonly AssistantJournalRecord[] | undefined>;
  // Insert exact canonical bytes once. The host checks the applicable turn,
  // heads and snapshot in its current view before writing.
  appendJournal(scope: AssistantKrScope, append: AssistantJournalAppend): Promise<boolean>;
}

export type AssistantKrDocumentRequest = { readonly scope: AssistantKrScope } & (
  | { readonly operation: 'kr-register-offered'; readonly offer: AssistantOfferedMeasurement }
  | {
      readonly operation: 'kr-can-prepare-approval';
      readonly proposalId: string;
      readonly approvedValue: string;
    }
  | { readonly operation: 'kr-prepare-decision'; readonly input: AssistantDecisionInput }
  | { readonly operation: 'kr-append-decision'; readonly prepared: AssistantPreparedDecision }
  | { readonly operation: 'kr-read-measurement-snapshot'; readonly krRef: string }
  | { readonly operation: 'kr-read-proposal'; readonly proposalId: string }
  | { readonly operation: 'kr-read-history'; readonly proposalId?: string }
);

interface AssistantKrResponses {
  readonly 'kr-register-offered': AssistantRegisteredOffer | undefined;
  readonly 'kr-can-prepare-approval': boolean;
  readonly 'kr-prepare-decision': AssistantPreparedDecision | undefined;
  readonly 'kr-append-decision': boolean;
  readonly 'kr-read-measurement-snapshot': AssistantKrSnapshot | undefined;
  readonly 'kr-read-history': AssistantKrHistory;
  readonly 'kr-read-proposal': AssistantKrProposalState | undefined;
}

export type AssistantKrDocumentResponse<
  Request extends AssistantKrDocumentRequest = AssistantKrDocumentRequest,
> = AssistantKrResponses[Request['operation']];

// Main must still match the response to the request's scope and its current
// local revision before displaying it, with invalidation preceding a new display.
export interface AssistantKrHistory {
  readonly revision: string | null;
  readonly projection: AssistantKrDisplayProjection;
}

export const incompleteAssistantKrHistory: AssistantKrHistory = {
  revision: null,
  projection: incompleteKrProjection,
};

function sameHistoryScope(scope: AssistantKrScope, current: AssistantKrScope | undefined) {
  return (
    current !== undefined &&
    scope.lineId === current.lineId &&
    scope.profileId === current.profileId &&
    scope.generation === current.generation
  );
}

async function readHistory(
  scope: AssistantKrScope,
  proposalId: string | undefined,
  getVerifiedScope: () => AssistantKrScope | undefined,
  readProjection: (lineId: string) => Promise<ProtectedKrRead>,
  present: (projection: KrProjection) => AssistantKrDisplayProjection = (projection) => projection,
): Promise<AssistantKrHistory> {
  const scopeBeforeRead = getVerifiedScope();
  if (!sameHistoryScope(scope, scopeBeforeRead)) return incompleteAssistantKrHistory;
  const { revision, read } = await readProjection(scope.lineId);
  if (getVerifiedScope() !== scopeBeforeRead) return incompleteAssistantKrHistory;
  const projection = read();
  if (projection === incompleteKrProjection) return incompleteAssistantKrHistory;
  const selected =
    proposalId === undefined
      ? projection
      : {
          incomplete: projection.incomplete,
          history: projection.history.filter((row) => row.proposalId === proposalId),
          measurements: projection.measurements.filter((fact) => fact.proposalId === proposalId),
        };
  return { revision, projection: present(selected) };
}

export interface AssistantKrReadDocumentPort {
  connect(handle: (request: unknown) => Promise<AssistantKrHistory>): void;
}

function readDocumentScope(scope: unknown): AssistantKrScope | undefined {
  if (!isObject(scope)) return undefined;
  const { lineId, profileId, generation } = scope;
  if (
    typeof lineId !== 'string' ||
    !lineId.trim() ||
    typeof profileId !== 'string' ||
    !profileId.trim() ||
    typeof generation !== 'number' ||
    !Number.isSafeInteger(generation) ||
    generation < 0
  )
    return undefined;
  return { lineId, profileId, generation };
}

export function connectAssistantKrReadDocument(
  port: AssistantKrReadDocumentPort,
  host: { readonly protection: VerifiedKrEvidencePort | undefined },
) {
  let boundScope: AssistantKrScope | undefined;
  let closed = false;
  window.addEventListener(
    'pagehide',
    () => {
      closed = true;
      boundScope = undefined;
    },
    { once: true },
  );
  const { protection } = host;
  port.connect(async (request) => {
    if (closed || !isObject(request) || request.operation !== 'kr-read-history')
      return incompleteAssistantKrHistory;
    const { proposalId } = request;
    const scope = readDocumentScope(request.scope);
    if (!scope || (proposalId !== undefined && !isUuid(proposalId)))
      return incompleteAssistantKrHistory;
    boundScope ??= scope;
    if (!protection) return incompleteAssistantKrHistory;
    return readHistory(
      scope,
      proposalId,
      () => boundScope,
      (lineId) => readVerifiedProtectedKr(protection, lineId),
      toAssistantKrDisplayProjection,
    );
  });
}

export function connectAssistantKr(
  host: AssistantKrHostPort,
  getVerifiedScope: () => AssistantKrScope | undefined,
) {
  const { protection } = host;
  function currentScope(lineId?: string): AssistantKrScope {
    const scope = getVerifiedScope();
    if (!scope || (lineId !== undefined && scope.lineId !== lineId)) {
      throw new Error('Сеанс ассистента завершён.');
    }
    return scope;
  }

  const coordinator = createAssistantKrCoordinator({
    getVerifiedScope,
    async readOwnerTurn(turnId, krRef) {
      const scope = currentScope();
      const turn = await host.readOwnerTurn(scope, turnId, krRef);
      return turn && { scope, text: turn.text, krEntries: { [krRef]: turn.bytes } };
    },
    async readSnapshot(krRef) {
      const snapshot = await host.readMeasurementSnapshot(currentScope(), krRef);
      const entries: Record<string, string> = {};
      if (snapshot) {
        entries[krRef] = snapshot.bytes;
        if (snapshot.wipeBytes !== undefined) entries[WIPE_KEY] = snapshot.wipeBytes;
      }
      return { entries };
    },
    async readJournal(lineId, proposalId) {
      if (proposalId === undefined) throw new Error('Требуется идентификатор предложения.');
      const records = await host.readJournal(currentScope(lineId), proposalId);
      if (records === undefined) throw new Error('Журнал предложений недоступен.');
      return Object.fromEntries(records.map(({ key, value }) => [key, value]));
    },
    appendJournal(lineId, _write, append) {
      return host.appendJournal(currentScope(lineId), append);
    },
    now: Date.now,
    newId: () => crypto.randomUUID(),
  });

  return (request: AssistantKrDocumentRequest): Promise<AssistantKrDocumentResponse> => {
    const { scope } = request;
    switch (request.operation) {
      case 'kr-register-offered':
        return coordinator.registerOfferedExact(scope, request.offer);
      case 'kr-can-prepare-approval':
        return coordinator.canPrepareApproval(scope, request.proposalId, request.approvedValue);
      case 'kr-prepare-decision':
        return coordinator.prepareDecision(scope, request.input);
      case 'kr-append-decision':
        return coordinator.appendDecision(scope, request.prepared);
      case 'kr-read-measurement-snapshot':
        return coordinator.readMeasurementSnapshot(scope, request.krRef);
      case 'kr-read-history':
        return protection
          ? readHistory(scope, request.proposalId, getVerifiedScope, (lineId) =>
              readLiveProtectedKr(protection, lineId),
            )
          : Promise.resolve(incompleteAssistantKrHistory);
      case 'kr-read-proposal':
        return coordinator.readProposalState(scope, request.proposalId);
    }
  };
}
