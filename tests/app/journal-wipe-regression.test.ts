import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createGoalEditor } from '../../src/app/goal-editor';
import { createJournalEditor } from '../../src/app/journal-editor';
import { createKrValueEditor } from '../../src/app/kr-values';
import { applyPlan, buildPlan, EMPTY_STATE } from '../../src/core/plan';
import { isUuid } from '../../src/core/records';
import { createDraftStore, type Draft } from '../../src/platform/draft-store';
import { draftWipeFor } from '../../src/platform/draft-wipe';
import { inspectRecords, type EditorFacade } from '../../src/platform/facade';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';
import { goalWrite } from '../fakes/fake-facade';
import { createJournalHost, journalWriteRecord } from '../fakes/journal-editor-facade';
import {
  closed as krRecord,
  fixture as measurementFixture,
  krKey,
  observe as observeMeasurement,
} from './kr-values-fixture';

const at = Date.UTC(2026, 10, 30, 9);
const uuid = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const goalKey = goalWrite(1, 2).key;
const journalKey = `journal-entry:${uuid(3)}`;
const previous = uuid(4);
const wipe = uuid(5);
const older = uuid(6);
const legacy = { fields: { statement: 'Черновик', action: 'edit' }, baseVer: uuid(2), at };
const tick = () => vi.advanceTimersByTimeAsync(0);

function fixture() {
  const database = createFakeDraftDatabase();
  const store = () => createDraftStore(database.factory);
  const disk = () => database.committedRows('sp-telos-drafts');
  let id = 100;
  const deps = { now: Date.now, newId: () => uuid(id++) };
  async function commit<T>(operation?: Promise<T>) {
    await tick();
    for (const transaction of database.mutations) {
      if (transaction.finished) continue;
      while (transaction.pendingKeys.length) {
        transaction.succeedRequest();
        await tick();
      }
      transaction.complete();
      await tick();
    }
    return await operation;
  }
  return { store, disk, deps, commit };
}

beforeEach(() => vi.useFakeTimers({ now: at }));
afterEach(() => vi.useRealTimers());

it('withdraws the live delete command while the shared question is open', async () => {
  const { store, deps, commit } = fixture();
  const draftStore = store();
  draftStore.write(goalKey, legacy);
  await commit(draftStore.flush());
  const controller = draftWipeFor(draftStore);
  const plan = buildPlan(
    'manual',
    [
      {
        key: journalKey,
        base: 'absent',
        record: { kind: 'journal-entry', text: 'Исходная запись', createdAt: at },
      },
    ],
    { at, newId: () => uuid(9) },
  );
  const { facade } = createJournalHost(applyPlan(EMPTY_STATE, plan));
  const editor = createJournalEditor({
    ...deps,
    drafts: draftStore,
    facade,
    wipeBlocks: () => controller.view().phase !== 'idle',
  });
  await editor.open(journalKey);
  expect(editor.view().canDelete).toBe(true);
  await controller.observe(wipe);

  expect.soft(editor.view().canDelete).toBe(false);
  await editor.removeEntry();
  expect.soft(editor.view().deleting).toBe(false);
  expect(facade.submit).not.toHaveBeenCalled();
  await commit(controller.answer('keep'));

  const text = 'Новая правка живой записи';
  editor.input({ text });
  await commit(editor.save());
  expect(facade.submit).toHaveBeenCalledOnce();
  const command = facade.submit.mock.calls[0]?.[0];
  const write = command?.plan.writes[0];
  if (!write) throw new Error('Expected the edited journal record');
  expect(journalWriteRecord(write)).toMatchObject({ kind: 'journal-entry', text });
  editor.close();
});

it.each(['keep', 'delete'] as const)(
  'shows the same observed marker after a peer moves the processed marker during %s',
  async (choice) => {
    const { store, disk, commit } = fixture();
    const drafts = store();
    const peer = store();
    drafts.write(goalKey, legacy);
    await commit(drafts.markWipeHandled(undefined, older));
    const controller = draftWipeFor(drafts);
    await controller.observe(wipe);
    const first = controller.view();
    expect(first).toMatchObject({ phase: 'question', ver: wipe });

    const updated = { ...legacy, fields: { ...legacy.fields, statement: 'Свежий ввод' } };
    peer.write(goalKey, updated);
    await commit(peer.markWipeHandled(older, previous));
    await controller.answer(choice, first);
    await controller.observe(wipe);

    const second = controller.view();
    expect(second).toEqual({ phase: 'question', ver: wipe, count: 1 });
    expect(second).not.toBe(first);
    await controller.answer('delete', first);
    expect(disk().get(goalKey)).toEqual(updated);
    expect(await drafts.readWipeVersion()).toBe(previous);
    await commit(controller.answer('keep', second));
    expect(disk().get(goalKey)).toEqual(updated);
    expect(await drafts.readWipeVersion()).toBe(wipe);
  },
);

