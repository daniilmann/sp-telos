import type { Draft, DraftTransactionRunner } from './draft-store';
import type { WIPE_VERSION_KEY } from './draft-wipe';

export const STORE_NAME = 'drafts';
export const FLUSH_TIMEOUT_MS = 5000;
const BYTE_LIMIT = 1024 * 1024;
const encoder = new TextEncoder();
type PutGuard = { claim: () => boolean } | { replace: (stored: unknown) => boolean };

export function transact<T>(
  transaction: IDBTransaction,
  start: (store: IDBObjectStore) => () => T,
) {
  return new Promise<T>((resolve, reject) => {
    transaction.onabort = () => {
      reject(transaction.error ?? new Error('Draft transaction aborted'));
    };
    const result = start(transaction.objectStore(STORE_NAME));
    transaction.oncomplete = () => {
      resolve(result());
    };
  });
}

function draftBytes(value: unknown): number {
  // The other stored value is the wipe version, a string outside the draft budget.
  return value === undefined || typeof value === 'string'
    ? 0
    : encoder.encode(JSON.stringify(value)).byteLength;
}

export function putDraft(
  transaction: IDBTransaction,
  store: IDBObjectStore,
  key: string,
  draft: Draft,
  guard: PutGuard,
): void {
  // Overlapping readwrite transactions on this store run serially, even across connections.
  const rows: IDBRequest<unknown[]> = store.getAll();
  const previous: IDBRequest<unknown> = store.get(key);
  previous.onsuccess = () => {
    try {
      if ('claim' in guard && (!guard.claim() || previous.result !== undefined)) {
        transaction.abort();
        return;
      }
      if ('replace' in guard && !guard.replace(previous.result)) return;
      const total = rows.result.reduce<number>((sum, row) => sum + draftBytes(row), 0);
      if (total - draftBytes(previous.result) + draftBytes(draft) <= BYTE_LIMIT) {
        if ('claim' in guard) store.add(draft, key);
        else store.put(draft, key);
        return;
      }
    } catch {
      // Serialization or a synchronous put error also leaves the intent pending.
    }
    transaction.abort();
  };
}

export function claimDraft(
  run: DraftTransactionRunner,
  key: string,
  draft: Draft,
  applicable: () => boolean,
): Promise<boolean> {
  return new Promise((resolve) => {
    let transaction: IDBTransaction | undefined;
    let expired = false;
    const finish = (committed: boolean) => {
      clearTimeout(timer);
      resolve(committed);
    };
    const timer = setTimeout(() => {
      expired = true;
      try {
        transaction?.abort();
      } catch {
        // A completed transaction cannot be aborted; leave its source intact.
      }
      finish(false);
    }, FLUSH_TIMEOUT_MS);
    void run({ kind: 'claim', key }, (opened) => {
      transaction = opened;
      if (expired || !applicable()) {
        opened.abort();
        return Promise.resolve(false);
      }
      return transact(opened, (store) => {
        putDraft(opened, store, key, draft, { claim: () => !expired && applicable() });
        return () => true;
      });
    }).then(finish, () => {
      finish(false);
    });
  });
}

export async function markEmptyDraftStore(
  run: DraftTransactionRunner,
  key: typeof WIPE_VERSION_KEY,
  version: string,
  expected: string | undefined,
  current: () => boolean,
): Promise<void> {
  let transaction: IDBTransaction | undefined;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      try {
        transaction?.abort();
      } catch {
        /* Already completed. */
      }
      resolve();
    }, FLUSH_TIMEOUT_MS);
  });
  try {
    await Promise.race([
      timeout,
      run({ kind: 'wipe-mark', key }, (tx) => {
        transaction = tx;
        if (expired || !current()) {
          tx.abort();
          return Promise.resolve();
        }
        return markInTransaction(tx, key, version, expected, () => !expired && current());
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function markInTransaction(
  tx: IDBTransaction,
  key: string,
  version: string,
  expected: string | undefined,
  current: () => boolean,
): Promise<void> {
  return transact(tx, (store) => {
    const keys = store.getAllKeys();
    const marker: IDBRequest<unknown> = store.get(key);
    marker.onsuccess = () => {
      try {
        if (!current() || marker.result !== expected || keys.result.some((row) => row !== key))
          return;
        store.put(version, key).onsuccess = () => {
          if (!current()) tx.abort();
        };
      } catch {
        tx.abort();
      }
    };
    return () => undefined;
  });
}
