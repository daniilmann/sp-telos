import { afterEach, expect, it, vi } from 'vitest';
import { EDIT_INTERVAL_MS } from '../../src/app/commands';
import { canonicalJson, WIPE_KEY } from '../../src/core/records';
import {
  createDeferred,
  manualPlan,
  stubContextualMessageBridge,
  versionOf,
} from '../fakes/fake-facade';
import {
  context,
  creation,
  entry,
  entryKey,
  executor,
  expectNoWrite,
  goal,
  handoff,
  journalCommand,
  rejected,
  wipe,
  wipeVer,
} from '../fakes/journal-executor';

const tombstone = canonicalJson({ v: 2, ver: versionOf(entry(29)), at: 29, deleted: true });
const otherKey = entryKey.replace(/1$/, '2');

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it.each([
  ['marker', 'wipe-precondition'],
  ['target tombstone', 'plan-precondition'],
  ['unrelated tombstone', undefined],
  ['marker after the last check', undefined],
  ['exact replay', undefined],
] as const)('checks a queued diary command when delivery is %s', async (delivery, code) => {
  vi.useFakeTimers();
  const host = await executor(delivery === 'exact replay' ? { [WIPE_KEY]: wipe } : {});
  stubContextualMessageBridge(host, context);
  const { sendJournalApply } = await import('../../src/platform/iframe-messaging');
  const expectedWipe = delivery === 'exact replay' ? wipeVer : 'absent';
  expect(await sendJournalApply(journalCommand(creation, expectedWipe)).outcome).toMatchObject(
    handoff(creation),
  );
  host.captureJournalWrite.mockClear();

  // Keep the journal command behind a real predecessor, independently of its edit interval.
  const gate = createDeferred();
  host.beforeHandoff.mockReturnValueOnce(gate.promise);
  const predecessor = host.deliver({ cmd: 'apply', plan: manualPlan(goal) });
  await vi.advanceTimersByTimeAsync(0);
  expect(host.beforeHandoff).toHaveBeenCalledExactlyOnceWith(goal.key);

  const replay = delivery === 'exact replay';
  const write = replay ? creation : entry(21, undefined, creation);
  const attempt = sendJournalApply({ ...journalCommand(write, expectedWipe), paceEditing: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(host.captureJournalWrite).not.toHaveBeenCalled();

  if (delivery === 'marker') host.receiveSync(WIPE_KEY, wipe);
  if (delivery === 'target tombstone') host.receiveSync(entryKey, tombstone);
  if (delivery === 'unrelated tombstone') host.receiveSync(otherKey, tombstone);
  if (delivery === 'marker after the last check') {
    host.beforeCaptureEffect.mockImplementationOnce(() => {
      host.receiveSync(WIPE_KEY, wipe);
    });
  }
  gate.resolve();
  await predecessor;
  host.api.persistDataSynced.mockClear();
  await vi.advanceTimersByTimeAsync(EDIT_INTERVAL_MS);

  const result = await attempt.outcome;
  if (code) {
    expect(result).toEqual({ ...rejected(code), requestId: attempt.requestId });
    expectNoWrite(host);
    expect(host.committed().entries[entryKey]).toBe(
      code === 'plan-precondition' ? tombstone : creation.value,
    );
    const next = { ...entry(22), key: otherKey };
    const accepted = sendJournalApply(
      journalCommand(next, code === 'wipe-precondition' ? wipeVer : 'absent'),
    );
    expect(await accepted.outcome).toMatchObject(handoff(next));
    expect(host.captureJournalWrite).toHaveBeenCalledTimes(1);
    expect(host.committed().entries[otherKey]).toBe(next.value);
  } else {
    expect(result).toEqual({
      kind: 'handoff',
      requestId: attempt.requestId,
      handoff: { transferred: replay ? 0 : 1, total: 1, writes: [write] },
    });
    expect(host.captureJournalWrite).toHaveBeenCalledExactlyOnceWith(context.journalBinding, {
      ...write,
      requestId: attempt.requestId,
      ver: versionOf(write),
      expectedWipe,
      forceSync: true,
    });
    expect(host.committed().entries[entryKey]).toBe(write.value);
    if (delivery === 'unrelated tombstone')
      expect(host.committed().entries[otherKey]).toBe(tombstone);
    if (delivery === 'marker after the last check')
      expect(host.committed().entries[WIPE_KEY]).toBe(wipe);
    expect(host.api.persistDataSynced).not.toHaveBeenCalled();
    expect(host.api.triggerSync).not.toHaveBeenCalled();
  }
});

it('rejects a target tombstone delivered during the edit interval and accepts the next valid command', async () => {
  vi.useFakeTimers();
  const host = await executor();
  expect(await host.submit(journalCommand())).toEqual(handoff(creation));
  host.captureJournalWrite.mockClear();
  const attempt = host.submit({
    ...journalCommand(entry(21, undefined, creation)),
    paceEditing: true,
  });
  await vi.advanceTimersByTimeAsync(EDIT_INTERVAL_MS - 1);
  expect(host.captureJournalWrite).not.toHaveBeenCalled();
  host.receiveSync(entryKey, tombstone);
  await vi.advanceTimersByTimeAsync(1);
  expect(await attempt).toEqual(rejected('plan-precondition'));
  expectNoWrite(host);
  const next = { ...entry(22), key: otherKey };
  expect(await host.submit(journalCommand(next))).toEqual(handoff(next));
});
