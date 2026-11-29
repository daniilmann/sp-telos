import type {
  JournalExecutorApiV1,
  JournalMessageContextV1,
  JournalProfileBindingV1,
} from '@super-productivity/plugin-api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EDIT_INTERVAL_MS } from '../../src/app/commands';
import { type Plan } from '../../src/core/plan';
import { canonicalJson, JOURNAL_ENTRY_PREFIX, WIPE_KEY } from '../../src/core/records';
import { readBaseReferences } from '../../src/platform/base-references';
import {
  baseAppState,
  baseProject,
  baseTag,
  baseTask,
  createDeferred,
  createFakeHost,
  goalWrite,
  manualPlan,
  stubContextualMessageBridge,
  versionOf,
} from '../fakes/fake-facade';

const projects = { p: baseProject('p', 'Archived project', true) };
const tags = { release: baseTag('release', 'Release') };
const active = [baseTask('active', 'Active only'), baseTask('shared', 'Active title')];
const archived = [baseTask('archived', 'Archived only'), baseTask('shared', 'Archived title')];
const activeReference = { 'task:active': { title: 'Active only' } };
const archivedReference = { 'task:archived': { title: 'Archived only' } };
const activeWins = { 'task:shared': { title: 'Active title' } };
const taskReferences = { ...activeReference, ...archivedReference, ...activeWins };

