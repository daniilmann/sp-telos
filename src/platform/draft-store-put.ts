import { canonicalJson } from '../core/records';
import type { Draft } from './draft-store';

const BYTE_LIMIT = 1024 * 1024;
const encoder = new TextEncoder();
type PutGuard =
  | { claim: (stored: unknown) => boolean; add: boolean }
  | { replace: (stored: unknown) => boolean };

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
      if ('claim' in guard && !guard.claim(previous.result)) {
        transaction.abort();
        return;
      }
      if ('replace' in guard && !guard.replace(previous.result)) return;
      const total = rows.result.reduce<number>((sum, row) => sum + draftBytes(row), 0);
      if (total - draftBytes(previous.result) + draftBytes(draft) <= BYTE_LIMIT) {
        if ('claim' in guard && guard.add) store.add(draft, key);
        else store.put(draft, key);
        return;
      }
    } catch {
      // Serialization or a synchronous put error also leaves the intent pending.
    }
    transaction.abort();
  };
}

export function isDraft(value: unknown): value is Draft {
  return (
    value !== null &&
    typeof value === 'object' &&
    'fields' in value &&
    value.fields !== null &&
    typeof value.fields === 'object' &&
    'baseVer' in value &&
    typeof value.baseVer === 'string' &&
    'at' in value &&
    typeof value.at === 'number'
  );
}

export function matchesExactDraft(row: unknown, expected: Draft): boolean {
  return isDraft(row) && row.at === expected.at && canonicalJson(row) === canonicalJson(expected);
}

export function claimDraft(
  connection: Promise<IDBDatabase>,
  storeName: string,
  timeoutMs: number,
  key: string,
  draft: Draft,
  applicable: () => boolean,
  replace?: Draft,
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
    }, timeoutMs);
    void connection
      .then((database) => {
        if (expired || !applicable()) {
          finish(false);
          return;
        }
        transaction = database.transaction(storeName, 'readwrite');
        transaction.oncomplete = () => {
          finish(true);
        };
        transaction.onabort = () => {
          finish(false);
        };
        putDraft(transaction, transaction.objectStore(storeName), key, draft, {
          claim: (stored) =>
            applicable() && (replace ? matchesExactDraft(stored, replace) : stored === undefined),
          add: replace === undefined,
        });
      })
      .catch(() => {
        finish(false);
      });
  });
}
