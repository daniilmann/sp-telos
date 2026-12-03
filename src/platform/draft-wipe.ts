import {
  createDraftWipe,
  type DraftWipe,
  type DraftWipeResult,
  type DraftWipeSnapshot,
} from '../app/draft-wipe';
import type { Draft, DraftStore, DraftTransactionRunner } from './draft-store';
import { FLUSH_TIMEOUT_MS, transact } from './draft-store-put';

export const WIPE_VERSION_KEY = 'meta:last-handled-wipe';

function handledVersion(value: unknown) {
  return typeof value === 'string' ? value : undefined;
}

export function createDraftWipeTransactions(
  run: DraftTransactionRunner,
  isDraft: (value: unknown) => value is Draft,
  protectedKey: (key: string) => boolean,
) {
  function snapshotInTransaction(tx: IDBTransaction) {
    return transact(tx, (store) => {
      const values: IDBRequest<unknown[]> = store.getAll();
      const keys = store.getAllKeys();
      return () => {
        let handledVer: string | undefined;
        const rows = keys.result.flatMap((key, index) => {
          const draft = values.result[index];
          if (key === WIPE_VERSION_KEY) handledVer = handledVersion(draft);
          return typeof key === 'string' && key !== WIPE_VERSION_KEY && isDraft(draft)
            ? [{ key, draft }]
            : [];
        });
        return { handledVer, rows };
      };
    });
  }

  async function readWipeSnapshot(): Promise<DraftWipeSnapshot> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiration = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Draft snapshot timed out'));
      }, FLUSH_TIMEOUT_MS);
    });
    try {
      return await Promise.race([
        expiration,
        run({ kind: 'wipe-snapshot' }, snapshotInTransaction),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function conditional(
    tx: IDBTransaction,
    expected: string | undefined,
    key: string,
    change: (store: IDBObjectStore, value: unknown) => void,
  ) {
    return transact<DraftWipeResult>(tx, (store) => {
      let result: DraftWipeResult = 'stale';
      const marker: IDBRequest<unknown> = store.get(WIPE_VERSION_KEY);
      const row: IDBRequest<unknown> = key === WIPE_VERSION_KEY ? marker : store.get(key);
      row.onsuccess = () => {
        if (handledVersion(marker.result) !== expected) return;
        try {
          change(store, row.result);
          result = 'processed';
        } catch {
          tx.abort();
        }
      };
      return () => result;
    });
  }

  return {
    readWipeSnapshot,
    async deleteWipeDraft(
      key: string,
      expected: string | undefined,
      matches: (draft: Draft) => boolean,
      onRemoved?: (draft: Draft) => void,
    ) {
      if (key === WIPE_VERSION_KEY) throw new Error('Reserved draft key');
      let removed: Draft | undefined;
      const result = await run({ kind: 'wipe-delete', key }, (tx) =>
        conditional(tx, expected, key, (store, value) => {
          if (protectedKey(key) || !isDraft(value) || !matches(value)) return;
          store.delete(key);
          removed = value;
        }),
      );
      if (removed && !protectedKey(key)) onRemoved?.(removed);
      return result;
    },
    markWipeHandled(
      expected: string | undefined,
      ver: string,
      applicable: () => boolean = () => true,
    ) {
      const key = WIPE_VERSION_KEY;
      return run({ kind: 'wipe-mark', key }, (tx) =>
        conditional(tx, expected, key, (store) => {
          if (applicable()) store.put(ver, key);
        }),
      );
    },
  };
}

export type DraftWipeTransactions = ReturnType<typeof createDraftWipeTransactions>;

interface Options {
  readonly observedByView?: boolean;
  readonly active?: () => boolean;
  readonly include?: (key: string) => boolean;
  readonly protectedKey?: (key: string) => boolean;
  readonly onChange?: () => void;
  readonly onRemoved?: (key: string, draft: Draft) => void;
}

const controllers = new WeakMap<DraftStore, { controller: DraftWipe; observedByView: boolean }>();

export function draftWipeFor(drafts: DraftStore, options: Options = {}): DraftWipe {
  const existing = controllers.get(drafts);
  if (existing) return existing.controller;
  const controller: DraftWipe = createDraftWipe(
    {
      async readSnapshot() {
        const snapshot = await drafts.readWipeSnapshot();
        return options.include
          ? { ...snapshot, rows: snapshot.rows.filter(({ key }) => options.include?.(key)) }
          : snapshot;
      },
      removeIfCurrent(key, expected, matches) {
        return drafts.deleteWipeDraft(
          key,
          expected,
          (draft) => options.active?.() !== false && !options.protectedKey?.(key) && matches(draft),
          (draft) => options.onRemoved?.(key, draft),
        );
      },
      markHandled: (ver, expected) =>
        drafts.markWipeHandled(
          expected,
          ver,
          () => options.active?.() !== false && controller.applying(ver),
        ),
    },
    options.onChange,
  );
  controllers.set(drafts, { controller, observedByView: options.observedByView ?? false });
  return controller;
}

export async function pendingDraftWipe(drafts: DraftStore, ver: string) {
  const controller = draftWipeFor(drafts);
  if (!controllers.get(drafts)?.observedByView) {
    // A previous empty snapshot can become stale when the marker write failed
    // and a draft was subsequently created under the same wipe version.
    await controller.observe('');
    await controller.observe(ver);
  }
  const wipe = controller.view();
  if (wipe.phase === 'idle') return undefined;
  return wipe.phase === 'question' ? { ver: wipe.ver, count: wipe.count } : { ver, count: 0 };
}
