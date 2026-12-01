import type { WeeklyDraftProbe } from './draft-store';

export type WeeklyRemoval = (ownsKey: () => boolean) => Promise<void>;

interface ProbeOptions {
  readonly signal: AbortSignal;
  readonly current: () => boolean;
  readonly isFree: () => boolean;
  readonly matches: (stored: unknown) => boolean;
  readonly enqueue: (removal: WeeklyRemoval) => void;
}

export function createWeeklyDraftProbe(
  database: IDBDatabase,
  storeName: string,
  key: string,
  { signal, current, isFree, matches, enqueue }: ProbeOptions,
): WeeklyDraftProbe {
  if (!current()) return () => undefined;
  return (guard, inspected, failed) => {
    const active = () => !guard.aborted && current();
    if (!active()) return undefined;
    if (!isFree()) {
      inspected({ kind: 'different' });
      return;
    }
    enqueue((ownsKey) => {
      let queued = false;
      const mutation = new Promise<void>((resolve, reject) => {
        const transaction = database.transaction(storeName, 'readwrite');
        let stopping: 'skipped' | 'failed' | undefined;
        const cancel = () => {
          stop('skipped');
        };
        const unsubscribe = () => {
          signal.removeEventListener('abort', cancel);
          guard.removeEventListener('abort', cancel);
        };
        const finish = (event?: Event) => {
          unsubscribe();
          if (event?.type === 'complete' || stopping === 'skipped') resolve();
          else reject(transaction.error ?? new Error('Weekly draft transaction aborted'));
        };
        function stop(outcome: 'skipped' | 'failed'): void {
          if (stopping) return;
          stopping = outcome;
          try {
            transaction.abort();
          } catch {
            finish();
          }
        }
        transaction.oncomplete = finish;
        transaction.onabort = finish;
        signal.addEventListener('abort', cancel);
        guard.addEventListener('abort', cancel);
        try {
          const store = transaction.objectStore(storeName);
          // get() also returns undefined for a stored value. This request runs before get().
          const storedKey = store.getKey(key);
          const stored: IDBRequest<unknown> = store.get(key);
          let inspecting = false;
          stored.onsuccess = () => {
            try {
              if (!active()) {
                cancel();
                return;
              }
              if (!ownsKey()) inspected({ kind: 'different' });
              else if (storedKey.result === undefined) inspected({ kind: 'absent' });
              else if (!matches(stored.result)) inspected({ kind: 'different' });
              else {
                inspecting = true;
                inspected({ kind: 'matched', enqueueDelete });
              }
            } catch {
              if (!queued) stop('failed');
            } finally {
              inspecting = false;
            }
          };
          function enqueueDelete(): boolean {
            if (!inspecting || queued || stopping || !active() || !ownsKey()) return false;
            try {
              store.delete(key);
            } catch (error) {
              stop('failed');
              throw error;
            }
            queued = true;
            // The host closes its guard as soon as the request is queued.
            unsubscribe();
            return true;
          }
        } catch {
          stop('failed');
        }
      });
      return mutation.catch((error: unknown) => {
        if (current() && (queued || !guard.aborted)) failed();
        throw error;
      });
    });
  };
}