function baseHost() {
  const host = createFakeHost();
  host.api.getAppState.mockResolvedValue(baseAppState(projects, tags));
  host.api.getTasks.mockResolvedValue(active);
  host.api.getArchivedTasks.mockResolvedValue(archived);
  vi.stubGlobal('PluginAPI', host.api);
  return host.api;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('Resolve archived objects and tolerate an empty archive read', () => {
  it.each(['empty', 'rejected'] as const)(
    'keeps available objects when the archive is %s',
    async (failure) => {
      const api = baseHost();
      const first = await readBaseReferences();
      expect(first).toMatchObject({
        projects: { 'project:p': { title: 'Archived project', isArchived: true } },
        tags: { 'tag:release': { title: 'Release' } },
        tasks: taskReferences,
      });

      if (failure === 'empty') api.getArchivedTasks.mockResolvedValue([]);
      else api.getArchivedTasks.mockRejectedValue(new Error('Archive read failed.'));
      api.getTasks.mockResolvedValue([baseTask('active', 'Renamed active task'), active[1]!]);

      const refreshed = await readBaseReferences();
      expect(refreshed).toMatchObject({
        projects: first.projects,
        tags: first.tags,
        tasks: {
          'task:active': { title: 'Renamed active task' },
          'task:shared': { title: 'Active title' },
        },
      });
      expect(refreshed.tasks).not.toHaveProperty('task:archived');
      expect(api.getAppState).toHaveBeenCalledTimes(2);
      expect(api.getTasks).toHaveBeenCalledTimes(2);
      expect(api.getArchivedTasks).toHaveBeenCalledTimes(2);
      expect(api.persistDataSynced).not.toHaveBeenCalled();
    },
  );

  it('keeps archive tasks when the active read fails', async () => {
    const api = baseHost();
    api.getTasks.mockRejectedValue(new Error('Active tasks read failed.'));
    const snapshot = await readBaseReferences();
    expect(snapshot).toMatchObject({
      projects: { 'project:p': { isArchived: true } },
      tags: { 'tag:release': { title: 'Release' } },
      tasks: { ...archivedReference, 'task:shared': { title: 'Archived title' } },
    });
    expect(snapshot.tasks).not.toHaveProperty('task:active');
    expect(api.persistDataSynced).not.toHaveBeenCalled();
  });

  it('keeps task reads available when the public state read fails', async () => {
    const api = baseHost();
    api.getAppState.mockRejectedValue(new Error('Public state read failed.'));
    const snapshot = await readBaseReferences();
    expect(snapshot.tasks).toMatchObject(taskReferences);
    expect(snapshot.projects ?? {}).not.toHaveProperty('project:p');
    expect(snapshot.tags ?? {}).not.toHaveProperty('tag:release');
    expect(api.persistDataSynced).not.toHaveBeenCalled();
  });
});

const entryKey = `${JOURNAL_ENTRY_PREFIX}40000000-0000-4000-8000-000000000001`;
const profile = 'profile-generation-1' as JournalProfileBindingV1;
const context: JournalMessageContextV1 = { journalBinding: profile };
const goal = goalWrite(9, 50);
const wipeVer = versionOf(goal);
const wipe = canonicalJson({ v: 2, ver: wipeVer, at: 50 });

function entry(id: number, link?: string, previous?: Plan['writes'][number]) {
  const ver = `40000000-0000-4000-8000-${String(id).padStart(12, '0')}`;
  return {
    key: entryKey,
    base: previous ? versionOf(previous) : 'absent',
    value: canonicalJson({
      v: 2,
      ver,
      at: id,
      createdAt: 10,
      kind: 'journal-entry',
      text: `Наблюдение ${String(id)}`,
      link,
    }),
  };
}

const creation = entry(20);
const journalCommand = (write = creation, expectedWipe = 'absent') =>
  ({ cmd: 'apply', plan: manualPlan(write), expectedWipe, forceSync: true }) as const;
type JournalCommand = ReturnType<typeof journalCommand>;

async function executor(entries: Record<string, string> = {}, version = 1, includeV1 = true) {
  const host = createFakeHost({ entries });
  let activeBinding = profile;
  const validateJournalProfileBinding = vi.fn<
    JournalExecutorApiV1['validateJournalProfileBinding']
  >((binding) => Promise.resolve(version === 1 && binding === activeBinding));
  const captureJournalWrite = vi.fn<JournalExecutorApiV1['captureJournalWrite']>(
    (binding, request) => {
      if (binding !== activeBinding || version !== 1)
        return Promise.resolve({ state: 'rejected', code: 'profile-precondition' });
      if (host.committed().entries[request.key] === request.value)
        return Promise.resolve({ state: 'unknown' });
      host.receiveSync(request.key, request.value);
      return Promise.resolve({ state: 'committed', transferred: 1 });
    },
  );
  const v1 = { validateJournalProfileBinding, captureJournalWrite };
  vi.stubGlobal('PluginAPI', { ...host.api, ...(includeV1 && v1) });
  await import('../../src/plugin');
  await host.ready();
  const submit = (command: JournalCommand & { paceEditing?: true }) =>
    host
      .deliver({ ...command, requestId: crypto.randomUUID() }, context)
      .catch((error: unknown) => error);
  return {
    ...host,
    ...v1,
    submit,
    rotate: () => {
      activeBinding = 'profile-generation-2' as JournalProfileBindingV1;
    },
  };
}

const rejected = (code: string) => ({ kind: 'rejected', code });
const handoff = (write: Plan['writes'][number]) => ({
  kind: 'handoff',
  handoff: { transferred: 1, total: 1, writes: [write] },
});

function expectNoWrite(host: Awaited<ReturnType<typeof executor>>) {
  expect(host.captureJournalWrite).not.toHaveBeenCalled();
  expect(host.api.persistDataSynced).not.toHaveBeenCalled();
  expect(host.api.triggerSync).not.toHaveBeenCalled();
}

it('J03–J05 replaces all journal link kinds and removes a dangling link without touching goals or tasks', async () => {
  const objectiveKey = 'objective:40000000-0000-4000-8000-000000000002';
  const objective = canonicalJson({
    v: 2,
    ver: wipeVer,
    at: 50,
    kind: 'objective',
    status: 'closed',
    statement: 'Quarter',
    annualGoalKey: goal.key,
    quarter: '2026-Q4',
    outcome: 'achieved',
    closureReason: 'Done',
  });
  const goals = { [goal.key]: goal.value, [objectiveKey]: objective };
  const host = await executor(goals);
  host.api.getTasks.mockResolvedValue(active);
  host.api.getArchivedTasks.mockResolvedValue(archived);
  let previous: Plan['writes'][number] | undefined;
  const archivedLink = 'task:archived';
  const links = [goal.key, objectiveKey, 'task:active', archivedLink, archivedLink, undefined];
  for (const [index, link] of links.entries()) {
    if (index === 4) host.api.getArchivedTasks.mockRejectedValue(new Error('Archive unavailable'));
    const write = entry(20 + index, link, previous);
    const pending = host.submit(journalCommand(write));
    const [command] = host.deliver.mock.lastCall!;
    expect.soft(await pending).toEqual(handoff(write));
    expect.soft(host.captureJournalWrite).toHaveBeenNthCalledWith(index + 1, profile, {
      ...write,
      requestId: (command as { requestId: string }).requestId,
      ver: versionOf(write),
      expectedWipe: 'absent',
      forceSync: true,
    });
    previous = write;
    expect.soft(host.committed().entries).toEqual({ ...goals, [entryKey]: write.value });
  }
  expect(host.api.triggerSync).not.toHaveBeenCalled();

  expect(host.api.persistDataSynced).not.toHaveBeenCalled();
});

it.each(['wrong kind', 'disappeared task', 'missing archive fragment'] as const)(
  'J06 rejects a new journal link to %s before capture',
  async (scenario) => {
    const host = await executor({ [goal.key]: goal.value });
    host.api.getArchivedTasks.mockResolvedValueOnce(archived);
    expect((await readBaseReferences(['tasks'])).tasks).toHaveProperty('task:archived');
    if (scenario === 'missing archive fragment')
      host.api.getArchivedTasks.mockRejectedValue(new Error('Archive unavailable'));
    const link =
      scenario === 'wrong kind' ? goal.key.replace('annual-goal:', 'kr:') : 'task:archived';
    const outcome = await host.submit(journalCommand(entry(20, link)));
    const code = scenario === 'wrong kind' ? 'plan-precondition' : 'reference-precondition';
    expect.soft(outcome).toEqual(rejected(code));
    expect(host.committed().entries).toEqual({ [goal.key]: goal.value });
    expectNoWrite(host);
  },
);

it.each([
  'legacy host',
  'unknown version',
  'rotated generation',
  'missing message context',
] as const)('J10 closes the capture gate for %s', async (scenario) => {
  const host = await executor(
    {},
    scenario === 'unknown version' ? 2 : 1,
    scenario !== 'legacy host',
  );
  if (scenario === 'rotated generation') host.rotate();
  const wire = { ...journalCommand(), requestId: crypto.randomUUID() };
  const outcome = await (
    scenario === 'missing message context' ? host.deliver(wire) : host.deliver(wire, context)
  ).catch((error: unknown) => error);
  expect.soft(outcome).toEqual(rejected('profile-precondition'));
  if (scenario === 'missing message context')
    expect(host.validateJournalProfileBinding).not.toHaveBeenCalled();
  expectNoWrite(host);
});

it.each([
  ['listed', true, wipe, wipeVer, true],
  ['direct only', false, wipe, wipeVer, true],
  ['other prefix match', false, null, 'absent', true],
  ['listed null', true, null, 'absent', false],
  ['malformed', false, '{', 'absent', false],
  ['newer schema', false, canonicalJson({ v: 3, ver: wipeVer, at: 50 }), 'absent', false],
  ['list refused', new Error('Host refused list'), wipe, wipeVer, false],
  ['direct timed out', false, new Error('API call timeout'), 'absent', false],
] as const)(
  'J10 observes expectedWipe using exact list and direct read: %s',
  async (label, listed, raw, expected, allowed) => {
    const host = await executor();
    const list = host.api.listSyncedDataKeys.getMockImplementation()!;
    const load = host.api.loadSyncedData.getMockImplementation()!;
    host.api.listSyncedDataKeys.mockImplementation(async (prefix) => {
      if (prefix !== WIPE_KEY) return list(prefix);
      if (listed instanceof Error) throw listed;
      if (listed) return [WIPE_KEY];
      return label === 'other prefix match' ? [`${WIPE_KEY}-other`] : [];
    });
    host.api.loadSyncedData.mockImplementation(async (key) => {
      if (key !== WIPE_KEY) return load(key);
      if (raw instanceof Error) throw raw;
      return raw;
    });
    expect
      .soft(await host.submit(journalCommand(creation, expected)))
      .toEqual(allowed ? handoff(creation) : rejected('wipe-precondition'));
    expect.soft(host.api.listSyncedDataKeys).toHaveBeenCalledWith(WIPE_KEY);
    expect.soft(host.api.loadSyncedData).toHaveBeenCalledWith(WIPE_KEY);
    expect(host.captureJournalWrite).toHaveBeenCalledTimes(Number(allowed));
    expect(host.api.persistDataSynced).not.toHaveBeenCalled();
    expect(host.api.triggerSync).not.toHaveBeenCalled();
  },
);

it.each([
  'on time',
  'marker during interval',
  'exact replay with changed marker',
  'generation during interval',
] as const)('J10 checks both sides of the edit interval: %s', async (scenario) => {
  vi.useFakeTimers();
  const host = await executor();
  expect.soft(await host.submit(journalCommand())).toEqual(handoff(creation));
  const replay = scenario === 'exact replay with changed marker';
  const write = replay ? creation : entry(21, undefined, creation);
  const attempt = host.submit({ ...journalCommand(write), paceEditing: true });
  const observed = vi.fn();
  void attempt.then(observed);
  await vi.advanceTimersByTimeAsync(EDIT_INTERVAL_MS - 1);
  expect.soft(observed).not.toHaveBeenCalled();
  expect.soft(host.captureJournalWrite).toHaveBeenCalledTimes(1);
  expect.soft(host.api.triggerSync).not.toHaveBeenCalled();
  if (scenario === 'marker during interval' || replay) host.receiveSync(WIPE_KEY, wipe);
  if (scenario === 'generation during interval') host.rotate();
  await vi.advanceTimersByTimeAsync(1);
  const code =
    scenario === 'generation during interval' ? 'profile-precondition' : 'wipe-precondition';
  const expected = scenario === 'on time' ? handoff(write) : rejected(code);
  expect.soft(await attempt).toEqual(expected);
  expect(host.captureJournalWrite).toHaveBeenCalledTimes(scenario === 'on time' ? 2 : 1);
  expect(host.api.persistDataSynced).not.toHaveBeenCalled();
  expect(host.api.triggerSync).not.toHaveBeenCalled();
});

type JournalResult = { requestId: string; outcome: Promise<unknown> };

it.each([
  ['legacy journal', { expectedWipe: undefined }],
  ['bad wipe UUID', { expectedWipe: 'bad' }],
  ['foreign byteCheck', { byteCheck: 'allow-absent' }],
  ['mixed plan', { plan: manualPlan(creation, goal) }],
  ['other origin', { plan: { ...manualPlan(creation), origin: 'kr-revision' as const } }],
] as const)('J10 refuses the %s at bridge ingress', async (_label, fields) => {
  const host = await executor();
  const bridge = stubContextualMessageBridge(host, context);
  const { send } = await import('../../src/platform/iframe-messaging');
  const request = { ...journalCommand(), ...fields };
  if (request.expectedWipe === undefined) Reflect.deleteProperty(request, 'expectedWipe');
  await expect.soft(send(request)).rejects.toThrow(/некорректная команда|invalid command/i);
  expect.soft(bridge.reply).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'PLUGIN_MESSAGE_ERROR',
      messageId: bridge.postMessage.mock.calls[0]?.[0].messageId,
    }),
  );
  expectNoWrite(host);
});

