import type { JournalDraftOperationV1 as DraftOperation } from '@super-productivity/plugin-api';
import {
  claimDraft,
  FLUSH_TIMEOUT_MS,
  isDraft,
  matchesExactDraft,
  mutate,
  query,
  readIntent,
  STORE_NAME,
} from './draft-store-put';
import {
  createWeeklyDraftProbe,
  type PrepareWeeklyRemoval,
  type WeeklyRemoval,
} from './draft-store-weekly-removal';
import {
  createDraftWipeTransactions,
  WIPE_VERSION_KEY,
  type DraftWipeTransactions,
} from './draft-wipe';

export { matchesExactDraft, sameDraft } from './draft-store-put';
export type {
  WeeklyDraftInspection,
  WeeklyDraftProbe,
  WeeklyRemovalOutcome,
} from './draft-store-weekly-removal';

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
}

export interface WeeklyDraftStore extends DraftStore {
  claimWeekly(key: string, draft: Draft, replace?: Draft): Promise<boolean>;
  waitForWeeklyRemoval(key: string): Promise<void> | undefined;
  prepareWeeklyRemoval: PrepareWeeklyRemoval;
}

const DATABASE_NAME = 'sp-telos-drafts';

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

type Factory = Pick<IDBFactory, 'open'>;
export type DraftTransactionRunner = <Result>(
  operation: DraftOperation,
  use: (transaction: IDBTransaction) => Promise<Result>,
) => Promise<Result>;
type Value = Draft | string | undefined;

export interface Pending {
  readonly value: Value;
  readonly condition: Condition | undefined;
  readonly weekly: WeeklyRemoval | undefined;
  failed: boolean;
  running: boolean;
  completion?: Promise<void>;
  abandoned?: boolean;
}

type Condition = (Guard<'removed'> | Guard<'updated'>) & {
  readonly expected: Draft;
  readonly stillCurrent: () => boolean;
  readonly matchTime: boolean;
};

type Guard<T> = { readonly success: T; readonly outcome: Outcome<T> };

export function createDraftStore(
  factory?: Factory,
  runner?: DraftTransactionRunner,
): WeeklyDraftStore {
  const pending = new Map<string, Pending>();
  const claims = new Set<string>();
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
      if (attempted.weekly)
        await attempted.weekly(() => pending.get(key) === attempted && !attempted.abandoned);
      else {
        const mutation = condition ? 'update' : 'write';
        const kind = attempted.value === undefined ? 'remove' : mutation;
        const operation: DraftOperation =
          key === WIPE_VERSION_KEY ? { kind: 'wipe-mark', key } : { kind, key };
        const applied = await (!condition || applicable()
          ? run(operation, (tx) => mutate(tx, key, attempted, applicable))
          : false);
        if (condition) condition.outcome.state = applied ? condition.success : 'skipped';
      }
    } catch {
      const latest = pending.get(key);
      const revoked = latest === attempted && condition?.stillCurrent() === false;
      if (condition && (revoked || latest !== attempted)) {
        condition.outcome.state = 'skipped';
      }
      if (revoked || latest?.abandoned || (attempted.weekly && latest === attempted))
        pending.delete(key);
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

  function enqueue(key: string, value: Value, condition?: Condition, weekly?: WeeklyRemoval): void {
    const previous = pending.get(key);
    if (previous?.condition && !previous.running) previous.condition.outcome.state = 'skipped';
    const intent: Pending = {
      value,
      condition,
      weekly,
      failed: previous?.failed ?? false,
      running: previous?.running ?? false,
    };
    pending.set(key, intent);
    if (!intent.running) intent.completion = persist(key, intent);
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
    return intent?.weekly || intent?.abandoned || intent?.condition?.stillCurrent() === false
      ? undefined
      : intent;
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

  async function claim(
    key: string,
    draft: Draft,
    weekly: boolean,
    replace?: Draft,
  ): Promise<boolean> {
    if (key === WIPE_VERSION_KEY || pending.has(key) || claims.has(key)) return false;
    claims.add(key);
    try {
      const claimed = await claimDraft(
        run,
        key,
        structuredClone(draft),
        () => !pending.has(key),
        replace === undefined ? undefined : structuredClone(replace),
      );
      return claimed && (weekly || (await flush()).ok) && !pending.has(key);
    } finally {
      claims.delete(key);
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
    claim: (key, draft) => claim(key, draft, false),
    claimWeekly: (key, draft, replace) => claim(key, draft, true, replace),
    waitForWeeklyRemoval(key) {
      const current = pending.get(key);
      return current?.weekly ? current.completion : undefined;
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
    async prepareWeeklyRemoval(key, expected, isCurrent, signal, replacement) {
      if (key === WIPE_VERSION_KEY) throw new Error('Reserved draft key');
      const original = structuredClone(expected);
      let boundTransaction: IDBTransaction;
      const source = runner
        ? ({ transaction: () => boundTransaction } as unknown as IDBDatabase)
        : await database();
      let reportFailure: () => undefined = () => undefined;
      const probe = createWeeklyDraftProbe(source, STORE_NAME, key, {
        current: isCurrent,
        signal,
        isFree: () => !pending.has(key) && !claims.has(key),
        matches: (stored) => matchesExactDraft(stored, original),
        ...(replacement && { replacement }),
        enqueue: (weekly) => {
          enqueue(
            key,
            undefined,
            undefined,
            runner
              ? async (ownsKey) => {
                  const state = { started: false };
                  try {
                    await run({ kind: 'remove', key }, (tx) => {
                      state.started = true;
                      boundTransaction = tx;
                      return weekly(ownsKey);
                    });
                  } catch (error) {
                    if (!state.started && !signal.aborted && isCurrent()) reportFailure();
                    throw error;
                  }
                }
              : weekly,
          );
        },
      });
      return Object.assign(
        (...args: Parameters<typeof probe>) => {
          reportFailure = args[2];
          probe(...args);
          return undefined;
        },
        { queuedRemoval: probe.queuedRemoval, onCommit: probe.onCommit },
      );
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
  };
}
