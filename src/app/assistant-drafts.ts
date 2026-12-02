import { isObject, isRecordKeyOfKind, MAX_RECORD_BYTES, recordByteLength } from '../core/records';
import {
  connectAssistantKr,
  connectAssistantKrReadDocument,
  incompleteAssistantKrHistory,
  type AssistantKrDocumentRequest,
  type AssistantKrDocumentResponse,
  type AssistantKrHostPort,
  type AssistantKrReadDocumentPort,
} from '../platform/assistant-kr-document';
import type { VerifiedKrEvidencePort } from '../platform/assistant-kr-read';
import { createDraftStore, type DraftStore } from '../platform/draft-store';
import type { AssistantKrScope } from './assistant-kr-proposals';

export interface AssistantDraftScope {
  readonly profileId: string;
  readonly generation: number;
  readonly lineId?: string;
}

export interface AssistantOwnerInput {
  readonly text: string;
  readonly krRef?: string;
}

export type AssistantDraftReadResult =
  | { readonly status: 'found'; readonly input: AssistantOwnerInput }
  | { readonly status: 'occupied' }
  | { readonly status: 'missing' }
  | { readonly status: 'failed' };

interface DraftPorts {
  readonly drafts: DraftStore;
  readonly now: () => number;
  readonly getVerifiedScope: () => AssistantDraftScope | undefined;
  readonly verifyOwnerInput: (
    scope: AssistantDraftScope,
    input: AssistantOwnerInput,
  ) => Promise<boolean>;
}

function ownerInput(value: unknown): AssistantOwnerInput | undefined {
  if (!isObject(value)) return undefined;
  const keys = Object.keys(value);
  if (!keys.includes('text') || keys.some((key) => key !== 'text' && key !== 'krRef')) {
    return undefined;
  }
  const { text, krRef } = value;
  if (typeof text !== 'string' || !text.trim() || recordByteLength(text) > MAX_RECORD_BYTES) {
    return undefined;
  }
  if (!keys.includes('krRef')) return { text };
  return isRecordKeyOfKind(krRef, 'kr') ? { text, krRef } : undefined;
}

function sameScope(scope: AssistantDraftScope, current: AssistantDraftScope | undefined) {
  return (
    scope.profileId.length > 0 &&
    Number.isSafeInteger(scope.generation) &&
    scope.generation >= 0 &&
    scope.profileId === current?.profileId &&
    scope.generation === current.generation
  );
}

function draftKey(scope: AssistantDraftScope) {
  return `assistant-draft:${scope.profileId}`;
}

export function createAssistantDrafts({
  drafts,
  now,
  getVerifiedScope,
  verifyOwnerInput,
}: DraftPorts) {
  let issued = 0;
  const latest = new Map<string, number>();
  const isCurrent = (scope: AssistantDraftScope) => sameScope(scope, getVerifiedScope());

  async function admitted(scope: AssistantDraftScope, input: AssistantOwnerInput) {
    try {
      return await verifyOwnerInput(scope, input);
    } catch {
      return false;
    }
  }

  async function readResult(
    scope: AssistantDraftScope,
    krRef?: string,
  ): Promise<AssistantDraftReadResult> {
    if (!isCurrent(scope)) return { status: 'missing' };
    const key = draftKey(scope);
    const order = latest.get(key);
    try {
      if (!(await drafts.flush()).ok) return { status: 'failed' };
      if (!isCurrent(scope)) return { status: 'missing' };
      const { failed, value } = await drafts.read(key);
      if (failed) return { status: 'failed' };
      if (value?.baseVer !== String(scope.generation)) return { status: 'missing' };
      const input = ownerInput(value.fields);
      if (!input || !(await verifyOwnerInput(scope, input))) {
        return { status: 'missing' };
      }
      if (!isCurrent(scope) || latest.get(key) !== order) return { status: 'missing' };
      return input.krRef === krRef ? { status: 'found', input } : { status: 'occupied' };
    } catch {
      return { status: 'failed' };
    }
  }

  return {
    async save(scope: AssistantDraftScope, value: unknown): Promise<boolean> {
      const input = ownerInput(value);
      if (!input || !isCurrent(scope)) return false;
      const key = draftKey(scope);
      const order = ++issued;
      if (!(await admitted(scope, input)) || !isCurrent(scope) || order < (latest.get(key) ?? 0)) {
        return false;
      }
      latest.set(key, order);
      drafts.write(key, { fields: { ...input }, baseVer: String(scope.generation), at: now() });
      return (await drafts.flush()).ok && latest.get(key) === order && isCurrent(scope);
    },
    async read(
      scope: AssistantDraftScope,
      krRef?: string,
    ): Promise<AssistantOwnerInput | undefined> {
      const result = await readResult(scope, krRef);
      return result.status === 'found' ? result.input : undefined;
    },
    readResult,
    async clearAfterWipe(
      scope: AssistantDraftScope,
      throughGeneration = scope.generation,
    ): Promise<boolean> {
      if (
        !isCurrent(scope) ||
        !Number.isSafeInteger(throughGeneration) ||
        throughGeneration < 0 ||
        throughGeneration > scope.generation
      ) {
        return false;
      }
      const key = draftKey(scope);
      // Replaying a prior-generation wipe cannot supersede a save in the active generation.
      const order = throughGeneration === scope.generation ? ++issued : undefined;
      if (order !== undefined) latest.set(key, order);
      const current = () => isCurrent(scope) && (order === undefined || latest.get(key) === order);
      if (!(await drafts.flush()).ok || !current()) return false;
      const { failed, value } = await drafts.read(key);
      if (failed || !current()) return false;
      if (!value || Number(value.baseVer) > throughGeneration) return true;
      const removal = drafts.removeConfirmed(key, value, current, true);
      return (await drafts.flush()).ok && removal?.state === 'removed' && current();
    },
  };
}

