import { createHash } from 'node:crypto';
import type { JournalProfileBindingV1, JournalViewApiV1 } from '@super-productivity/plugin-api';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { canonicalJson } from '../../src/core/records';
import { inspectRecords } from '../../src/platform/facade';
import { at, fixture, keyOf, text, tick, uuid } from '../fakes/journal-editor-fixture';
import { journalWriteRecord } from '../fakes/journal-editor-facade';
import { createDeferred } from '../fakes/fake-facade';

const binding = 'current-binding' as JournalProfileBindingV1;
const ready = { version: 1, state: 'ready', binding, sync: 'ready' } as const;

async function receiptFixture({ missingMethod = false, missingBindingCheck = false } = {}) {
  const f = fixture();
  const getJournalSaveReceipt = vi.fn<JournalViewApiV1['getJournalSaveReceipt']>(
    async (_binding, address) => (await f.facade.readReceipt(address)).reply,
  );
  let current = binding;
  const { createJournalHost } = await import('../../src/platform/journal-drafts');
  const host = createJournalHost({
    getJournalProfileCapability: () => Promise.resolve({ ...ready, binding: current }),
    ...(missingMethod ? {} : { getJournalSaveReceipt }),
    ...(missingBindingCheck
      ? {}
      : {
          isJournalReceiptBindingCurrent: (admitted: JournalProfileBindingV1) =>
            admitted === current,
        }),
  });
  const form = await f.open(undefined, { ...f.facade, readReceipt: host.facade.readReceipt });
  const key = keyOf(form);
  form.input({ text });
  await f.save(form);
  const draft = f.disk(key)!;
  const savedAt = at + 327;
  const address = f.acknowledge(0, savedAt);
  const { reply: proof } = await f.facade.readReceipt(address);
  expect(proof.receipt.state).toBe('saved');
  expect(draft).toMatchObject({
    fields: { text },
    baseVer: address.ver,
    intentId: expect.any(String),
  });
  expect(form.view().delivery).toEqual({ state: 'pending' });
  return {
    ...f,
    form,
    key,
    draft,
    savedAt,
    address,
    proof,
    getJournalSaveReceipt,
    rotate: () => {
      current = 'next-binding' as JournalProfileBindingV1;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: at });
  vi.stubGlobal('window', { addEventListener: vi.fn() });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  ['wrong hash', 'pending'],
  ['malformed hash', 'unknown'],
  ['wrong receipt version', 'unknown'],
  ['other request', 'unknown'],
  ['addressed bytes under a different version', 'replaced'],
  ['pending', 'pending'],
  ['failed', 'failed'],
  ['unknown', 'pending'],
  ['method error', 'unknown'],
  ['missing method', 'unknown'],
  ['missing binding check', 'unknown'],
] as const)('does not confirm using a V1 reply with %s', async (scenario, status) => {
  const f = await receiptFixture({
    missingMethod: scenario === 'missing method',
    missingBindingCheck: scenario === 'missing binding check',
  });
  const before = f.database.mutations.length;
  switch (scenario) {
    case 'wrong hash':
    case 'malformed hash': {
      const otherValue = canonicalJson({ ...journalWriteRecord(f.write()), ver: uuid(6) });
      f.getJournalSaveReceipt.mockResolvedValue({
        ...f.proof,
        receipt: {
          state: 'saved',
          savedAt: f.savedAt,
          valueSha256:
            scenario === 'wrong hash'
              ? createHash('sha256').update(otherValue).digest('hex')
              : 'g'.repeat(64),
        },
      });
      break;
    }
    case 'wrong receipt version':
    case 'other request':
      f.getJournalSaveReceipt.mockResolvedValue({
        ...f.proof,
        address: {
          ...f.address,
          ...(scenario === 'wrong receipt version' ? { ver: uuid(6) } : { requestId: uuid(6) }),
        },
      });
      break;
    case 'addressed bytes under a different version':
      f.facade.read.mockResolvedValue(
        inspectRecords({
          entries: { [f.key]: JSON.stringify({ ...journalWriteRecord(f.write()), ver: uuid(6) }) },
        }),
      );
      break;
    case 'pending':
    case 'failed':
    case 'unknown':
      f.getJournalSaveReceipt.mockResolvedValue({ ...f.proof, receipt: { state: scenario } });
      break;
    case 'method error':
      f.getJournalSaveReceipt.mockRejectedValue(new Error('Receipt unavailable'));
      break;
  }

  await tick(1100);
  await vi.waitFor(async () => {
    await tick(1000);
    expect(f.form.view().delivery).toEqual({ state: status });
    if (scenario !== 'missing method')
      expect(f.getJournalSaveReceipt).toHaveBeenCalledWith(binding, f.address);
  });
  expect(f.database.mutations).toHaveLength(before);
  expect(f.disk(f.key)).toEqual(f.draft);
  f.form.close();
});

