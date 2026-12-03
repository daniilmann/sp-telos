import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { JournalFacade } from '../../src/app/journal-delivery';
import { applyPlan, buildPlan, EMPTY_STATE } from '../../src/core/plan';
import { JOURNAL_ENTRY_PREFIX } from '../../src/core/records';
import { readRecords } from '../../src/platform/facade';
import { createDeferred, createFakeHost, manualPlan } from '../fakes/fake-facade';
import { journalWriteRecord as record } from '../fakes/journal-editor-facade';
import { at, fixture, goal, keyOf, link, text, tick, uuid } from '../fakes/journal-editor-fixture';

beforeEach(() => vi.useFakeTimers({ now: at }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('saves new text without a link and accepts a live goal as an optional link', async () => {
  const f = fixture();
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
  const f = fixture();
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
  const f = fixture();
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
  const f = fixture();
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
  const f = fixture(EMPTY_STATE);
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

it('opens a live entry and removes it with one tombstone for its current version', async () => {
  const key = `journal-entry:${uuid(3)}`;
  const createdAt = at - 5000;
  const ver = uuid(4);
  const plan = buildPlan(
    'manual',
    [{ key, base: 'absent', record: { kind: 'journal-entry', text, link, createdAt } }],
    { at, newId: () => ver },
  );
  const f = fixture(applyPlan(applyPlan(EMPTY_STATE, manualPlan(goal)), plan));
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
  const f = fixture();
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

it('keeps a late unread journal key occupied and does not offer draft recovery', async () => {
  const f = fixture(EMPTY_STATE);
  const key = `${JOURNAL_ENTRY_PREFIX}${uuid(3)}`;
  const source = { fields: { text, createdAt: at }, baseVer: uuid(4), at, intentId: uuid(5) };
  const draftStore = f.store();
  draftStore.write(key, source);
  await f.drain();

  const apiHost = createFakeHost();
  vi.stubGlobal('PluginAPI', apiHost.api);
  const form = await f.open(undefined, {
    ...f.facade,
    read: (keys) => readRecords(keys, { separateWipe: true }),
  });
  expect(form.view().entries).toEqual([]);
  const list = apiHost.api.listSyncedDataKeys.getMockImplementation()!;
  apiHost.api.listSyncedDataKeys.mockImplementation(async (prefix) => {
    const keys = await list(prefix);
    if (prefix === JOURNAL_ENTRY_PREFIX) apiHost.receiveSync(key, '{');
    return keys;
  });
  const load = apiHost.api.loadSyncedData.getMockImplementation()!;
  // The host exposes an unreadable stored value as null.
  apiHost.api.loadSyncedData.mockImplementation((requested) =>
    requested === key ? Promise.resolve(null) : load(requested),
  );

  await form.open(key);
  expect(apiHost.api.loadSyncedData).toHaveBeenCalledWith(key);
  expect(apiHost.api.listSyncedDataKeys).toHaveBeenCalledWith(key);
  expect(form.view().snapshot.unreadKeys).toContain(key);
  expect(form.view()).toMatchObject({ entry: { key, text }, conflict: undefined });
  expect(form.view().message).toBeTruthy();
  await form.resolveConflict('restore');
  await f.save(form);
  expect(f.facade.submit).not.toHaveBeenCalled();
  expect(f.database.committedRows('sp-telos-drafts')).toEqual(new Map([[key, source]]));
  form.close();
});

it('keeps a cleared draft after an already queued write and its late acknowledgement', async () => {
  const f = fixture();
  const waiting = createDeferred();
  f.gate.mockReturnValueOnce(waiting.promise);
  const form = await f.open();
  const key = keyOf(form);
  form.input({ text });
  await f.drain();
  const saving = form.save();
  await f.drain();
  expect(f.facade.submit).toHaveBeenCalledTimes(1);
  const sent = f.disk(key)!;
  expect(form.view().transferring).toBe(true);

  form.input({ text: '' });
  await f.drain();
  const cleared = f.disk(key)!;
  expect(cleared.fields.text).toBe('');
  expect(cleared.intentId).not.toBe(sent.intentId);
  waiting.resolve();
  await saving;
  await f.drain();
  f.acknowledge(0, at + 700);
  await tick(5000);
  await f.drain();

  expect(f.facade.submit).toHaveBeenCalledTimes(1);
  expect(form.view()).toMatchObject({
    entry: { key, text: '' },
    delivered: false,
    transferring: false,
  });
  expect(form.view().delivery.state).not.toBe('saved');
  expect(f.disk(key)).toEqual({ ...cleared, baseVer: record(f.write()).ver });
  form.close();
});

it('sends nothing when the transaction that fixes the first date aborts', async () => {
  const f = fixture();
  const form = await f.open();
  const key = keyOf(form);
  form.input({ text });
  await f.drain();
  const undated = f.disk(key)!;
  expect(undated.fields).not.toHaveProperty('createdAt');

  const saving = form.save();
  const fixingDate = await f.mutation();
  fixingDate.succeedRequest();
  await tick();
  fixingDate.abort();
  await saving;
  await tick(2000);
  expect(f.facade.submit).not.toHaveBeenCalled();
  expect(f.disk(key)).toEqual(undated);
  expect(form.view()).toMatchObject({ entry: { key, text }, local: 'failed' });
  form.close();
});

it('retries a rejected creation after reopening with the same intent and date and a new version', async () => {
  const f = fixture();
  const requestId = uuid(1);
  f.facade.submit.mockReturnValueOnce({
    requestId,
    outcome: Promise.resolve({ requestId, kind: 'rejected', code: 'capture-rejected' }),
  });
  const first = await f.open();
  const key = keyOf(first);
  first.input({ text });
  await f.drain();
  const original = f.disk(key)!;
  await f.save(first);
  const initialWrite = f.write();
  const dated = record(initialWrite);
  const draft = f.disk(key)!;
  expect(first.view().delivery).toEqual({ state: 'retry' });
  expect(draft).toMatchObject({
    baseVer: 'absent',
    intentId: original.intentId,
    fields: { text, createdAt: at },
  });
  first.close();

  await tick(3000);
  const reopened = await f.open(key);
  await f.save(reopened);
  expect(f.facade.submit).toHaveBeenCalledTimes(2);
  expect(f.write(1)).toMatchObject({ key, base: 'absent' });
  const retry = record(f.write(1));
  expect(retry).toMatchObject({ text, createdAt: at });
  expect(retry.ver).not.toBe(dated.ver);
  expect(f.disk(key)).toEqual({ ...draft, baseVer: retry.ver });
  reopened.close();
});

it('waits for addressed capture proof after an unknown outcome and an idle queue', async () => {
  const f = fixture();
  const reply = createDeferred();
  const applied = createDeferred();
  const submit = f.facade.submit.getMockImplementation()!;
  f.gate.mockReturnValueOnce(applied.promise);
  f.facade.submit.mockImplementationOnce((command) => {
    const transfer = submit(command);
    return {
      requestId: transfer.requestId,
      outcome: reply.promise.then(() => ({ kind: 'unknown', requestId: transfer.requestId })),
    };
  });
  const readCaptureState = vi.fn<JournalFacade['readCaptureState']>(f.facade.readCaptureState);
  const isApplying = vi.fn(f.facade.isApplying);
  const form = await f.open(undefined, { ...f.facade, readCaptureState, isApplying });
  const key = keyOf(form);
  form.input({ text });
  const saving = form.save();
  await f.drain();
  const { requestId } = f.facade.submit.mock.results[0]!.value;
  const ver = record(f.write()).ver;
  const address = { key, ver, requestId };
  const before = f.disk(key)!;
  expect(before.baseVer).toBe('absent');

  await tick(30_000);
  reply.resolve();
  await saving;
  await tick(30_000);
  expect(readCaptureState).toHaveBeenCalledWith(address);
  expect(isApplying).toHaveBeenCalledWith(requestId);
  expect(isApplying.mock.results.at(-1)?.value).toBe(true);
  expect(f.disk(key)).toEqual(before);

  const actual = f.facade.readCaptureState;
  readCaptureState.mockImplementation(async (target) => {
    const state = await actual(target);
    return { ...state, capture: { state: 'unknown' } };
  });
  applied.resolve();
  await tick(1000);
  expect(isApplying.mock.results.at(-1)?.value).toBe(false);
  await form.retry();
  expect(f.disk(key)).toEqual(before);
  expect(f.facade.submit).toHaveBeenCalledTimes(1);
  expect(f.facade.readReceipt).not.toHaveBeenCalled();

  readCaptureState.mockImplementation(actual);
  await tick(1000);
  await f.drain();
  expect(f.disk(key)).toEqual({ ...before, baseVer: ver });
  expect(form.view()).toMatchObject({ transferring: false, delivery: { state: 'pending' } });
  expect(f.facade.submit).toHaveBeenCalledTimes(1);
  form.close();
});
