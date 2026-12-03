import type { JournalProfileBindingV1, JournalExecutorApiV1 } from '@super-productivity/plugin-api';
import { build } from 'esbuild';
import { Buffer } from 'node:buffer';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  canonicalJson,
  decodeRecord,
  MODEL_VERSION,
  JOURNAL_ENTRY_PREFIX,
  RECORD_PREFIXES,
  WIPE_KEY,
} from '../../src/core/records';
import { createHostFacade, readRecords } from '../../src/platform/facade';
import {
  createFakeHost,
  goalWrite,
  manualPlan,
  reachEditBoundary,
  startLinkedHost,
  versionOf,
  type FakeHost,
} from '../fakes/fake-facade';

const known = goalWrite(1, 101);
const edit = goalWrite(1, 102, versionOf(known));
const unrelated = 'task-meta:22ec6855-1751-54b3-bfb6-4b64c14d7ba2';
const nextVersion = '30000000-0000-4000-8000-000000000001';
const marker = canonicalJson({ v: MODEL_VERSION, ver: nextVersion, at: 30 });
const unknown = canonicalJson({ v: MODEL_VERSION + 1, ver: nextVersion, at: 30 });

const newHost = () => createFakeHost({ entries: { [known.key]: known.value } });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('Apply existing tombstone and wipe rules to linked keys', async () => {
  const host = newHost();
  host.receiveSync(WIPE_KEY, marker);
  vi.stubGlobal('PluginAPI', host.api);
  const read = await createHostFacade().read();
  const listed = await Promise.all(
    host.api.listSyncedDataKeys.mock.results.map(({ value }) => value),
  );
  expect(listed.flat()).toContain(known.key);
  expect(listed.flat()).not.toContain(WIPE_KEY);
  expect(host.api.loadSyncedData).toHaveBeenCalledWith(WIPE_KEY);
  expect(read.entries[WIPE_KEY]).toBe(marker);
  expect(decodeRecord(WIPE_KEY, read.entries[WIPE_KEY]!)).toMatchObject({
    ok: true,
    value: { ver: nextVersion },
  });
  expect(host.api.persistDataSynced).not.toHaveBeenCalled();
});

describe('Block an unread listed key and stale or invalid plans', () => {
  const candidate = goalWrite(2, 201);

  it('keeps a listed null occupied', async () => {
    const host = newHost();
    const list = host.api.listSyncedDataKeys.getMockImplementation()!;
    host.api.listSyncedDataKeys.mockImplementation((prefix) =>
      prefix === 'annual-goal:' ? Promise.resolve([known.key, candidate.key]) : list(prefix),
    );
    const run = await startLinkedHost(host);
    const facade = createHostFacade();
    const read = await facade.read();
    expect.soft(read.entries).toEqual({ [known.key]: known.value });
    expect.soft(read.unreadKeys ?? []).toContain(candidate.key);
    await expect.soft(run.apply(manualPlan(candidate))).rejects.toThrow(/\S/);
    expect(host.api.persistDataSynced).not.toHaveBeenCalled();
  });

  it('accepts one write when enumeration and direct reading establish absence', async () => {
    const host = newHost();
    const run = await startLinkedHost(host);
    const read = await createHostFacade().read([candidate.key]);
    expect(read.entries).not.toHaveProperty(candidate.key);
    expect(read.unreadKeys ?? []).not.toContain(candidate.key);
    expect(host.api.loadSyncedData).toHaveBeenCalledWith(candidate.key);
    expect(host.api.listSyncedDataKeys).toHaveBeenCalledWith('annual-goal:');
    await expect(run.apply(manualPlan(candidate))).resolves.toMatchObject({ transferred: 1 });
    expect(host.api.persistDataSynced.mock.calls).toEqual([[candidate.value, candidate.key]]);
  });

  it('considers directly readable pending bytes before the key appears in a listing', async () => {
    const host = newHost();
    const run = await startLinkedHost(host);
    await run.apply(manualPlan(candidate));
    const listed = await host.api.listSyncedDataKeys('annual-goal:');
    expect(listed).not.toContain(candidate.key);
    expect((await createHostFacade().read([candidate.key])).entries[candidate.key]).toBe(
      candidate.value,
    );
    host.api.persistDataSynced.mockClear();
    const update = goalWrite(2, 202, versionOf(candidate));
    const unexpectedCreation = { ...update, base: 'absent' };
    await expect(run.apply(manualPlan(edit, unexpectedCreation))).rejects.toThrow(/stale|устар/i);
    expect(host.api.persistDataSynced).not.toHaveBeenCalled();

    await expect(run.apply(manualPlan(update))).resolves.toMatchObject({ transferred: 1 });
    expect(host.api.persistDataSynced.mock.calls).toEqual([[update.value, update.key]]);
  });
});

