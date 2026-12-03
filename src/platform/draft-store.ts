import { canonicalJson } from '../core/records';
import type { JournalDraftOperationV1 as DraftOperation } from '@super-productivity/plugin-api';
import {
  claimDraft,
  FLUSH_TIMEOUT_MS,
  markEmptyDraftStore,
  putDraft,
  STORE_NAME,
  transact,
} from './draft-store-put';

import {
  createDraftWipeTransactions,
  WIPE_VERSION_KEY,
  type DraftWipeTransactions,
} from './draft-wipe';

const DATABASE_NAME = 'sp-telos-drafts';

export interface Draft {
  readonly fields: Readonly<Record<string, unknown>>;
  readonly baseVer: string;
  readonly at: number;
  readonly intentId?: string;
  readonly expectedWipe?: string;
}

export type DraftRead = {
  readonly value: Draft | undefined;
  readonly failed: boolean;
  readonly confirmedRemoval?: Readonly<RemovalOutcome>;
};

type Outcome<T> = { state: 'pending' | 'skipped' | T };
type RemovalOutcome = Outcome<'removed'>;

export type FlushResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'failed' | 'timeout'; readonly keys: readonly string[] };

export interface DraftStore extends DraftWipeTransactions {
  read(key: string): Promise<DraftRead>;
  list(): Promise<{ readonly keys: readonly string[]; readonly failed: boolean }>;
  write(key: string, draft: Draft): void;
  abandon(key: string, intentId: string): void;
  remove(key: string): void;
  claim(key: string, draft: Draft): Promise<boolean>;
  markObserved(
    key: string,
    expected: Draft,
    ver: string,
    stillCurrent: () => boolean,
    fields?: Draft['fields'],
  ): Readonly<Outcome<'updated'>> | undefined;
  removeConfirmed(
    key: string,
    expected: Draft,
    stillConfirmed: () => boolean,
    matchTime?: boolean,
  ): Readonly<RemovalOutcome> | undefined;
  flush(): Promise<FlushResult>;
  readWipeVersion(): Promise<string | undefined>;
  writeWipeVersion(version: string): void;
  observeEmptyWipe(version: string, stillCurrent: () => boolean): Promise<void>;
}

type Factory = Pick<IDBFactory, 'open'>;
export type DraftTransactionRunner = <Result>(
  operation: DraftOperation,
  use: (transaction: IDBTransaction) => Promise<Result>,
) => Promise<Result>;
type Value = Draft | string | undefined;

interface Pending {
  readonly value: Value;
  readonly condition: Condition | undefined;
  failed: boolean;
  running: boolean;
  abandoned?: boolean;
}

type Condition = (Guard<'removed'> | Guard<'updated'>) & {
  readonly expected: Draft;
  readonly stillCurrent: () => boolean;
  readonly matchTime: boolean;
};

type Guard<T> = { readonly success: T; readonly outcome: Outcome<T> };

export function sameDraft(observed: Draft | undefined, expected: Draft): boolean {
  return (
    observed?.baseVer === expected.baseVer &&
    observed.intentId === expected.intentId &&
    observed.expectedWipe === expected.expectedWipe &&
    canonicalJson(observed.fields) === canonicalJson(expected.fields)
  );
}

function openDatabase(factory: Factory | undefined, invalidate: () => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = (factory ?? indexedDB).open(DATABASE_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME);
    };
    request.onerror = () => {
      reject(request.error ?? new Error('Draft database open failed'));
    };
    request.onblocked = () => {
      request.onsuccess = () => {
        request.result.close();
      };
      reject(new Error('Draft database open is blocked'));
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onclose = invalidate;
      database.onversionchange = () => {
        database.close();
        invalidate();
      };
      resolve(database);
    };
  });
}