function knownEditors(
  drafts: ReturnType<typeof createDraftStore>,
  deps: ReturnType<typeof fixture>['deps'],
) {
  const goal = goalWrite(1, 2);
  const facade: EditorFacade = {
    read: () =>
      Promise.resolve(inspectRecords({ entries: { [goalKey]: goal.value, [krKey]: krRecord } })),
    apply: vi.fn(() => Promise.reject(new Error('No handoff in this scenario'))),
    readSaveState: () => Promise.resolve({ sync: 'ok', keys: {} }),
  };
  return {
    goal: createGoalEditor({ ...deps, drafts, facade }),
    kr: createKrValueEditor({ ...deps, drafts, facade }),
  };
}

it('writes new intent IDs through the Goal and KR forms and protects equal peer edits', async () => {
  const { store, disk, deps, commit } = fixture();
  const first = store();
  const second = store();
  const a = knownEditors(first, deps);
  const b = knownEditors(second, deps);
  await a.goal.open(goalKey);
  await a.kr.open(krKey);
  const goalIntent = { action: 'edit', fields: { statement: 'Одинаковая цель' } } as const;
  expect(a.goal.input(goalIntent)).toBe(true);
  a.kr.input('42');
  const factKey = a.kr.view().draftKey;
  if (!factKey) throw new Error('Expected the KR draft key');
  await commit(first.flush());
  const initial = disk();
  const controller = draftWipeFor(first);
  await controller.observe(wipe);

  await b.goal.open(goalKey);
  await b.kr.open(krKey);
  expect(b.goal.input(goalIntent)).toBe(true);
  b.kr.input('42');
  expect(b.kr.view().draftKey).toBe(factKey);
  await commit(second.flush());
  const latest = disk();
  for (const key of [goalKey, factKey]) {
    const before = initial.get(key) as Draft;
    const after = latest.get(key) as Draft;
    expect.soft(isUuid(before.intentId)).toBe(true);
    expect.soft(isUuid(after.intentId)).toBe(true);
    expect.soft(after.intentId).not.toBe(before.intentId);
    expect(after).toEqual({ ...before, ...(after.intentId && { intentId: after.intentId }) });
  }
  await commit(controller.answer('delete'));
  expect(disk().get(goalKey)).toEqual(latest.get(goalKey));
  expect(disk().get(factKey)).toEqual(latest.get(factKey));
  for (const editors of [a, b]) {
    editors.goal.close();
    editors.kr.close();
  }
});

it('keeps a legacy Goal identity when reopening and accepting a different base', async () => {
  const { store, disk, deps, commit } = fixture();
  const drafts = store();
  const stored = { ...legacy, baseVer: older };
  drafts.write(goalKey, stored);
  await commit(drafts.flush());
  const editor = knownEditors(drafts, deps).goal;

  await editor.open(goalKey);
  expect(editor.view().draftChoices).toContain('keep-draft');
  expect(disk().get(goalKey)).toEqual(stored);
  await commit(editor.resolveDraft('keep-draft'));
  expect(disk().get(goalKey)).toEqual(legacy);
  editor.close();
});

it('preserves the KR intent through plan preparation, base confirmation and retry', async () => {
  const f = await measurementFixture();
  try {
    const form = await f.open();
    form.input('42');
    const key = form.view().draftKey;
    if (!key) throw new Error('Expected the KR draft key');
    await f.local.finish();
    const intentId = f.local.disk(key)?.intentId;
    expect(isUuid(intentId)).toBe(true);

    await f.local.finish(form.save());
    expect(f.local.disk(key)?.intentId).toBe(intentId);
    const { ver } = await observeMeasurement(f, form);
    expect(f.local.disk(key)).toMatchObject({ baseVer: ver, intentId });
    await f.local.finish(form.retry());
    expect(f.facade.apply).toHaveBeenCalledTimes(2);
    expect(f.local.disk(key)).toMatchObject({ baseVer: ver, intentId });
    form.close();
  } finally {
    vi.unstubAllGlobals();
  }
});
