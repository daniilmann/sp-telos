import { createHash, randomUUID } from 'node:crypto';
import type {
  JournalDraftConnectionV1,
  JournalProfileBindingV1,
  JournalProfileCapabilityV1,
  JournalReceiptV1,
} from '@super-productivity/plugin-api';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createJournalEditor } from '../../src/app/journal-editor';
import type { SaveStatus } from '../../src/app/save-status';
import { EMPTY_STATE } from '../../src/core/plan';
import { createDraftStore } from '../../src/platform/draft-store';
import { draftWipeFor } from '../../src/platform/draft-wipe';
import { createJournalHost } from '../../src/platform/journal-drafts';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';
import { createDeferred } from '../fakes/fake-facade';
import {
  createJournalHost as createJournalFacade,
  journalWriteRecord,
} from '../fakes/journal-editor-facade';
import { createJournalViewApi, journalDraftDatabaseName } from '../fakes/journal-view-api';

vi.mock('../../src/platform/iframe-messaging', () => ({
  send: vi.fn(),
  sendJournalApply: vi.fn(),
}));

const binding = 'binding' as JournalProfileBindingV1;
const connection = 'connection-binding' as JournalDraftConnectionV1;
const id = '10000000-0000-4000-8000-000000000001';
const goalKey = `annual-goal:${id}`;
const krKey = `kr:${id}`;
const journalKey = `journal-entry:${id}`;
const goal = { fields: { action: 'edit', statement: 'Черновик цели' }, baseVer: 'absent', at: 1 };
const kr = { ...goal, fields: { action: 'edit', statement: 'Черновик КР' } };
const journal = { ...goal, fields: { text: 'Прежний текст' }, intentId: id };
const wipeVer = '10000000-0000-4000-8000-000000000002';
const ready = { version: 1, state: 'ready', binding, sync: 'paused' } as const;

function fixture() {
  const database = createFakeDraftDatabase();
  const disk = () => database.committedRows(journalDraftDatabaseName);
  async function commit<T>(work: Promise<T>) {
    await vi.advanceTimersByTimeAsync(0);
    for (const transaction of database.mutations) {
      if (transaction.finished) continue;
      while (transaction.pendingKeys.length) {
        transaction.succeedRequest();
        await vi.advanceTimersByTimeAsync(0);
      }
      transaction.complete();
      await vi.advanceTimersByTimeAsync(0);
    }
    return await work;
  }
  async function seed() {
    const drafts = createDraftStore(database.factory);
    drafts.write(goalKey, goal);
    drafts.write(krKey, kr);
    drafts.write(journalKey, journal);
    expect(await commit(drafts.flush())).toEqual({ ok: true });
  }
  return { database, disk, commit, seed };
}

