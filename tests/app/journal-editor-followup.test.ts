import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createJournalEditor } from '../../src/app/journal-editor';
import type { JournalAccess } from '../../src/app/journal-model';
import { EMPTY_STATE } from '../../src/core/plan';
import { createDraftStore } from '../../src/platform/draft-store';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';
import { createDeferred } from '../fakes/fake-facade';
import { createJournalHost, journalWriteRecord } from '../fakes/journal-editor-facade';

const at = Date.UTC(2026, 10, 30, 9);
const literal = '  Первый абзац\nСледующая строка 🙂  ';
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function fixture(access: JournalAccess = 'ready') {
  const { facade } = createJournalHost(EMPTY_STATE);
  const database = createFakeDraftDatabase();
  const drafts = createDraftStore(database.factory);
  let id = 0;
  const editor = () =>
    createJournalEditor({
      facade,
      drafts,
      now: Date.now,
      newId: () => `10000000-0000-4000-8000-${String(++id).padStart(12, '0')}`,
      readAccess: () => Promise.resolve(access),
    });

  async function drain() {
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
  }

  return { editor, facade, drafts, database, drain };
}

beforeEach(() => vi.useFakeTimers({ now: at }));
afterEach(() => vi.useRealTimers());

it('continues and deletes literal and emptied drafts on a host without storage', async () => {
  const f = fixture('memory');
  const form = f.editor();
  await form.open();
  const key = form.view().entry!.key;
  const link = 'task:meeting';
  form.input({ text: literal, link });
  expect(await form.leave()).toBe(true);
  expect(form.view()).toMatchObject({ drafts: [{ key, text: literal, link }] });
  await form.open(key);
  expect(form.view().entry).toMatchObject({ key, text: literal, link });
  expect(form.view().message).toMatch(/только в этом открытом окне/u);

  form.input({ text: '' });
  expect(await form.leave()).toBe(true);
  await form.open(key);
  expect(form.view().entry).toMatchObject({ key, text: '' });
  expect(await form.leave()).toBe(true);
  await form.discard(key);
  expect(form.view().drafts).toEqual([]);
  expect(f.database.mutations).toEqual([]);
});

it.each(['Новый текст', ''])(
  'keeps the expired turn only for valid replacement %j',
  async (text) => {
    const f = fixture();
    const form = f.editor();
    await form.open();
    form.input({ text: literal });
    await f.drain();
    await tick(2000);
    expect(f.database.mutations.filter(({ finished }) => !finished)).toHaveLength(1);
    expect(f.facade.submit).not.toHaveBeenCalled();

    form.input({ text });
    await f.drain();
    await tick(1);
    await f.drain();
    const writes = f.facade.submit.mock.calls.flatMap(([command]) => command.plan.writes);
    expect(writes.map(journalWriteRecord)).toEqual(
      text ? [expect.objectContaining({ text, createdAt: at + 2000 })] : [],
    );
    await tick(2000);
    expect(f.facade.submit).toHaveBeenCalledTimes(writes.length);
    form.close();
  },
);

it('allows one explicit save after a cold reopen with equal fields and a matching base', async () => {
  const f = fixture();
  const original = f.editor();
  await original.open();
  const key = original.view().entry!.key;
  original.input({ text: literal });
  const sending = original.save();
  await f.drain();
  await sending;
  await f.drain();
  const first = journalWriteRecord(f.facade.submit.mock.calls[0]![0].plan.writes[0]!);

  original.input({ text: literal });
  await f.drain();
  await tick(2000);
  await original.save();
  expect(f.facade.submit).toHaveBeenCalledOnce();
  original.close();

  const reopened = f.editor();
  await reopened.open(key);
  expect(reopened.view()).toMatchObject({
    entry: { key, text: literal },
    delivery: { state: 'changed' },
  });
  await tick(2001);
  expect(f.facade.submit).toHaveBeenCalledOnce();
  const explicit = reopened.save();
  await f.drain();
  await explicit;
  await f.drain();
  expect(f.facade.submit).toHaveBeenCalledTimes(2);
  const write = f.facade.submit.mock.calls[1]![0].plan.writes[0]!;
  expect(write).toMatchObject({ key, base: first.ver });
  expect(journalWriteRecord(write)).toMatchObject({ text: literal, createdAt: at });
  expect(journalWriteRecord(write).ver).not.toBe(first.ver);
  reopened.close();
});

