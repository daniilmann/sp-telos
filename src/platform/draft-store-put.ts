import { canonicalJson } from '../core/records';
import type { Draft, DraftRead, DraftTransactionRunner, Pending } from './draft-store';

export const STORE_NAME = 'drafts';
export const FLUSH_TIMEOUT_MS = 5000;
const BYTE_LIMIT = 1024 * 1024;
const encoder = new TextEncoder();
type PutGuard =
  | { claim: (stored: unknown) => boolean; add: boolean }
  | { replace: (stored: unknown) => boolean };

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
  run: DraftTransactionRunner,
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
    }, FLUSH_TIMEOUT_MS);
    void run({ kind: 'claim', key }, (opened) => {
      transaction = opened;
      if (expired || !applicable()) {
        opened.abort();
        return Promise.resolve(false);
      }
      return transact(opened, (store) => {
        putDraft(opened, store, key, draft, {
          claim: (stored) =>
            !expired &&
            applicable() &&
            (replace ? matchesExactDraft(stored, replace) : stored === undefined),
          add: replace === undefined,
        });
        return () => true;
      });
    }).then(finish, () => {
      finish(false);
    });
  });
}

export function sameDraft(observed: Draft | undefined, expected: Draft): boolean {
  return (
    observed?.baseVer === expected.baseVer &&
    observed.intentId === expected.intentId &&
    observed.expectedWipe === expected.expectedWipe &&
    canonicalJson(observed.fields) === canonicalJson(expected.fields)
  );
}

export function mutate(
  transaction: IDBTransaction,
  key: string,
  attempted: Pending,
  applicable: () => boolean,
): Promise<boolean> {
  return transact(transaction, (store) => {
    if (attempted.abandoned) return () => false;
    const { value, condition } = attempted;
    let applied = false;
    const matches = (stored: unknown) =>
      condition !== undefined &&
      (condition.matchTime
        ? matchesExactDraft(stored, condition.expected)
        : isDraft(stored) && sameDraft(stored, condition.expected)) &&
      applicable();
    if (value === undefined && condition) {
      const stored: IDBRequest<unknown> = store.get(key);
      stored.onsuccess = () => {
        try {
          if (!matches(stored.result)) return;
          store.delete(key);
          applied = true;
        } catch {
          transaction.abort();
        }
      };
    } else if (value === undefined) store.delete(key);
    else if (typeof value === 'string') store.put(value, key);
    else
      putDraft(transaction, store, key, value, {
        replace(stored) {
          applied = !condition || matches(stored);
          return applied;
        },
      });
    return () => applied;
  });
}

export function query<T>(
  transaction: IDBTransaction,
  request: (store: IDBObjectStore) => IDBRequest<T>,
) {
  return transact(transaction, (store) => {
    const read = request(store);
    return () => read.result;
  });
}

export function readIntent(
  intent: Pending | undefined,
  failed = intent?.failed ?? false,
): DraftRead {
  const value = isDraft(intent?.value) ? structuredClone(intent.value) : undefined;
  const condition = intent?.condition;
  return condition?.success === 'removed'
    ? { value, failed, confirmedRemoval: condition.outcome }
    : { value, failed };
}