it.each(['handoff', 'rejected', 'late reply', 'malformed reply', 'transport error'] as const)(
  'J10 classifies the journal bridge result: %s',
  async (scenario) => {
    vi.useFakeTimers();
    const host = await executor(scenario === 'rejected' ? { [WIPE_KEY]: wipe } : {});
    const bridge = stubContextualMessageBridge(host, context);
    const iframe = await import('../../src/platform/iframe-messaging');
    const sender: unknown = Reflect.get(iframe, 'sendJournalApply');
    expect(sender, 'iframe-messaging.sendJournalApply').toBeTypeOf('function');
    const send = sender as (command: JournalCommand) => JournalResult;
    const release = createDeferred();
    if (scenario === 'transport error')
      host.captureJournalWrite.mockRejectedValue(new Error('wipe-precondition'));
    const delayed = scenario === 'late reply' || scenario === 'malformed reply';
    if (delayed) {
      host.captureJournalWrite.mockImplementationOnce(async (_binding, { key, value }) => {
        await release.promise;
        host.receiveSync(key, value);
        return { state: 'committed', transferred: 1 };
      });
    }
    const { requestId, outcome } = send(journalCommand());
    const [wire] = bridge.postMessage.mock.lastCall!;
    expect(wire).toEqual({
      type: 'PLUGIN_MESSAGE',
      messageId: requestId,
      message: { ...journalCommand(), requestId },
    });
    const unknown = { kind: 'unknown', requestId };
    if (delayed) {
      await vi.advanceTimersByTimeAsync(0);
      const complete = vi.fn();
      void outcome.then(complete);
      bridge.reply({
        type: 'PLUGIN_MESSAGE_RESPONSE',
        messageId: scenario === 'late reply' ? crypto.randomUUID() : requestId,
        result:
          scenario === 'late reply'
            ? rejected('wipe-precondition')
            : { kind: 'rejected', code: 'unexpected' },
      });
      if (scenario === 'late reply') {
        await vi.advanceTimersByTimeAsync(29_999);
        expect(complete).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(await outcome).toEqual(unknown);
      expect(host.committed().entries).toEqual({});
      expect(host.captureJournalWrite).toHaveBeenCalledTimes(1);
      expect(host.api.triggerSync).not.toHaveBeenCalled();
      const queued = host.deliver({ cmd: 'apply', plan: manualPlan(goal) });
      await vi.advanceTimersByTimeAsync(0);
      expect(host.api.persistDataSynced).not.toHaveBeenCalled();
      release.resolve();
      await queued;
      expect(complete).toHaveBeenCalledExactlyOnceWith(unknown);
      expect(host.committed().entries).toEqual({ [entryKey]: creation.value });
    }
    const response = scenario === 'rejected' ? rejected('wipe-precondition') : handoff(creation);
    const known = scenario === 'handoff' || scenario === 'rejected';
    expect(await outcome).toEqual(known ? { ...response, requestId } : unknown);
    const reply =
      scenario === 'transport error'
        ? { type: 'PLUGIN_MESSAGE_ERROR', messageId: requestId, error: 'wipe-precondition' }
        : { type: 'PLUGIN_MESSAGE_RESPONSE', messageId: requestId, result: response };
    expect(bridge.reply).toHaveBeenLastCalledWith(reply);
    expect(host.captureJournalWrite).toHaveBeenCalledTimes(Number(scenario !== 'rejected'));
    expect(host.api.persistDataSynced.mock.calls).toEqual(delayed ? [[goal.value, goal.key]] : []);
    expect(host.api.triggerSync).not.toHaveBeenCalled();
  },
);