it('abandons a failed intent on leaving and keeps the previous committed draft', async () => {
  const f = fixture();
  const form = f.editor();
  await form.open();
  const key = form.view().entry!.key;
  form.input({ text: literal });
  await f.drain();

  form.input({ text: 'Правка с отказом' });
  const leaving = form.leave();
  await tick();
  f.database.mutations.at(-1)!.exceedQuota();
  expect(await leaving).toBe(false);
  expect(form.view()).toMatchObject({ entry: { text: 'Правка с отказом' }, local: 'failed' });

  expect(await form.leave('discard')).toBe(true);
  expect(await f.drafts.flush()).toEqual({ ok: true });
  await form.refresh();
  expect(form.view().drafts).toEqual([{ key, text: literal }]);
  await form.open(key);
  expect(form.view().entry).toMatchObject({ key, text: literal });
  await tick(2000);
  expect(f.database.mutations).toHaveLength(2);
  expect(f.facade.submit).not.toHaveBeenCalled();
  form.close();
});

it('lets a started transaction finish and drops the abandoned successor after a timeout', async () => {
  const f = fixture();
  const form = f.editor();
  await form.open();
  const key = form.view().entry!.key;
  form.input({ text: literal });
  await tick();
  form.input({ text: 'Вторая правка' });
  const leaving = form.leave();
  await tick(5000);
  expect(await leaving).toBe(false);
  expect(await form.leave('discard')).toBe(true);

  const flushing = f.drafts.flush();
  await f.drain();
  expect(await flushing).toEqual({ ok: true });
  await form.open(key);
  expect(form.view().entry).toMatchObject({ key, text: literal });
  expect(f.database.mutations).toHaveLength(1);
  expect(f.facade.submit).not.toHaveBeenCalled();
  form.close();
});

it('cancels delayed autosave preparation when leaving without the draft after a timeout', async () => {
  const f = fixture();
  const form = f.editor();
  await form.open();
  const key = form.view().entry!.key;
  const delayedRead = createDeferred();
  const read = f.facade.read.getMockImplementation()!;
  f.facade.read.mockImplementationOnce(async (keys) => {
    const snapshot = await read(keys);
    await delayedRead.promise;
    return snapshot;
  });

  form.input({ text: literal });
  await tick(2000);
  expect(f.facade.read).toHaveBeenLastCalledWith([key]);
  expect(f.database.mutations.filter(({ finished }) => !finished)).toHaveLength(1);
  const leaving = form.leave();
  await tick(5000);
  expect(await leaving).toBe(false);
  expect(form.view().leaveChoices).toContain('discard');
  expect(await form.leave('discard')).toBe(true);

  await f.drain();
  await form.open(key);
  expect(form.view()).toMatchObject({ entry: { key, text: literal }, local: 'committed' });
  expect(f.database.mutations).toHaveLength(1);
  expect(f.facade.submit).not.toHaveBeenCalled();

  delayedRead.resolve();
  await f.drain();
  expect({
    transactions: f.database.mutations.length,
    transfers: f.facade.submit.mock.calls.length,
  }).toEqual({ transactions: 1, transfers: 0 });

  const saving = form.save();
  await f.drain();
  await saving;
  await f.drain();
  expect(f.facade.submit).toHaveBeenCalledOnce();
  const write = f.facade.submit.mock.calls[0]![0].plan.writes[0]!;
  expect(write).toMatchObject({ key, base: 'absent' });
  expect(journalWriteRecord(write)).toMatchObject({ text: literal });
  form.close();
});

it('does not send the same applied journal effect again after discarding a timed-out edit', async () => {
  const f = fixture();
  const form = f.editor();
  await form.open();
  const key = form.view().entry!.key;
  form.input({ text: literal });
  await tick(2000);
  await f.drain();
  expect(f.facade.submit).toHaveBeenCalledOnce();
  const applied = f.facade.submit.mock.calls[0]![0].plan.writes[0]!;

  const delayedRead = createDeferred();
  const read = f.facade.read.getMockImplementation()!;
  f.facade.read.mockClear().mockImplementationOnce(async (keys) => {
    const snapshot = await read(keys);
    await delayedRead.promise;
    return snapshot;
  });
  form.input({ text: 'Вторая правка' });
  await tick(2000);
  expect(f.facade.read).toHaveBeenCalledExactlyOnceWith([key]);
  const leaving = form.leave();
  await tick(5000);
  expect(await leaving).toBe(false);
  expect(await form.leave('discard')).toBe(true);
  await f.drain();

  await form.open(key);
  delayedRead.resolve();
  await f.drain();
  expect((await read([key])).entries[key]).toBe(applied.value);
  form.input({ text: literal });
  await tick(2000);
  await f.drain();
  expect(f.facade.submit).toHaveBeenCalledOnce();
  expect((await read([key])).entries[key]).toBe(applied.value);
  form.close();
});
