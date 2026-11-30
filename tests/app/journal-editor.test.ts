import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LeaveChoice } from '../../src/app/commands';
import type { SaveStatus } from '../../src/app/save-status';
import { applyPlan, buildPlan, EMPTY_STATE } from '../../src/core/plan';
import type { JournalLink } from '../../src/core/records';
import { createDraftStore, type DraftStore } from '../../src/platform/draft-store';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';
import { createDeferred, goalWrite, manualPlan } from '../fakes/fake-facade';
import {
  createJournalHost,
  journalWriteRecord as record,
  type JournalTestFacade,
} from '../fakes/journal-editor-facade';

type Input = { readonly text: string; readonly link?: JournalLink | undefined };
type Row = Input & { readonly key: string; readonly createdAt?: number | undefined };
type DraftRow = Pick<Row, 'key' | 'text'>;

interface JournalEditor {
  open(key?: string): Promise<void>;
  input(fields: Input): void;
  refresh(): Promise<void>;
  save(): Promise<void>;
  retry(): Promise<void>;
  leave(choice?: LeaveChoice): Promise<boolean>;
  discard(key: string): Promise<void>;
  removeEntry(): Promise<void>;
  close(): void;
  view(): {
    readonly entry?: Row | undefined;
    readonly entries: readonly Row[];
    readonly drafts: readonly DraftRow[];
    readonly local: 'idle' | 'pending' | 'committed' | 'failed';
    readonly delivery: SaveStatus;
    readonly message?: string | undefined;
  };
}

type CreateJournalEditor = (options: {
  facade: JournalTestFacade;
  drafts: DraftStore;
  now: () => number;
  newId: () => string;
  onChange?: () => void;
}) => JournalEditor;

const editorModule = '../../src/app/journal-editor.ts';
const at = Date.UTC(2026, 10, 30, 9);
const uuid = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const goal = goalWrite(1, 2);
const link = `annual-goal:${uuid(1)}` as const;
const text = 'Итог дня — проверить расчёты 📝';
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

async function fixture(initial = applyPlan(EMPTY_STATE, manualPlan(goal))) {
  const { createJournalEditor } = (await import(editorModule)) as {
    createJournalEditor: CreateJournalEditor;
  };
  const host = createJournalHost(initial);
  const database = createFakeDraftDatabase();
  let nextId = 100;
  const editor = () =>
    createJournalEditor({
      facade: host.facade,
      drafts: createDraftStore(database.factory),
      now: Date.now,
      newId: () => uuid(nextId++),
    });

  async function mutation() {
    await tick();
    const transaction = database.mutations.find(({ finished }) => !finished);
    if (!transaction) throw new Error('Expected an IndexedDB write');
    return transaction;
  }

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

  async function open(key?: string) {
    const form = editor();
    await form.open(key);
    return form;
  }

  async function save(form: JournalEditor) {
    const sending = form.save();
    await drain();
    await sending;
    await drain();
  }

  return {
    ...host,
    database,
    open,
    save,
    mutation,
    drain,
    disk: (key: string) => database.committedRows('sp-telos-drafts').get(key),
    write: (index = 0) => host.facade.submit.mock.calls[index]![0].plan.writes[0]!,
  };
}

const keyOf = (form: JournalEditor) => form.view().entry!.key;

beforeEach(() => vi.useFakeTimers({ now: at }));
afterEach(() => vi.useRealTimers());

it('saves new text without a link and accepts a live goal as an optional link', async () => {
  const f = await fixture();
  const form = await f.open();
  const key = keyOf(form);
  form.input({ text });
  await f.save(form);

  expect(f.write()).toMatchObject({
    key: expect.stringMatching(/^journal-entry:/),
    base: 'absent',
  });
  expect(f.write().key).toBe(key);
  expect(record(f.write())).toMatchObject({ kind: 'journal-entry', text });
  expect(record(f.write())).not.toHaveProperty('link');

  await tick(2000);
  form.input({ text, link });
  await f.save(form);
  expect(f.write(1)).toMatchObject({ key, base: record(f.write()).ver });
  expect(record(f.write(1))).toMatchObject({ text, link });
});