beforeEach(() => vi.useFakeTimers({ now: 1 }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(['before reply delivery', 'during the snapshot read', 'after deletion opens'] as const)(
  'handles a held V1 receipt when the binding is cut off %s',
  async (order) => {
    const { database, commit, disk, seed } = fixture();
    await seed();
    const admitted: JournalProfileCapabilityV1 = { ...ready, sync: 'ready' };
    let mode: JournalProfileCapabilityV1 = admitted;
    const api = createJournalViewApi(database.factory, () => mode);
    const host = createJournalHost(api);
    const { facade, acknowledge } = createJournalFacade(EMPTY_STATE);
    const release = createDeferred();
    const issued = vi.fn<(receipt: JournalReceiptV1) => void>();
    api.getJournalSaveReceipt.mockImplementation(async (requestBinding, address) => {
      if (mode.state !== 'ready' || mode.binding !== requestBinding)
        return { address, sync: 'ok', receipt: { state: 'unknown' } };
      const { reply } = await facade.readReceipt(address);
      issued(reply);
      await release.promise;
      return reply;
    });
    const confirmations: SaveStatus[] = [];
    const editor = createJournalEditor({
      ...host,
      facade: {
        ...host.facade,
        read: facade.read,
        readWipe: facade.readWipe,
        submit: facade.submit,
      },
      now: Date.now,
      newId: randomUUID,
      onChange() {
        const status = editor.view().delivery;
        if (status.state === 'saved') confirmations.push(status);
      },
    });
    await editor.open();
    editor.input({ text: 'Итог дня — проверить расчёты 📝' });
    await commit(editor.save());
    const savedAt = Date.now();
    const address = acknowledge(0, savedAt);
    const { key } = address;
    const { value } = facade.submit.mock.calls[0]![0].plan.writes[0]!;
    const valueSha256 = createHash('sha256').update(value, 'utf8').digest('hex');
    const draft = disk().get(key);
    expect(draft).toMatchObject({ baseVer: address.ver, intentId: expect.any(String) });
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      expect(issued).toHaveBeenCalledWith({
        address,
        sync: 'ok',
        receipt: { state: 'saved', savedAt, valueSha256 },
      });
    });
    expect(api.getJournalSaveReceipt).toHaveBeenCalledExactlyOnceWith(binding, address);
    expect(editor.view().delivery).toEqual({ state: 'pending' });

    const opened = vi.fn();
    database.beforeNextReadwrite(opened);
    const snapshot = createDeferred();
    const reading = vi.fn();
    if (order === 'during the snapshot read') {
      const read = facade.read.getMockImplementation()!;
      facade.read.mockImplementationOnce(async (keys) => {
        const state = await read(keys);
        reading(keys);
        await snapshot.promise;
        return state;
      });
    }
    // Same-profile import changes the binding while preserving the committed journal snapshot.
    const imported = { ...admitted, binding: 'imported-binding' as JournalProfileBindingV1 };
    if (order === 'before reply delivery') mode = imported;
    release.resolve();
    await vi.advanceTimersByTimeAsync(0);
    if (order === 'during the snapshot read') {
      expect(reading).toHaveBeenCalledExactlyOnceWith([key]);
      expect(editor.view().delivery).toEqual({ state: 'pending' });
      mode = imported;
      snapshot.resolve();
      await vi.advanceTimersByTimeAsync(0);
    }

    if (order !== 'after deletion opens') {
      expect((await facade.read([key])).entries[key]).toBe(value);
      expect(opened).not.toHaveBeenCalled();
      expect(disk().get(key)).toEqual(draft);
      const delivery = editor.view().delivery;
      editor.close();
      expect(confirmations).toEqual([]);
      expect(delivery).toEqual({ state: 'unknown' });
    } else {
      expect(editor.view().delivery).toEqual({ state: 'saved', savedAt });
      const removing = database.mutations.find(({ finished }) => !finished)!;
      expect(removing.pendingKeys).toEqual([key]);
      mode = { version: 1, state: 'closed', reason: 'transition' };
      removing.succeedRequest();
      await vi.advanceTimersByTimeAsync(0);
      expect(disk().get(key)).toEqual(draft);
      expect(editor.view().local).toBe('committed');
      removing.complete();
      await vi.advanceTimersByTimeAsync(0);
      expect(api.reportJournalDraftGrant).toHaveBeenLastCalledWith(
        binding,
        expect.any(String),
        'complete',
      );
      expect(disk().has(key)).toBe(false);
      expect(editor.view().local).toBe('idle');
      editor.close();
    }
  },
);

it('uses V1 grants for existing local drafts and wipe when sync is paused', async () => {
  const { database, commit, disk, seed } = fixture();
  await seed();
  const open = vi.fn(database.factory.open);
  vi.stubGlobal('indexedDB', { open });
  const api = createJournalViewApi(database.factory, () => ready);
  const host = createJournalHost(api);
  expect(await host.readAccess()).toBe('local');
  const drafts = host.knownDrafts;
  expect(await drafts.read(goalKey)).toMatchObject({ value: goal, failed: false });
  expect(await drafts.read(krKey)).toMatchObject({ value: kr, failed: false });
  const newer = { ...goal, fields: { ...goal.fields, statement: 'Правка без SuperSync' } };
  const revised = { ...kr, fields: { ...kr.fields, statement: 'КР без SuperSync' } };
  drafts.write(goalKey, newer);
  drafts.write(krKey, revised);
  expect(await commit(drafts.flush())).toEqual({ ok: true });
  expect(disk().get(goalKey)).toEqual(newer);
  expect(disk().get(krKey)).toEqual(revised);

  const wipe = draftWipeFor(drafts, { include: host.includesWipeDraft });
  await wipe.observe(wipeVer);
  expect(wipe.view()).toMatchObject({ phase: 'question', count: 3 });
  await commit(wipe.answer('keep'));
  expect(disk().get(krKey)).toEqual(revised);
  expect(await drafts.readWipeVersion()).toBe(wipeVer);
  expect(open).not.toHaveBeenCalled();
  expect(api.reserveJournalDraftGrant).toHaveBeenCalledWith(binding, connection, {
    kind: 'wipe-snapshot',
  });
  expect(api.reserveJournalDraftGrant).toHaveBeenCalledWith(binding, connection, {
    kind: 'wipe-mark',
    key: 'meta:last-handled-wipe',
  });
  expect(api.getJournalCaptureState).not.toHaveBeenCalled();
  expect(api.getJournalSaveReceipt).not.toHaveBeenCalled();
});

