import type {
  JournalDraftConnectionV1,
  JournalDraftGrantV1,
  JournalDraftOperationV1,
  JournalProfileBindingV1,
  JournalProfileCapabilityV1,
  JournalViewApiV1,
} from '@super-productivity/plugin-api';
import { vi } from 'vitest';

export const journalDraftDatabaseName = 'sp-telos-drafts';

export function createJournalViewApi(
  factory: Pick<IDBFactory, 'open'>,
  current: () => JournalProfileCapabilityV1,
) {
  const databases = new Map<JournalProfileBindingV1, Promise<IDBDatabase>>();
  const reservations = new Map<
    JournalDraftGrantV1,
    { binding: JournalProfileBindingV1; operation: JournalDraftOperationV1; db: IDBDatabase }
  >();
  let nextGrant = 0;
  function isAdmitted(admitted: JournalProfileBindingV1) {
    const capability = current();
    return capability.state === 'ready' && capability.binding === admitted;
  }
  const getJournalCaptureState = vi.fn<JournalViewApiV1['getJournalCaptureState']>();
  const getJournalSaveReceipt = vi.fn<JournalViewApiV1['getJournalSaveReceipt']>();
  const api = {
    getJournalProfileCapability: () => Promise.resolve(current()),
    async openJournalDraftConnection(admitted) {
      if (!isAdmitted(admitted)) return null;
      if (!databases.has(admitted)) {
        const opening = factory.open(journalDraftDatabaseName);
        databases.set(
          admitted,
          new Promise<IDBDatabase>((resolve) => {
            opening.onsuccess = () => {
              resolve(opening.result);
            };
          }),
        );
      }
      await databases.get(admitted);
      return isAdmitted(admitted) ? (`connection-${admitted}` as JournalDraftConnectionV1) : null;
    },
    reserveJournalDraftGrant: vi.fn<JournalViewApiV1['reserveJournalDraftGrant']>(
      async (admitted, opened, operation) => {
        const db = await databases.get(admitted);
        if (!db || !isAdmitted(admitted) || opened !== `connection-${admitted}`) return null;
        const grant = `grant-${String(++nextGrant)}` as JournalDraftGrantV1;
        reservations.set(grant, { binding: admitted, operation, db });
        return grant;
      },
    ),
    consumeJournalDraftGrant(admitted, reserved) {
      const next = reservations.get(reserved);
      if (!next || next.binding !== admitted || !isAdmitted(admitted)) return null;
      reservations.delete(reserved);
      const reads = ['read', 'list', 'wipe-snapshot'];
      return next.db.transaction(
        'drafts',
        reads.includes(next.operation.kind) ? 'readonly' : 'readwrite',
      );
    },
    releaseJournalDraftGrant: vi.fn<JournalViewApiV1['releaseJournalDraftGrant']>(() =>
      Promise.resolve('settled'),
    ),
    reportJournalDraftGrant: vi.fn<JournalViewApiV1['reportJournalDraftGrant']>(() =>
      Promise.resolve('settled'),
    ),
    getJournalCaptureState,
    getJournalSaveReceipt,
    isJournalReceiptBindingCurrent(admitted) {
      const capability = current();
      return (
        capability.state === 'ready' &&
        capability.sync === 'ready' &&
        capability.binding === admitted
      );
    },
  } satisfies JournalViewApiV1;
  return api;
}