it.each(['complete', 'abort'] as const)(
  'settles receipt-driven deletion only after IndexedDB %s',
  async (outcome) => {
    const f = await receiptFixture();
    await vi.waitFor(async () => {
      await tick(1000);
      expect(f.form.view().delivery).toEqual({ state: 'saved', savedAt: f.savedAt });
      expect(f.database.mutations.some(({ finished }) => !finished)).toBe(true);
    });
    const removing = await f.mutation();
    removing.succeedRequest();
    await tick();
    expect(f.disk(f.key)).toEqual(f.draft);
    expect(f.form.view().local).toBe('committed');
    if (outcome === 'complete') removing.complete();
    else removing.abort();
    await tick();

    expect(f.disk(f.key)).toEqual(outcome === 'complete' ? undefined : f.draft);
    expect(f.form.view().local).toBe(outcome === 'complete' ? 'idle' : 'committed');
    if (outcome === 'abort') expect(f.form.view().message).toContain('Не удалось удалить');
    f.form.close();
  },
);

it('keeps an equal journal draft with a different intent after the first editor receives its own receipt', async () => {
  const f = await receiptFixture();
  const otherStore = f.store();
  const second = await f.open(f.key, undefined, otherStore);
  expect(second.view().entry).toMatchObject({ key: f.key, text });
  expect(f.database.openNames).toEqual(['sp-telos-drafts', 'sp-telos-drafts']);
  const peerDraft = { ...f.draft, intentId: uuid(6) };
  expect(peerDraft.intentId).not.toBe(f.draft.intentId);
  otherStore.write(f.key, peerDraft);
  const writing = otherStore.flush();
  await f.drain();
  expect(await writing).toEqual({ ok: true });
  expect(f.disk(f.key)).toEqual(peerDraft);
  const before = f.database.mutations.length;

  await vi.waitFor(async () => {
    await tick(1000);
    expect(f.form.view().delivery).toEqual({ state: 'saved', savedAt: f.savedAt });
  });
  await f.drain();
  expect(f.getJournalSaveReceipt).toHaveBeenCalledWith(binding, f.address);
  expect(f.database.mutations).toHaveLength(before);
  expect(f.disk(f.key)).toEqual(peerDraft);
  expect(await otherStore.read(f.key)).toMatchObject({ value: peerDraft, failed: false });
  second.close();
  f.form.close();
});

it('withdraws the journal confirmation on the first poll after a binding rotation', async () => {
  const f = await receiptFixture();
  await vi.waitFor(async () => {
    await tick(1000);
    await f.drain();
    expect(f.form.view().delivery).toEqual({ state: 'saved', savedAt: f.savedAt });
    expect(f.disk(f.key)).toBeUndefined();
  });
  const receiptCalls = f.getJournalSaveReceipt.mock.calls.length;
  const before = f.database.mutations.length;
  f.rotate();
  await tick(5000);
  expect(f.form.view().delivery).toEqual({ state: 'unknown' });
  expect(f.getJournalSaveReceipt).toHaveBeenCalledTimes(receiptCalls);
  expect(f.database.mutations).toHaveLength(before);
  f.form.close();
});

it('needs its own receipt to confirm a save and preserves newer draft text', async () => {
  const f = fixture();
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
  const digestReady = createDeferred();
  const digestGate = createDeferred();
  const realDigest = crypto.subtle.digest.bind(crypto.subtle);
  const digestSpy = vi
    .spyOn(crypto.subtle, 'digest')
    .mockImplementation(async (algorithm, data) => {
      const result = await realDigest(algorithm, data);
      digestReady.resolve();
      await digestGate.promise;
      return result;
    });
  form.input({ text: 'Отправленный вариант' });
  await f.save(form);
  const previous = f.acknowledge(1, Date.now());
  const reply = createDeferred();
  const receiptStarted = createDeferred();
  const readReceipt = f.facade.readReceipt.getMockImplementation()!;
  f.facade.readReceipt.mockImplementationOnce(async (address) => {
    receiptStarted.resolve();
    const receipt = await readReceipt(address);
    await reply.promise;
    return receipt;
  });
  await tick(1000);
  await digestReady.promise;
  digestSpy.mockRestore();
  digestGate.resolve();
  await tick();
  await tick(1000);
  await receiptStarted.promise;
  expect(f.facade.readReceipt).toHaveBeenCalledWith(previous);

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
