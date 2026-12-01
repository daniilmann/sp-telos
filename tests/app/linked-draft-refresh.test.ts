import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createGoalEditor, type GoalEditor } from '../../src/app/goal-editor';
import { buildPlan } from '../../src/core/plan';
import { decodeRecord, isUuid } from '../../src/core/records';
import { createDraftStore } from '../../src/platform/draft-store';
import { createHostFacade } from '../../src/platform/facade';
import { linkedRecordKey } from '../../src/platform/linked-record-keys';
import { apply } from '../../src/platform/sp-facade';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';
import {
  baseAppState,
  baseTag,
  baseTask,
  createDeferred,
  createFakeHost,
} from '../fakes/fake-facade';

const at = Date.UTC(2026, 10, 18, 9);
const uuid = (n: number) => `60000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const taskKey = 'task:work';
const intent = { action: 'edit', fields: { taskKey, sphereTagKey: 'tag:team' } } as const;
const fields = { ...intent.fields, action: intent.action };

async function fixture() {
  const key = await linkedRecordKey(taskKey);
  const original = buildPlan(
    'manual',
    [{ key, base: 'absent', record: { kind: 'task-meta', taskKey, directKrKeys: [] } }],
    { at, newId: () => uuid(1) },
  ).writes[0]!;
  const host = createFakeHost({ entries: { [key]: original.value } });
  host.api.getAppState.mockResolvedValue(baseAppState({}, { team: baseTag('team') }));
  host.api.getTasks.mockResolvedValue([baseTask('work')]);
  vi.stubGlobal('PluginAPI', host.api);
  const facade = { ...createHostFacade(), apply };
  const database = createFakeDraftDatabase();
  const drafts = createDraftStore(database.factory);
  const disk = () => database.committedRows('sp-telos-drafts');
  let id = 100;

  async function open() {
    const form = createGoalEditor({ facade, drafts, now: Date.now, newId: () => uuid(id++) });
    await form.open(key);
    return form;
  }

  async function drain() {
    await vi.advanceTimersByTimeAsync(0);
    for (const transaction of database.mutations) {
      if (transaction.finished) continue;
      transaction.succeedRequest();
      transaction.complete();
      await vi.advanceTimersByTimeAsync(0);
    }
  }

  async function submit() {
    const form = await open();
    expect(form.input(intent)).toBe(true);
    await drain();
    await form.save();
    await drain();
    await host.commitAfter(Promise.resolve());
    const value = host.committed().entries[key]!;
    expect(host.api.persistDataSynced).toHaveBeenCalledExactlyOnceWith(value, key);
    const decoded = decodeRecord(key, value);
    if (!decoded.ok) throw new Error(decoded.reason);
    expect(decoded.value).toMatchObject(intent.fields);
    expect(form.view().status).toBe('pending');
    return { form, value, ver: decoded.value.ver };
  }

  return { key, host, facade, drafts, disk, open, drain, submit };
}

async function duringConfirmedDraftRead<T>(
  { drafts, host, key, drain }: Awaited<ReturnType<typeof fixture>>,
  form: GoalEditor,
  duringRead: () => Promise<T>,
) {
  const read = drafts.read.bind(drafts);
  const readCompleted = vi.fn<(key: string) => void>();
  const release = createDeferred();
  // Hold the real result of the last read before the conditional removal.
  const delayed = vi
    .spyOn(drafts, 'read')
    .mockImplementationOnce(read)
    .mockImplementationOnce(async (readKey) => {
      const observed = await read(readKey);
      readCompleted(readKey);
      await release.promise;
      return observed;
    });

  try {
    host.acknowledge(key, at);
    await vi.waitFor(
      () => {
        expect(form.view().status).toBe('saved');
        expect(readCompleted).toHaveBeenCalledExactlyOnceWith(key);
      },
      { timeout: 2000 },
    );
    return await duringRead();
  } finally {
    release.resolve();
    delayed.mockRestore();
    await drain();
  }
}

beforeEach(() => vi.useFakeTimers({ now: at }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('removes only the confirmed linked draft after refreshing the same version', async () => {
  const f = await fixture();
  const otherKey = `annual-goal:${uuid(2)}`;
  const other = { at, baseVer: 'absent', fields: { action: 'create', statement: 'Другая цель' } };
  f.drafts.write(otherKey, other);
  await f.drain();
  const { form, value, ver } = await f.submit();
  const confirmed = f.disk().get(f.key);
  expect(confirmed).toMatchObject({ at, baseVer: ver, fields, intentId: expect.any(String) });

  await duringConfirmedDraftRead(f, form, async () => {
    const refresh = form.beginRefresh();
    const snapshot = await f.facade.read([f.key]);
    expect(snapshot.entries[f.key]).toBe(value);
    await refresh(snapshot);
    expect(form.view()).toMatchObject({ status: 'saved', baseVer: ver, record: { ver } });
    expect(f.disk().get(f.key)).toEqual(confirmed);
  });

  expect(f.disk().get(otherKey)).toEqual(other);
  expect(f.disk().get(f.key)).toBeUndefined();
});

it('keeps the next linked input with a fresh intent ID at the same time', async () => {
  const f = await fixture();
  const { form, ver } = await f.submit();
  const { value: confirmed } = await f.drafts.read(f.key);
  const expected = { at, baseVer: ver, fields };
  expect(confirmed).toMatchObject(expected);
  expect(isUuid(confirmed?.intentId)).toBe(true);
  const nextForm = await f.open();

  const next = await duringConfirmedDraftRead(f, form, async () => {
    vi.setSystemTime(at);
    expect(nextForm.input(intent)).toBe(true);
    await f.drain();
    const { value } = await f.drafts.read(f.key);
    expect(value).toMatchObject(expected);
    expect(isUuid(value?.intentId)).toBe(true);
    expect(value?.intentId).not.toBe(confirmed?.intentId);
    expect(f.disk().get(f.key)).toEqual(value);
    return value;
  });

  expect(f.disk().get(f.key)).toEqual(next);
});
