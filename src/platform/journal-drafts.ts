import type {
  JournalDraftReportV1,
  JournalProfileBindingV1,
  JournalProfileCapabilityV1,
  JournalViewApiV1,
} from '@super-productivity/plugin-api';
import type { JournalAccess } from '../app/journal-model';
import type { JournalFacade } from '../app/journal-delivery';
import { JOURNAL_ENTRY_PREFIX } from '../core/records';
import { createDraftStore, type DraftTransactionRunner } from './draft-store';
import { readJournalWipe, readRecords } from './facade';
import { send, sendJournalApply } from './iframe-messaging';

type ViewApi = Partial<JournalViewApiV1>;
const unavailable = 'Хранилище дневника недоступно.';

export function createJournalHost(api: ViewApi) {
  let binding: JournalProfileBindingV1 | undefined;
  let awaitingFirstCapture = false;
  let firstCaptureScopeClosed = false;
  let capabilityReads = 0;
  let probing: Promise<boolean> | undefined;
  const draftMethods = [
    api.openJournalDraftConnection,
    api.reserveJournalDraftGrant,
    api.consumeJournalDraftGrant,
    api.releaseJournalDraftGrant,
    api.reportJournalDraftGrant,
  ];
  const legacy = [
    api.getJournalProfileCapability,
    api.getJournalCaptureState,
    api.getJournalSaveReceipt,
    ...draftMethods,
  ].every((method) => method === undefined);
  const hasDraftMethods = draftMethods.every((method) => typeof method === 'function');
  const hasCaptureMethods =
    typeof api.getJournalCaptureState === 'function' &&
    typeof api.getJournalSaveReceipt === 'function';

  async function readCapability() {
    ++capabilityReads;
    try {
      if (probing) await probing;
      return await api.getJournalProfileCapability?.();
    } finally {
      --capabilityReads;
    }
  }

  async function syncIsReady(access: Exclude<JournalAccess, 'ready'>) {
    // Leave the binding change to the full refresh that reads the current journal.
    const result = await api.getJournalProfileCapability?.();
    if (
      access === 'memory' &&
      result?.version === 1 &&
      result.state === 'closed' &&
      result.reason !== 'scope'
    )
      awaitingFirstCapture = false;
    return (
      result?.version === 1 &&
      result.state === 'ready' &&
      result.sync === 'ready' &&
      (result.binding === binding || awaitingFirstCapture)
    );
  }

  async function probeSyncReady(access: Exclude<JournalAccess, 'ready'>) {
    if (
      !hasDraftMethods ||
      !hasCaptureMethods ||
      (access === 'memory' && !(awaitingFirstCapture && firstCaptureScopeClosed)) ||
      probing ||
      capabilityReads
    )
      return false;
    probing = syncIsReady(access).catch(() => false);
    try {
      return await probing;
    } finally {
      probing = undefined;
    }
  }

  async function capability(allowFirstCapture = false) {
    let result: JournalProfileCapabilityV1 | undefined;
    try {
      result = await readCapability();
    } finally {
      if (allowFirstCapture)
        firstCaptureScopeClosed =
          result?.version === 1 && result.state === 'closed' && result.reason === 'scope';
    }
    if (result?.version !== 1) return;
    if (result.state === 'closed') {
      // The host also reports scope while it verifies the ordinary network return.
      if (result.reason !== 'scope') awaitingFirstCapture = false;
      return;
    }
    if (binding === undefined) {
      binding = result.binding;
      awaitingFirstCapture = result.sync === 'paused';
    }
    if (result.binding !== binding) {
      if (result.sync === 'paused') awaitingFirstCapture = false;
      if (!allowFirstCapture || !awaitingFirstCapture || result.sync !== 'ready') return;
      binding = result.binding;
    }
    if (result.sync === 'ready') awaitingFirstCapture = false;
    return result;
  }

  async function readAccess(): Promise<JournalAccess> {
    if (!hasDraftMethods) return 'memory';
    const admitted = await capability(hasCaptureMethods);
    if (!admitted) return 'memory';
    return admitted.sync === 'ready' && hasCaptureMethods ? 'ready' : 'local';
  }

  async function currentBinding() {
    const admitted = await capability();
    if (!admitted) throw new Error(unavailable);
    return admitted.binding;
  }

  const runTransaction: DraftTransactionRunner = async (operation, run) => {
    if (!hasDraftMethods) throw new Error(unavailable);
    // Both sync modes allow local grants. A closed scope cannot attest local ownership.
    const admitted = await currentBinding();
    const connection = await api.openJournalDraftConnection?.(admitted);
    if (!connection) throw new Error(unavailable);
    const grant = await api.reserveJournalDraftGrant?.(admitted, connection, operation);
    if (!grant) throw new Error(unavailable);
    let transaction: IDBTransaction | null | undefined;
    try {
      transaction = api.consumeJournalDraftGrant?.(admitted, grant);
    } catch (error) {
      void api.reportJournalDraftGrant?.(admitted, grant, 'open-failed').catch(() => undefined);
      throw error;
    }
    if (!transaction) {
      await api.releaseJournalDraftGrant?.(admitted, grant);
      throw new Error(unavailable);
    }
    const report = (outcome: JournalDraftReportV1) => {
      void api.reportJournalDraftGrant?.(admitted, grant, outcome).catch(() => undefined);
    };
    transaction.addEventListener(
      'complete',
      () => {
        report('complete');
      },
      { once: true },
    );
    transaction.addEventListener(
      'abort',
      () => {
        report('abort');
      },
      { once: true },
    );
    return run(transaction);
  };

  const facade: JournalFacade = {
    read: (keys) => readRecords(keys, { separateWipe: true }),
    readWipe: readJournalWipe,
    submit: sendJournalApply,
    async isApplying(requestId) {
      return (await send({ cmd: 'isApplying', requestId })) === true;
    },
    async readCaptureState(address) {
      const admitted = await currentBinding();
      const state = await api.getJournalCaptureState?.(admitted, address);
      if (!state) throw new Error(unavailable);
      return state;
    },
    async readReceipt(address) {
      const admitted = await currentBinding();
      const reply = await api.getJournalSaveReceipt?.(admitted, address);
      if (!reply) throw new Error(unavailable);
      return {
        reply,
        isBindingCurrent: () => api.isJournalReceiptBindingCurrent?.(admitted) === true,
      };
    },
  };

  const drafts = createDraftStore(undefined, runTransaction);
  return {
    facade,
    drafts,
    knownDrafts: legacy ? createDraftStore() : drafts,
    includesWipeDraft: (key: string) => !legacy || !key.startsWith(JOURNAL_ENTRY_PREFIX),
    readAccess,
    probeSyncReady,
  };
}