it('saves the next input in the same journal document after its first sync admission', async () => {
  const { database, commit, disk, seed } = fixture();
  await seed();
  let mode: JournalProfileCapabilityV1 = ready;
  const host = createJournalHost(createJournalViewApi(database.factory, () => mode));
  const { facade } = createJournalFacade(EMPTY_STATE);
  const editor = createJournalEditor({ ...host, facade, now: Date.now, newId: randomUUID });

  await editor.open();
  const key = editor.view().entry!.key;
  const localText = '  Локальный ввод\nВторая строка  ';
  editor.input({ text: localText });
  expect(await commit(host.drafts.flush())).toEqual({ ok: true });
  expect(editor.view()).toMatchObject({ access: 'local', entry: { key, text: localText } });
  expect(disk().get(key)).toMatchObject({ fields: { text: localText } });
  expect(facade.submit).not.toHaveBeenCalled();

  mode = { ...ready, binding: 'sync-binding' as JournalProfileBindingV1, sync: 'ready' };
  await editor.refresh();
  expect(editor.view().entry).toMatchObject({ key, text: localText });
  expect.soft(editor.view().access).toBe('ready');

  const nextText = `${localText}\nСледующий ввод 🙂`;
  editor.input({ text: nextText });
  await commit(host.drafts.flush());
  expect.soft(disk().get(key)).toMatchObject({ fields: { text: nextText } });
  await commit(editor.save());
  const writes = facade.submit.mock.calls.flatMap(([command]) => command.plan.writes);
  editor.close();

  expect(facade.submit).toHaveBeenCalledOnce();
  expect(writes).toEqual([expect.objectContaining({ key, base: 'absent' })]);
  expect(journalWriteRecord(writes[0]!)).toMatchObject({ text: nextText });
});

it('resumes autosave after a temporary loss of journal access during refresh', async () => {
  const { database, commit, disk, seed } = fixture();
  await seed();
  let mode: JournalProfileCapabilityV1 = ready;
  const host = createJournalHost(createJournalViewApi(database.factory, () => mode));
  const { facade } = createJournalFacade(EMPTY_STATE);
  const options = { ...host, facade, now: Date.now, newId: randomUUID };
  const original = createJournalEditor(options);

  await original.open();
  const key = original.view().entry!.key;
  const text = 'Локальный черновик';
  original.input({ text });
  expect(await commit(host.drafts.flush())).toEqual({ ok: true });
  const localDraft = disk().get(key);
  expect(localDraft).toMatchObject({ fields: { text } });
  original.close();

  const journal = createJournalEditor(options);
  await journal.open(key);
  expect(journal.view()).toMatchObject({ access: 'local', entry: { key, text } });

  mode = { version: 1, state: 'closed', reason: 'scope' };
  await journal.refresh();
  expect(journal.view()).toMatchObject({ access: 'memory', entry: { key, text } });

  mode = { ...ready, sync: 'ready' };
  await journal.checkAccess(host.probeSyncReady);
  expect(journal.view()).toMatchObject({ access: 'ready', entry: { key, text } });

  await vi.advanceTimersByTimeAsync(2000);
  expect(facade.submit).not.toHaveBeenCalled();
  expect(disk().get(key)).toEqual(localDraft);

  const freshText = `${text}\nНовое продолжение`;
  journal.input({ text: freshText });
  expect(await commit(host.drafts.flush())).toEqual({ ok: true });
  expect(disk().get(key)).toMatchObject({ fields: { text: freshText } });
  await vi.advanceTimersByTimeAsync(2000);
  await commit(host.drafts.flush());

  expect(facade.submit).toHaveBeenCalledOnce();
  const [write] = facade.submit.mock.calls[0]![0].plan.writes;
  expect(write).toMatchObject({ key, base: 'absent' });
  expect(journalWriteRecord(write!)).toMatchObject({ text: freshText });
  expect((await facade.read([key])).entries[key]).toBe(write!.value);
  journal.close();
});