type HostApi = Partial<FakeHost['api']>;
type Fault = {
  readonly name: string;
  readonly reason: RegExp;
  install(host: FakeHost, api: HostApi): () => void;
};

function unreadFault(name: string, key: string, read: () => Promise<string | null>): Fault {
  return {
    name,
    reason: /чтен|прочита|провер|read|verif|incomplete|wipe/i,
    install(host) {
      const load = host.api.loadSyncedData.getMockImplementation()!;
      host.api.loadSyncedData.mockImplementation((requested) =>
        requested === key ? read() : load(requested),
      );
      if (key !== WIPE_KEY)
        host.receiveSync(
          key,
          canonicalJson({ deleted: true, v: MODEL_VERSION, ver: nextVersion, at: 30 }),
        );
      return () => {
        host.api.loadSyncedData.mockImplementation(load);
      };
    },
  };
}

const faults: readonly Fault[] = [
  ...(['getAppState', 'getTasks', 'getArchivedTasks', 'getSyncedDataSaveState'] as const).map(
    (method): Fault => ({
      name: `missing ${method}`,
      reason: new RegExp(method, 'i'),
      install(host, api) {
        Reflect.deleteProperty(api, method);
        return () => {
          Object.assign(api, { [method]: host.api[method] });
        };
      },
    }),
  ),
  ...[...RECORD_PREFIXES, WIPE_KEY].map(
    (collection): Fault => ({
      name: `unknown version in ${collection}`,
      reason: /схем|верси|schema|version/i,
      install(host) {
        const key = collection === WIPE_KEY ? WIPE_KEY : `${collection}${nextVersion}`;
        host.receiveSync(key, unknown);
        return () => {
          host.receiveImport({ [known.key]: known.value });
        };
      },
    }),
  ),
  {
    name: 'a rejected collection listing',
    reason: /чтен|прочита|провер|перечис|read|list|verif|incomplete/i,
    install(host) {
      const list = host.api.listSyncedDataKeys.getMockImplementation()!;
      host.api.listSyncedDataKeys.mockImplementation((prefix) =>
        prefix === 'objective:' ? Promise.reject(new Error('Fixture fault.')) : list(prefix),
      );
      return () => {
        host.api.listSyncedDataKeys.mockImplementation(list);
      };
    },
  },
  unreadFault('a rejected listed read', unrelated, () =>
    Promise.reject(new Error('Fixture fault.')),
  ),
  unreadFault('a listed null outside the plan', unrelated, () => Promise.resolve(null)),
  unreadFault('an indeterminate version', unrelated, () => Promise.resolve('{"at":30')),
  unreadFault('a rejected direct wipe read', WIPE_KEY, () =>
    Promise.reject(new Error('Fixture fault.')),
  ),
];