it('commits the creation date before the bridge and preserves it on reopen and edit', async () => {
  const f = await fixture();
  const first = await f.open();
  const key = keyOf(first);
  first.input({ text });
  await f.drain();

  const sending = first.save();
  const dateWrite = await f.mutation();
  dateWrite.succeedRequest();
  await tick();
  expect(f.facade.submit).not.toHaveBeenCalled();
  dateWrite.complete();
  const datedDraft = f.disk(key);
  await f.drain();
  await sending;
  const created = record(f.write());
  expect(created).toMatchObject({ createdAt: expect.any(Number) });
  const createdAt = 'createdAt' in created ? created.createdAt : undefined;
  expect(datedDraft).toMatchObject({ fields: { text, createdAt } });

  first.close();
  await tick(4000);
  const reopened = await f.open(key);
  expect(reopened.view().entry).toMatchObject({ key, text, createdAt });
  reopened.input({ text: 'Уточнённый итог' });
  await f.save(reopened);
  expect(f.write(1)).toMatchObject({ key, base: created.ver });
  expect(record(f.write(1))).toMatchObject({ text: 'Уточнённый итог', createdAt });
});

it('transfers the newest text each two-second turn while typing and awaiting a receipt', async () => {
  const f = await fixture();
  const inFlight = createDeferred();
  f.gate.mockReturnValueOnce(inFlight.promise);
  const form = await f.open();
  form.input({ text: 'Первый' });
  await f.drain();
  await tick(900);
  form.input({ text: 'Последний к первому такту' });
  await f.drain();
  await tick(1099);
  expect(f.facade.submit).not.toHaveBeenCalled();
  await tick(1);
  await f.drain();
  expect(f.facade.submit).toHaveBeenCalledTimes(1);
  expect(record(f.write())).toMatchObject({ text: 'Последний к первому такту' });

  await tick(250);
  form.input({ text: 'Ввод во время передачи' });
  await f.drain();
  inFlight.resolve();
  await f.drain();
  await tick(1500);
  form.input({ text: 'Последний ко второму такту' });
  await f.drain();
  await tick(249);
  expect(f.facade.submit).toHaveBeenCalledTimes(1);
  await tick(1);
  await f.drain();
  expect(f.facade.submit).toHaveBeenCalledTimes(2);
  expect(f.write(1)).toMatchObject({ key: keyOf(form), base: record(f.write()).ver });
  expect(record(f.write(1))).toMatchObject({ text: 'Последний ко второму такту' });
  expect(form.view().delivery.state).not.toBe('saved');
});

it('cancels an unsent write on clearing and restores the committed empty draft', async () => {
  const f = await fixture();
  const form = await f.open();
  const key = keyOf(form);
  form.input({ text });
  await f.drain();
  await tick(2000);
  const dateWrite = await f.mutation();
  dateWrite.succeedRequest();
  await tick();
  expect(f.facade.submit).not.toHaveBeenCalled();

  form.input({ text: '' });
  dateWrite.complete();
  await f.drain();
  await tick(2000);
  expect(f.facade.submit).not.toHaveBeenCalled();
  expect(f.disk(key)).toMatchObject({ fields: { text: '' } });

  form.close();
  f.database.restart();
  const restored = await f.open(key);
  expect(restored.view().entry).toMatchObject({ key, text: '' });
  expect(restored.view().drafts).toContainEqual(expect.objectContaining({ key, text: '' }));
});

it('finds, continues and discards a draft with an empty live list', async () => {
  const f = await fixture(EMPTY_STATE);
  const form = await f.open();
  const key = keyOf(form);
  form.input({ text });
  await f.drain();
  form.close();

  const list = await f.open();
  await list.refresh();
  expect(list.view().entries).toEqual([]);
  expect(list.view().drafts).toContainEqual(expect.objectContaining({ key, text }));
  await list.open(key);
  expect(list.view().entry).toMatchObject({ key, text });

  const discarding = list.discard(key);
  await f.drain();
  await discarding;
  await list.refresh();
  expect(f.disk(key)).toBeUndefined();
  expect(list.view().drafts).toEqual([]);
  expect(f.facade.submit).not.toHaveBeenCalled();
});