it.each(['ownership', 'scope', 'transition'] as const)(
  'has zero direct opens for the closed %s capability, including after an admitted read',
  async (reason) => {
    const { database, disk, seed } = fixture();
    await seed();
    const open = vi.fn(database.factory.open);
    vi.stubGlobal('indexedDB', { open });
    let mode: JournalProfileCapabilityV1 = { version: 1, state: 'closed', reason };
    const api = createJournalViewApi(database.factory, () => mode);
    const host = createJournalHost(api);
    const drafts = host.knownDrafts;
    expect(await host.readAccess()).toBe('memory');
    expect(await drafts.list()).toEqual({ failed: true, keys: [] });

    mode = ready;
    expect(await drafts.read(goalKey)).toMatchObject({ value: goal, failed: false });
    api.reserveJournalDraftGrant.mockClear();
    mode = { version: 1, state: 'closed', reason };
    drafts.write(goalKey, { ...goal, fields: { statement: 'Ввод в закрытом виде' } });
    expect(await drafts.flush()).toMatchObject({ ok: false, reason: 'failed' });
    await expect(drafts.markWipeHandled(undefined, wipeVer)).rejects.toThrow();
    expect((await drafts.read(goalKey)).value?.fields.statement).toBe('Ввод в закрытом виде');
    expect(disk().get(goalKey)).toEqual(goal);
    expect(disk().get('meta:last-handled-wipe')).toBeUndefined();
    expect(api.reserveJournalDraftGrant).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  },
);

it('does not open the legacy store for an incomplete V1 surface', async () => {
  const { database } = fixture();
  const open = vi.fn(database.factory.open);
  vi.stubGlobal('indexedDB', { open });
  const openJournalDraftConnection = vi.fn(() => Promise.resolve(connection));
  const host = createJournalHost({ openJournalDraftConnection });
  expect(await host.knownDrafts.list()).toEqual({ failed: true, keys: [] });
  expect(open).not.toHaveBeenCalled();
  expect(openJournalDraftConnection).not.toHaveBeenCalled();
});

it('keeps journal input in memory when the host returns an unsupported capability version', async () => {
  const { database, disk, seed } = fixture();
  await seed();
  const open = vi.fn(database.factory.open);
  vi.stubGlobal('indexedDB', { open });
  const future = { ...ready, version: 2 } as unknown as JournalProfileCapabilityV1;
  const api = createJournalViewApi(database.factory, () => future);
  const openJournalDraftConnection = vi.spyOn(api, 'openJournalDraftConnection');
  const host = createJournalHost(api);
  const { facade } = createJournalFacade(EMPTY_STATE);
  const editor = createJournalEditor({ ...host, facade, now: Date.now, newId: () => id });

  await editor.open();
  expect(editor.view().access).toBe('memory');
  editor.input({ text: 'Текст открытого окна' });
  await editor.save();
  expect(editor.view()).toMatchObject({
    access: 'memory',
    entry: { text: 'Текст открытого окна' },
  });
  expect(await host.knownDrafts.list()).toEqual({ failed: true, keys: [] });
  expect(openJournalDraftConnection).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  expect(disk().get(journalKey)).toEqual(journal);
  expect(facade.submit).not.toHaveBeenCalled();
  editor.close();
});

it('keeps the old host wipe for Goal/KR and confines journal input to memory', async () => {
  const { database, commit, disk, seed } = fixture();
  await seed();
  vi.stubGlobal('indexedDB', database.factory);
  const host = createJournalHost({});
  const drafts = host.knownDrafts;
  expect(await drafts.read(goalKey)).toMatchObject({ value: goal, failed: false });
  expect(await drafts.read(krKey)).toMatchObject({ value: kr, failed: false });
  const wipe = draftWipeFor(drafts, { include: host.includesWipeDraft });
  await wipe.observe(wipeVer);
  expect(wipe.keys()).toEqual([goalKey, krKey]);
  await commit(wipe.answer('delete'));
  expect(disk().has(goalKey)).toBe(false);
  expect(disk().has(krKey)).toBe(false);
  expect(disk().get(journalKey)).toEqual(journal);
  expect(await drafts.readWipeVersion()).toBe(wipeVer);

  const { facade } = createJournalFacade(EMPTY_STATE);
  const editor = createJournalEditor({ ...host, facade, now: Date.now, newId: () => id });
  await editor.open();
  editor.input({ text: 'Текст открытого окна' });
  await editor.save();
  expect(editor.view()).toMatchObject({
    access: 'memory',
    entry: { text: 'Текст открытого окна' },
  });
  expect(disk().get(journalKey)).toEqual(journal);
  expect(facade.submit).not.toHaveBeenCalled();
  editor.close();
});