describe('Enter read-only at startup and recheck before each plan', () => {
  let pluginDataUrl: string;

  beforeAll(async () => {
    const bundle = await build({
      entryPoints: ['src/plugin.ts'],
      bundle: true,
      format: 'iife',
      target: 'es2020',
      minify: true,
      write: false,
    });
    const script = Buffer.from(bundle.outputFiles[0]!.contents).toString('base64');
    pluginDataUrl = `data:text/javascript;base64,${script}`;
  });

  it.each(faults)(
    'blocks on $name and recovers in the same plugin instance',
    async ({ install, reason }) => {
      const host = newHost();
      const api: HostApi = { ...host.api };
      const repair = install(host, api);
      const run = await startLinkedHost(
        host,
        api,
        () => import(`${pluginDataUrl}#${crypto.randomUUID()}`),
      );

      expect.soft(host.api.onReady).toHaveBeenCalledOnce();
      expect.soft(await run.compatibility()).toEqual(expect.stringMatching(reason));
      const read = await createHostFacade()
        .read()
        .catch((error: unknown) => error);
      expect.soft(read).toMatchObject({ entries: { [known.key]: known.value } });
      if (read && typeof read === 'object' && 'entries' in read) {
        expect.soft(read.entries).not.toHaveProperty(WIPE_KEY);
      }
      const result = await run.apply(manualPlan(edit)).catch((error: unknown) => error);
      expect.soft(result).toBeInstanceOf(Error);
      expect.soft(result).toMatchObject({ message: expect.stringMatching(reason) });
      expect.soft(host.api.persistDataSynced).not.toHaveBeenCalled();

      repair();
      expect.soft(await run.compatibility()).toBeNull();
      expect(host.api.onReady).toHaveBeenCalledOnce();
    },
  );

  it.each(faults)(
    'detects $name introduced after startup, before the next plan',
    async ({ install, reason }) => {
      const host = newHost();
      const api: HostApi = { ...host.api };
      const run = await startLinkedHost(host, api);
      expect(host.api.loadSyncedData).toHaveBeenCalledWith(WIPE_KEY);
      expect(host.api.listSyncedDataKeys.mock.calls).toEqual(
        expect.arrayContaining(RECORD_PREFIXES.map((key) => [key])),
      );
      expect(await run.compatibility()).toBeNull();
      install(host, api);

      const result = await run.apply(manualPlan(edit)).catch((error: unknown) => error);
      expect.soft(result).toBeInstanceOf(Error);
      expect.soft(result).toMatchObject({ message: expect.stringMatching(reason) });
      expect(host.api.persistDataSynced).not.toHaveBeenCalled();
    },
  );

  it('re-enumerates all collections and directly rereads wipe after the edit interval', async () => {
    vi.useFakeTimers({ now: 10_000 });
    const host = newHost();
    const run = await startLinkedHost(host);
    expect(await run.compatibility()).toBeNull();
    await run.apply(manualPlan(edit), true);
    host.api.persistDataSynced.mockClear();
    host.api.listSyncedDataKeys.mockClear();
    host.api.loadSyncedData.mockClear();
    const next = goalWrite(1, 103, versionOf(edit));
    const neighbor = goalWrite(2, 201);
    const { outcome } = await reachEditBoundary(host, known.key, () =>
      run.apply(manualPlan(neighbor, next), true),
    );
    expect(host.api.persistDataSynced).not.toHaveBeenCalled();
    expect(host.api.loadSyncedData).toHaveBeenCalledWith(WIPE_KEY);
    expect(host.api.listSyncedDataKeys.mock.calls).toEqual(
      expect.arrayContaining(RECORD_PREFIXES.map((key) => [key])),
    );
    host.api.loadSyncedData.mockClear();
    host.api.listSyncedDataKeys.mockClear();
    host.receiveSync(WIPE_KEY, unknown);

    await vi.advanceTimersByTimeAsync(1);
    expect
      .soft(await outcome)
      .toMatchObject({ message: expect.stringMatching(/схем|верси|schema|version/i) });
    expect(host.api.loadSyncedData).toHaveBeenCalledWith(WIPE_KEY);
    expect(host.api.listSyncedDataKeys.mock.calls).toEqual(
      expect.arrayContaining(RECORD_PREFIXES.map((key) => [key])),
    );
    expect(host.api.persistDataSynced).not.toHaveBeenCalled();
  });
});

