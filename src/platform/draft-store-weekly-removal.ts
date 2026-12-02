import type { Draft } from './draft-store';

export type WeeklyDraftInspection =
  | { kind: 'absent' }
  | { kind: 'different' }
  | { kind: 'matched'; enqueueDelete: () => boolean };

export type WeeklyRemovalOutcome = 'removed' | 'failed';

export type WeeklyDraftProbe = ((
  signal: AbortSignal,
  inspected: (draft: WeeklyDraftInspection) => undefined,
  failed: () => undefined,
) => undefined) & { queuedRemoval: () => Promise<WeeklyRemovalOutcome> | undefined };

export type WeeklyRemoval = (ownsKey: () => boolean) => Promise<void>;

export interface WeeklyDraftReplacement {
  readonly value: Draft;
  readonly signal: AbortSignal;
  readonly committed: () => void;
}

export type PrepareWeeklyRemoval = (
  key: string,
  expected: Draft,
  isCurrent: () => boolean,
  signal: AbortSignal,
  replacement?: WeeklyDraftReplacement,
) => Promise<WeeklyDraftProbe>;

interface ProbeOptions {
  readonly signal: AbortSignal;
  readonly current: () => boolean;
  readonly isFree: () => boolean;
  readonly matches: (stored: unknown) => boolean;
  readonly enqueue: (removal: WeeklyRemoval) => void;
  readonly replacement?: WeeklyDraftReplacement;
}

export function createWeeklyDraftProbe(
  database: IDBDatabase,
  storeName: string,
  key: string,
  { signal, current, isFree, matches, enqueue, replacement }: ProbeOptions,
): WeeklyDraftProbe {
  let removal: Promise<WeeklyRemovalOutcome> | undefined;
  return Object.assign(inspect, {
    queuedRemoval: () => removal,
  });

  function inspect(...[guard, inspected, failed]: Parameters<WeeklyDraftProbe>): undefined {
    function active(): boolean {
      try {
        return !signal.aborted && !guard.aborted && current();
      } catch {
        return false;
      }
    }
    if (!active() || removal) return;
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
        const cancelReplacement = () => {
          cancel();
        };
        const unsubscribeProof = () => {
          signal.removeEventListener('abort', cancel);
          guard.removeEventListener('abort', cancel);
        };
        let settleRemoval: ((outcome: WeeklyRemovalOutcome) => void) | undefined;
        const finish = (event?: Event) => {
          unsubscribeProof();
          replacement?.signal.removeEventListener('abort', cancelReplacement);
          const completed = event?.type === 'complete';
          if (completed && queued) replacement?.committed();
          settleRemoval?.(completed ? 'removed' : 'failed');
          if (completed || stopping === 'skipped') resolve();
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
        replacement?.signal.addEventListener('abort', cancelReplacement);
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
              // A newer reason keeps its draft while the confirmed intent is removed.
              if (replacement) store.put(replacement.value, key);
              else store.delete(key);
            } catch (error) {
              stop('failed');
              throw error;
            }
            queued = true;
            ({ promise: removal, settle: settleRemoval } = removalCompletion());
            // The host closes its guard as soon as the request is queued.
            unsubscribeProof();
            return true;
          }
        } catch {
          stop('failed');
        }
      });
      return mutation.catch((error: unknown) => {
        if (!queued && active()) failed();
        throw error;
      });
    });
  }
}

function removalCompletion() {
  let settle!: (outcome: WeeklyRemovalOutcome) => void;
  const promise = new Promise<WeeklyRemovalOutcome>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}