function isDraft(value: unknown): value is Draft {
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

function mutate(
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
      isDraft(stored) &&
      (condition.matchTime
        ? stored.at === condition.expected.at &&
          canonicalJson(stored) === canonicalJson(condition.expected)
        : sameDraft(stored, condition.expected)) &&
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

function query<T>(transaction: IDBTransaction, request: (store: IDBObjectStore) => IDBRequest<T>) {
  return transact(transaction, (store) => {
    const read = request(store);
    return () => read.result;
  });
}

export function createDraftStore(factory?: Factory, runner?: DraftTransactionRunner): DraftStore {
  const pending = new Map<string, Pending>();
  const claims = new Set<string>();
  let writeRevision = 0;
  let connection: Promise<IDBDatabase> | undefined;
  let activeFlush: Promise<FlushResult> | undefined;
  let checkFlush: (() => void) | undefined;
  const run = runner ?? localTransaction;
  const readKinds = new Set(['read', 'list', 'wipe-snapshot']);

  async function localTransaction<T>(
    operation: DraftOperation,
    apply: (tx: IDBTransaction) => Promise<T>,
  ) {
    const mode: IDBTransactionMode = readKinds.has(operation.kind) ? 'readonly' : 'readwrite';
    return apply((await database()).transaction(STORE_NAME, mode));
  }

  function database(): Promise<IDBDatabase> {
    if (connection) return connection;
    const opening = openDatabase(factory, invalidate);
    connection = opening;
    void opening.catch(invalidate);
    return opening;

    function invalidate(): void {
      if (connection === opening) connection = undefined;
    }
  }

  async function persist(key: string, attempted: Pending): Promise<void> {
    attempted.running = true;
    const { condition } = attempted;
    const applicable = () =>
      pending.get(key) === attempted && !attempted.abandoned && condition?.stillCurrent() === true;
    try {
      const mutation = condition ? 'update' : 'write';
      const kind = attempted.value === undefined ? 'remove' : mutation;
      const operation: DraftOperation =
        key === WIPE_VERSION_KEY ? { kind: 'wipe-mark', key } : { kind, key };
      // Even a skipped retry must settle after flush has registered the active promise.
      const applied = await (!condition || applicable()
        ? run(operation, (tx) => mutate(tx, key, attempted, applicable))
        : false);
      if (condition) condition.outcome.state = applied ? condition.success : 'skipped';
    } catch {
      const latest = pending.get(key);
      const revoked = latest === attempted && condition?.stillCurrent() === false;
      if (condition && (revoked || latest !== attempted)) {
        condition.outcome.state = 'skipped';
      }
      if (revoked || latest?.abandoned) pending.delete(key);
      else if (latest) {
        latest.running = false;
        latest.failed = true;
      }
      checkFlush?.();
      return;
    }

    const latest = pending.get(key);
    // Retire the completed attempt or an abandoned successor.
    if (latest === attempted || latest?.abandoned) pending.delete(key);
    else if (latest) {
      latest.failed = false;
      void persist(key, latest);
    }
    checkFlush?.();
  }

  function enqueue(key: string, value: Value, condition?: Condition): void {
    writeRevision++;
    const previous = pending.get(key);
    if (previous?.condition && !previous.running) previous.condition.outcome.state = 'skipped';
    const intent = {
      value,
      condition,
      failed: previous?.failed ?? false,
      running: previous?.running ?? false,
    };
    pending.set(key, intent);
    if (!intent.running) void persist(key, intent);
  }

  function flush(): Promise<FlushResult> {
    // Concurrent calls share the same deadline and retry each failed key once.
    if (activeFlush) return activeFlush;
    if (pending.size === 0) return Promise.resolve({ ok: true });

    activeFlush = new Promise((resolve) => {
      const finish = (result: FlushResult): void => {
        clearTimeout(timer);
        checkFlush = undefined;
        activeFlush = undefined;
        resolve(result);
      };
      const timer = setTimeout(() => {
        finish({ ok: false, reason: 'timeout', keys: [...pending.keys()] });
      }, FLUSH_TIMEOUT_MS);

      checkFlush = () => {
        const keys = [...pending]
          .filter(([, item]) => item.failed && !item.running)
          .map(([key]) => key);
        if (pending.size === 0) finish({ ok: true });
        else if (keys.length > 0) finish({ ok: false, reason: 'failed', keys });
      };

      for (const [key, intent] of pending) {
        if (intent.failed && !intent.running) void persist(key, intent);
      }
    });
    return activeFlush;
  }

  function visibleIntent(key: string): Pending | undefined {
    const intent = pending.get(key);
    return intent?.abandoned || intent?.condition?.stillCurrent() === false ? undefined : intent;
  }

  function readIntent(intent: Pending | undefined, failed = intent?.failed ?? false): DraftRead {
    const value = isDraft(intent?.value) ? structuredClone(intent.value) : undefined;
    const condition = intent?.condition;
    return condition?.success === 'removed'
      ? { value, failed, confirmedRemoval: condition.outcome }
      : { value, failed };
  }

  const readStored = (key: string) =>
    run({ kind: 'read', key }, (tx) => query<unknown>(tx, (store) => store.get(key)));

  async function read(key: string): Promise<DraftRead> {
    const intent = visibleIntent(key);
    if (intent) return readIntent(intent);

    try {
      const value = await readStored(key);
      const latest = visibleIntent(key);
      if (latest) return readIntent(latest);
      if (value === undefined || isDraft(value)) return { value, failed: false };
      return { value: undefined, failed: true };
    } catch {
      return readIntent(visibleIntent(key), true);
    }
  }

  return {
    ...createDraftWipeTransactions(run, isDraft, (key) => pending.has(key) || claims.has(key)),
    flush,
    read,
    async list() {
      let keys: IDBValidKey[] = [];
      let failed = false;
      try {
        keys = await run({ kind: 'list' }, (tx) => query(tx, (store) => store.getAllKeys()));
      } catch {
        failed = true;
      }
      const drafts = new Set(
        keys.filter((key): key is string => typeof key === 'string' && key !== WIPE_VERSION_KEY),
      );
      for (const key of pending.keys()) {
        const intent = visibleIntent(key);
        if (key === WIPE_VERSION_KEY || !intent) continue;
        if (intent.value === undefined) drafts.delete(key);
        else drafts.add(key);
      }
      return { keys: [...drafts], failed };
    },
    write(key, draft) {
      if (key === WIPE_VERSION_KEY) throw new Error('Reserved draft key');
      enqueue(key, structuredClone(draft));
    },
    abandon(key, intentId) {
      const intent = pending.get(key);
      const value = intent?.value;
      if (!intent || !isDraft(value) || value.intentId !== intentId) return;
      // Keep the key occupied until the started transaction settles.
      if (intent.running) intent.abandoned = true;
      else {
        if (intent.condition) intent.condition.outcome.state = 'skipped';
        pending.delete(key);
      }
      checkFlush?.();
    },
    remove(key) {
      if (key === WIPE_VERSION_KEY) throw new Error('Reserved draft key');
      enqueue(key, undefined);
    },
    async claim(key, draft) {
      if (key === WIPE_VERSION_KEY || pending.has(key) || claims.has(key)) return false;
      writeRevision++;
      claims.add(key);
      try {
        const claimed = await claimDraft(run, key, structuredClone(draft), () => !pending.has(key));
        if (!claimed) return false;
        return (await flush()).ok && !pending.has(key);
      } finally {
        claims.delete(key);
      }
    },
    markObserved(key, expected, ver, stillCurrent, fields = expected.fields) {
      if (key === WIPE_VERSION_KEY) throw new Error('Reserved draft key');
      if (pending.has(key)) return undefined;
      const outcome: Outcome<'updated'> = { state: 'pending' };
      const original = structuredClone(expected);
      enqueue(
        key,
        { ...original, baseVer: ver, fields: structuredClone(fields) },
        { expected: original, stillCurrent, outcome, success: 'updated', matchTime: true },
      );
      return outcome;
    },
    removeConfirmed(key, expected, stillCurrent, matchTime = false) {
      if (key === WIPE_VERSION_KEY) throw new Error('Reserved draft key');
      if (pending.has(key)) return undefined;
      const outcome: RemovalOutcome = { state: 'pending' };
      enqueue(key, undefined, { expected, stillCurrent, outcome, matchTime, success: 'removed' });
      return outcome;
    },
    async readWipeVersion() {
      const intent = pending.get(WIPE_VERSION_KEY);
      if (intent && typeof intent.value === 'string') return intent.value;
      const stored = await readStored(WIPE_VERSION_KEY);
      const value = pending.get(WIPE_VERSION_KEY)?.value ?? stored;
      return typeof value === 'string' ? value : undefined;
    },
    writeWipeVersion(version) {
      enqueue(WIPE_VERSION_KEY, version);
    },
    async observeEmptyWipe(version, stillCurrent) {
      const observed = writeRevision;
      const current = () =>
        writeRevision === observed && pending.size === 0 && claims.size === 0 && stillCurrent();
      if (!current()) return;
      try {
        const stored = await readStored(WIPE_VERSION_KEY);
        if (
          !current() ||
          stored === version ||
          (stored !== undefined && typeof stored !== 'string')
        )
          return;
        await markEmptyDraftStore(run, WIPE_VERSION_KEY, version, stored, current);
      } catch {
        // An unconfirmed observation leaves the owner decision available.
      }
    },
  };
}