describe('J12 journal target and partial collection reads', () => {
  const key = `${JOURNAL_ENTRY_PREFIX}30000000-0000-4000-8000-000000000012`;
  const sibling = `${JOURNAL_ENTRY_PREFIX}30000000-0000-4000-8000-000000000013`;
  const record = {
    v: MODEL_VERSION,
    ver: nextVersion,
    at: 30,
    kind: 'journal-entry',
    createdAt: 20,
    text: 'Entry',
  };
  const value = canonicalJson(record);
  const binding = 'read-profile' as JournalProfileBindingV1;

  function journalHost(entries: Record<string, string> = {}) {
    const host = createFakeHost({ entries });
    const api = {
      ...host.api,
      validateJournalProfileBinding: vi
        .fn<JournalExecutorApiV1['validateJournalProfileBinding']>()
        .mockResolvedValue(true),
      captureJournalWrite: vi
        .fn<JournalExecutorApiV1['captureJournalWrite']>()
        .mockResolvedValue({ state: 'committed', transferred: 1 }),
    };
    vi.stubGlobal('PluginAPI', api);
    return { host, api };
  }

  function noWrites(api: ReturnType<typeof journalHost>['api']) {
    expect(api.captureJournalWrite).not.toHaveBeenCalled();
    expect(api.persistDataSynced).not.toHaveBeenCalled();
    expect(api.triggerSync).not.toHaveBeenCalled();
  }

  it.each(['listed', 'direct only', 'empty', 'other key with the same prefix'] as const)(
    'establishes a readable target from %s',
    async (source) => {
      const entries = source === 'listed' ? { [key]: value } : {};
      const { api } = journalHost(entries);
      if (source === 'direct only')
        api.loadSyncedData.mockImplementation((id) => Promise.resolve(id === key ? value : null));
      if (source === 'other key with the same prefix') {
        api.listSyncedDataKeys.mockImplementation((prefix) =>
          Promise.resolve(prefix === key ? [`${key}-other`] : []),
        );
      }
      const snapshot = await createHostFacade().read([key]);
      expect.soft(snapshot.entries).toEqual(source === 'direct only' ? { [key]: value } : entries);
      expect.soft(snapshot.readOnlyReason).toBeUndefined();
      expect.soft(snapshot.unreadKeys ?? []).toEqual([]);
      expect.soft(api.loadSyncedData).toHaveBeenCalledWith(key);
      if (source !== 'listed' && source !== 'direct only')
        expect.soft(api.listSyncedDataKeys).toHaveBeenCalledWith(key);
      noWrites(api);
    },
  );

  it.each(['initial listing', 'late listing'] as const)(
    'keeps a null target occupied when it appears in the %s',
    async (arrival) => {
      const entries =
        arrival === 'initial listing' ? { [sibling]: value, [key]: '{' } : { [sibling]: value };
      const { host, api } = journalHost(entries);
      const load = api.loadSyncedData.getMockImplementation()!;
      const list = api.listSyncedDataKeys.getMockImplementation()!;
      api.listSyncedDataKeys.mockImplementation((prefix) =>
        prefix === key && arrival === 'initial listing' ? Promise.resolve([]) : list(prefix),
      );
      api.loadSyncedData.mockImplementation(async (id) => {
        if (id !== key) return load(id);
        if (arrival === 'late listing') host.receiveSync(key, '{');
        return null;
      });
      const snapshot = await readRecords([key]);
      expect.soft(snapshot.entries).toEqual({ [sibling]: value });
      expect.soft(snapshot.unreadKeys ?? []).toContain(key);
      const direct = api.loadSyncedData.mock.calls.findIndex(([id]) => id === key);
      const exact = api.listSyncedDataKeys.mock.calls.findIndex(([prefix]) => prefix === key);
      expect
        .soft(api.listSyncedDataKeys.mock.invocationCallOrder[exact] ?? -1)
        .toBeGreaterThan(api.loadSyncedData.mock.invocationCallOrder[direct]!);
      noWrites(api);
    },
  );

  const faults = ['collection list', 'direct read', 'exact list'] as const;
  it.each(faults.flatMap((edge) => [false, true].map((timeout) => ({ edge, timeout }))))(
    'keeps valid bytes on a $edge failure (timeout=$timeout)',
    async ({ edge, timeout }) => {
      const { api } = journalHost({ [sibling]: value, [known.key]: known.value });
      const list = api.listSyncedDataKeys.getMockImplementation()!;
      const load = api.loadSyncedData.getMockImplementation()!;
      const failure = new Error(timeout ? 'API call timeout' : 'Host read refused');
      api.listSyncedDataKeys.mockImplementation(async (prefix) => {
        if (
          prefix === (edge === 'collection list' ? JOURNAL_ENTRY_PREFIX : key) &&
          edge !== 'direct read'
        )
          throw failure;
        return list(prefix);
      });
      api.loadSyncedData.mockImplementation(async (id) => {
        if (id === key && edge === 'direct read') throw failure;
        return load(id);
      });
      const snapshot = await readRecords([key, sibling]);
      expect.soft(snapshot.entries).toEqual({ [sibling]: value, [known.key]: known.value });
      expect.soft(snapshot.readOnlyReason).toEqual(expect.any(String));
      if (edge !== 'collection list') expect.soft(snapshot.unreadKeys ?? []).toContain(key);
      noWrites(api);
    },
  );

  it('blocks an apparently empty target in the queue when the exact list exposes a damaged key', async () => {
    const { host, api } = journalHost();
    await import('../../src/plugin');
    await host.ready();
    const load = api.loadSyncedData.getMockImplementation()!;
    api.loadSyncedData.mockImplementation(async (id) => {
      if (id !== key) return load(id);
      host.receiveSync(key, '{');
      return null;
    });
    const command = {
      cmd: 'apply',
      plan: manualPlan({ key, base: 'absent', value }),
      expectedWipe: 'absent',
      forceSync: true,
      requestId: nextVersion,
    };
    const result = await host
      .deliver(command, { journalBinding: binding })
      .catch((error: unknown) => error);
    expect.soft(result).toEqual({ kind: 'rejected', code: 'plan-precondition' });
    expect.soft(api.listSyncedDataKeys).toHaveBeenCalledWith(key);
    expect(host.committed().entries[key]).toBe('{');
    noWrites(api);
  });
});