// Main sends requests only to the hidden, verified ZIP document. A read returns a
// candidate for Main to re-admit against the current source before restoring it.
export type AssistantDraftRequest = { readonly scope: AssistantDraftScope } & (
  | { readonly operation: 'save'; readonly input: AssistantOwnerInput }
  | { readonly operation: 'read'; readonly krRef?: string }
  | { readonly operation: 'clear-after-wipe'; readonly throughGeneration: number }
);

export type AssistantDraftResponse = boolean | AssistantDraftReadResult;

export interface AssistantDocumentHandler {
  (request: AssistantDraftRequest): Promise<AssistantDraftResponse>;
  <Request extends AssistantKrDocumentRequest>(
    request: Request,
  ): Promise<AssistantKrDocumentResponse<Request>>;
}

export interface AssistantDraftDocumentPort {
  readonly kr?: AssistantKrHostPort;
  connect(handle: AssistantDocumentHandler): void;
}

function connectDraftDocument(port: AssistantDraftDocumentPort) {
  let boundScope: AssistantDraftScope | undefined;
  let boundKrScope: AssistantKrScope | undefined;
  let closed = false;
  const drafts = createAssistantDrafts({
    drafts: createDraftStore(),
    now: Date.now,
    getVerifiedScope: () => boundScope,
    verifyOwnerInput: (scope) => Promise.resolve(sameScope(scope, boundScope)),
  });
  const kr = port.kr && connectAssistantKr(port.kr, () => boundKrScope);
  if (kr) {
    window.addEventListener('pagehide', () => {
      boundKrScope = undefined;
      boundScope = undefined;
      closed = true;
    });
  }
  function handle(request: AssistantDraftRequest): Promise<AssistantDraftResponse>;
  function handle<Request extends AssistantKrDocumentRequest>(
    request: Request,
  ): Promise<AssistantKrDocumentResponse<Request>>;
  async function handle(request: AssistantDraftRequest | AssistantKrDocumentRequest) {
    // Main revokes this document before opening another with a new scope.
    if (!closed) {
      boundScope ??= { ...request.scope };
      const { lineId, profileId, generation } = request.scope;
      if (kr && sameScope(request.scope, boundScope) && lineId?.trim()) {
        boundKrScope ??= { lineId, profileId, generation };
      }
    }
    switch (request.operation) {
      case 'save':
        return drafts.save(request.scope, request.input);
      case 'read':
        return drafts.readResult(request.scope, request.krRef);
      case 'clear-after-wipe':
        return request.throughGeneration < request.scope.generation
          ? drafts.clearAfterWipe(request.scope, request.throughGeneration)
          : false;
      default:
        if (kr) return kr(request);
        if (request.operation === 'kr-read-history') return incompleteAssistantKrHistory;
        return request.operation === 'kr-can-prepare-approval' ||
          request.operation === 'kr-append-decision'
          ? false
          : undefined;
    }
  }

  port.connect(handle);
}

if (typeof window !== 'undefined') {
  const { plannerAssistantKrReadDocument, plannerAssistantKrEvidence, telosAssistantDrafts } =
    window as Window & {
      readonly plannerAssistantKrReadDocument?: AssistantKrReadDocumentPort;
      readonly plannerAssistantKrEvidence?: VerifiedKrEvidencePort;
      readonly telosAssistantDrafts?: AssistantDraftDocumentPort;
    };
  if (plannerAssistantKrReadDocument)
    connectAssistantKrReadDocument(plannerAssistantKrReadDocument, {
      protection: plannerAssistantKrEvidence,
    });
  else if (telosAssistantDrafts) connectDraftDocument(telosAssistantDrafts);
}