it('needs its own receipt to confirm a save and preserves newer draft text', async () => {
  const f = await fixture();
  const form = await f.open();
  const key = keyOf(form);
  form.input({ text });
  await f.save(form);
  expect(form.view()).toMatchObject({ local: 'committed', delivery: { state: 'pending' } });
  expect(f.disk(key)).toMatchObject({ fields: { text } });

  const savedAt = at + 700;
  const own = f.acknowledge(0, savedAt);
  await tick(1000);
  await vi.waitFor(async () => {
    await f.drain();
    expect(form.view().delivery).toEqual({ state: 'saved', savedAt });
    expect(f.disk(key)).toBeUndefined();
  });
  expect(f.facade.readReceipt).toHaveBeenCalledWith(own);

  await tick(2000);
  form.input({ text: 'Отправленный вариант' });
  await f.save(form);
  const previous = f.acknowledge(1, Date.now());
  const reply = createDeferred();
  const readReceipt = f.facade.readReceipt.getMockImplementation()!;
  f.facade.readReceipt.mockImplementationOnce(async (address) => {
    const receipt = await readReceipt(address);
    await reply.promise;
    return receipt;
  });
  await tick(1000);
  await vi.waitFor(() => {
    expect(f.facade.readReceipt).toHaveBeenCalledWith(previous);
  });

  const latest = 'Свежая правка';
  form.input({ text: latest });
  await f.drain();
  reply.resolve();
  await f.drain();
  expect(f.facade.submit).toHaveBeenCalledTimes(2);
  expect(form.view().entry).toMatchObject({ key, text: latest });
  expect(form.view().delivery.state).not.toBe('saved');
  expect(f.disk(key)).toMatchObject({ fields: { text: latest } });
});

it('opens a live entry and removes it with one tombstone for its current version', async () => {
  const key = `journal-entry:${uuid(3)}`;
  const createdAt = at - 5000;
  const ver = uuid(4);
  const plan = buildPlan(
    'manual',
    [{ key, base: 'absent', record: { kind: 'journal-entry', text, link, createdAt } }],
    { at, newId: () => ver },
  );
  const f = await fixture(applyPlan(applyPlan(EMPTY_STATE, manualPlan(goal)), plan));
  const form = await f.open(key);
  expect(form.view().entry).toMatchObject({ key, text, link, createdAt });
  expect(form.view().entries).toContainEqual(expect.objectContaining({ key, text }));

  const removing = form.removeEntry();
  await f.drain();
  await removing;
  await form.refresh();
  expect(f.facade.submit).toHaveBeenCalledTimes(1);
  expect(f.write()).toMatchObject({ key, base: ver });
  expect(record(f.write())).toMatchObject({ deleted: true });
  expect(form.view().entries).toEqual([]);
});

it('blocks leaving on failed flush and then leaves after local commit with the bridge pending', async () => {
  const f = await fixture();
  const form = await f.open();
  const key = keyOf(form);
  form.input({ text });
  const blocked = form.leave();
  const failing = await f.mutation();
  failing.exceedQuota();
  expect(await blocked).toBe(false);
  expect(form.view()).toMatchObject({ entry: { key, text }, local: 'failed' });
  expect(form.view().message).toBeTruthy();
  expect(await form.leave('stay')).toBe(false);
  expect(f.facade.submit).not.toHaveBeenCalled();

  const inFlight = createDeferred();
  f.gate.mockReturnValueOnce(inFlight.promise);
  const saving = form.save();
  await f.drain();
  const { requestId } = f.facade.submit.mock.results[0]!.value;
  const latest = 'Ввод перед уходом';
  form.input({ text: latest });
  const departed = vi.fn<(allowed: boolean) => void>();
  const leaving = form.leave().then(departed);
  await f.mutation();
  expect(departed).not.toHaveBeenCalled();
  await f.drain();
  await leaving;
  expect(departed).toHaveBeenCalledExactlyOnceWith(true);
  expect(f.facade.isApplying(requestId)).toBe(true);
  expect(f.disk(key)).toMatchObject({ fields: { text: latest } });
  inFlight.resolve();
  await saving;
});
