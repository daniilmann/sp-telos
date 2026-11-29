import { PluginHooks } from '@super-productivity/plugin-api';
import { expect, it, vi } from 'vitest';
import { buildPlan } from '../../src/core/plan';
import { WIPE_KEY } from '../../src/core/records';
import { linkedRecordKey } from '../../src/platform/linked-record-keys';
import {
  baseAppState,
  baseTag,
  baseTask,
  createDeferred,
  goalWrite,
  manualPlan,
  versionOf,
} from '../fakes/fake-facade';
import {
  at,
  chosenPeriod,
  expectNoWrites,
  fixture,
  goal,
  local,
  openReview,
  settle,
  statement,
} from '../fakes/linked-view';
import { reviewChain, reviewEntries, reviewWrite } from '../fakes/quarter-review-data';

const goalWithSphere = {
  ...goal,
  value: JSON.stringify({ ...JSON.parse(goal.value), sphereTagKey: 'tag:team' }),
};
const other = goalWrite(2, 12);
const unknownVersion = JSON.stringify({ ...JSON.parse(other.value), v: 99 });

it.each([PluginHooks.DATA_CHANGED, PluginHooks.PERSISTED_DATA_CHANGED])(
  'Refresh an open form without dropping input after %s',
  async (event) => {
    const f = await fixture({ [goal.key]: goalWithSphere.value });
    f.click('Цель 11');
    await vi.waitFor(() => {
      expect(f.view().view.ready).toBe(true);
    });
    expect(f.view().editor.input({ action: 'edit', fields: { statement } })).toBe(true);
    await f.commitInput();
    const draft = f.disk();
    expect(draft).toMatchObject({ fields: local.fields });

    const getAppState = f.host.api.getAppState.getMockImplementation()!;
    const reached = vi.fn();
    const release = createDeferred();
    f.host.api.getAppState.mockImplementationOnce(async () => {
      const stale = await getAppState();
      reached();
      await release.promise;
      return stale;
    });
    await f.signal(event);
    await vi.waitFor(() => {
      expect(reached).toHaveBeenCalledOnce();
    });
    f.host.api.getAppState.mockResolvedValue(
      baseAppState({}, { team: baseTag('team', 'Newest sphere') }),
    );
    await f.signal(event);
    await vi.waitFor(() => {
      expect(f.text()).toContain('Newest sphere');
    });
    release.resolve();
    await settle();
    expect(f.text()).toContain('Newest sphere');
    expect(f.text()).not.toContain('Old sphere');
    expect(f.view().view).toMatchObject({
      key: goal.key,
      intent: { action: 'edit', fields: { statement } },
    });
    expect(f.disk()).toEqual(draft);
    expect(f.commands('apply')).toHaveLength(0);
  },
);

it('reads an archive-only change on explicit refresh and keeps the open input', async () => {
  const archivedTask = 'task:archive';
  const key = await linkedRecordKey(archivedTask);
  const metadata = buildPlan(
    'manual',
    [
      {
        key,
        base: 'absent',
        record: { kind: 'task-meta', taskKey: archivedTask },
      },
    ],
    { at, newId: () => crypto.randomUUID() },
  ).writes[0]!;
  const f = await fixture({ [goal.key]: goal.value, [key]: metadata.value });
  f.host.api.getArchivedTasks.mockResolvedValue([baseTask('archive', 'Before archive change')]);
  f.view().open(key);
  await vi.waitFor(() => {
    expect(f.view().view.ready).toBe(true);
  });
  const fields = { sphereTagKey: 'tag:team' };
  expect(f.view().editor.input({ action: 'edit', fields })).toBe(true);
  await f.commitInput();
  const draft = f.disk(key);
  expect(draft).toMatchObject({ fields: { action: 'edit', ...fields } });
  expect.soft(f.text()).toContain('Before archive change');
  f.host.api.getArchivedTasks.mockResolvedValue([baseTask('archive', 'After archive change')]);
  f.click(/Обновить/);
  await vi.waitFor(() => {
    expect(f.text()).toContain('After archive change');
  });
  expect(f.text()).not.toContain('Before archive change');
  expect(f.view().view).toMatchObject({ key, intent: { action: 'edit', fields } });
  expect(f.disk(key)).toEqual(draft);
  expect(f.commands('apply')).toHaveLength(0);
});

it('Enter read-only at startup, ignore a stale block and recheck before each plan', async () => {
  const f = await fixture({ [goal.key]: goal.value, [other.key]: unknownVersion }, local);
  f.click('Цель 11');
  await vi.waitFor(() => {
    expect(f.view().view).toMatchObject({ ready: true, readOnly: true });
  });
  expect(f.text()).toMatch(/неизвестная версия схемы/);
  expect(f.view().view.intent.fields).toEqual({ statement });
  const before = f.commands('compatibility').length;

  const old = f.holdCompatibility();
  await f.signal(PluginHooks.PERSISTED_DATA_CHANGED);
  await vi.waitFor(() => old.received.promise);
  f.host.receiveImport({ [goal.key]: goal.value });
  await f.signal(PluginHooks.DATA_CHANGED);
  await vi.waitFor(() => {
    expect(f.view().view.readOnly).toBe(false);
  });
  expect(f.commands('compatibility')).toHaveLength(before + 2);
  old.release.resolve();
  await settle();
  expect(f.view().view.readOnly).toBe(false);
  expect(f.button('Сохранить')?.props.disabled).toBe(false);
  expect(f.view().view.intent.fields).toEqual({ statement });
  expect(f.disk()).toEqual(local);
  expect(f.commands('apply')).toHaveLength(0);

  f.host.receiveSync(other.key, unknownVersion);
  await f.view().editor.save();
  expect(f.commands('compatibility')).toHaveLength(before + 3);
  expect(f.view().view.readOnly).toBe(true);
  expect(f.commands('apply')).toHaveLength(0);
  expect(f.disk()).toEqual(local);
});

it('keeps the newer version, write mode and wipe when opening replies late', async () => {
  const fresh = goalWrite(1, 21);
  const draft = { ...local, baseVer: versionOf(fresh) };
  const f = await fixture({ [goal.key]: goal.value, [other.key]: unknownVersion }, draft);
  const opening = f.holdCompatibility();
  f.click('Цель 11');
  await opening.received.promise;
  await settle();
  expect(f.view().view.ready).toBeFalsy();

  const wipe = buildPlan('manual', [{ key: WIPE_KEY, base: 'absent', record: {} }], {
    at,
    newId: () => versionOf(other),
  }).writes[0]!;
  f.host.receiveImport({ [fresh.key]: fresh.value, [WIPE_KEY]: wipe.value });
  await f.signal(PluginHooks.DATA_CHANGED);
  await vi.waitFor(() => {
    expect(f.view().records[goal.key]).toMatchObject({ ver: versionOf(fresh) });
  });
  opening.release.resolve();
  await settle();
  await vi.waitFor(() => {
    expect(f.view().view.ready).toBe(true);
  });
  expect.soft(f.view().view.readOnly).toBe(false);
  expect.soft(f.view().view.record).toMatchObject({ ver: versionOf(fresh), statement: 'Цель 21' });
  expect.soft(f.view().view.wipe?.ver).toBe(versionOf(wipe));
  expect(f.disk()).toEqual(draft);
  expect(f.commands('apply')).toHaveLength(0);
});

it('retries a timed-out initial enumeration and keeps writes disabled until recovery', async () => {
  const healthy = createDeferred();
  const recover = vi.fn();
  const f = await fixture({ [goal.key]: goal.value }, undefined, (host) => {
    const list = host.api.listSyncedDataKeys.getMockImplementation()!;
    let attempt = 0;
    host.api.listSyncedDataKeys.mockImplementation(async (prefix) => {
      if (prefix === 'initiative:') {
        attempt += 1;
        if (attempt === 1) throw new Error('API call timeout');
        // The host compatibility check runs separately from the initial iframe read.
        if (attempt > 2) {
          recover();
          await healthy.promise;
        }
      }
      return list(prefix);
    });
  });
  const blocked = /Не удалось перечислить ключи для проверки схемы/;
  expect(f.text()).toMatch(blocked);
  expect(f.button('Создать')?.props.disabled).toBe(true);
  for (let elapsed = 0; elapsed < 30_000 && recover.mock.calls.length === 0; elapsed += 500) {
    await vi.advanceTimersByTimeAsync(500);
  }
  expect.soft(recover, 'automatic enumeration after API call timeout').toHaveBeenCalled();
  expect(f.text()).toMatch(blocked);
  expect(f.button('Создать')?.props.disabled).toBe(true);
  expect(f.commands('apply')).toHaveLength(0);

  healthy.resolve();
  await settle();
  expect.soft(f.text()).not.toMatch(blocked);
  expect(f.button('Создать')?.props.disabled).toBe(false);
  expect(
    f.reads.map(({ keys }) => keys),
    'initial read and exactly one retry',
  ).toEqual([[], []]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.reads).toHaveLength(2);
});

const chain = reviewChain(goal.key, 20);
const baseline = chain.fact(30, 'Baseline measurement');
const updated = chain.fact(31, 'Fact delivered after open');
const quarterEntries = reviewEntries(goal, chain.objective, chain.kr, baseline);
const incompatible = /Не удалось проверить совместимость основы/;

it.each(['delayed', 'host error', 'timeout'] as const)(
  'QF-14 publishes the raw refresh while compatibility is %s',
  async (mode) => {
    const f = await fixture(quarterEntries);
    await openReview(f);
    expect(f.text()).toContain('Baseline measurement');
    const index = f.reads.length;
    const listed = f.listResults.length;
    const writes = f.stateWrites();
    const barrier = f.holdCompatibility(
      mode === 'host error' ? 'Compatibility refused' : undefined,
    );
    f.host.receiveSync(updated.key, updated.value);
    const expected = f.host.committed().entries;
    await f.signal(PluginHooks.PERSISTED_DATA_CHANGED);
    await barrier.received.promise;
    const [raw] = f.reads.slice(index);
    expect(f.reads.slice(index).map(({ keys }) => keys)).toEqual([[]]);
    expect((await raw!.transport).entries[updated.key]).toBe(updated.value);
    expect
      .soft(f.text(), 'raw fact before compatibility settles')
      .toContain('Fact delivered after open');
    expect.soft(raw!.subscriptions(), 'one raw observer and one combined observer').toBe(2);
    expect(f.listResults).toHaveLength(listed);
    const rawUpdates = f.stateUpdates().slice(writes);
    expect.soft(rawUpdates, 'one route update for the raw completion').toHaveLength(1);
    const afterRaw = f.stateWrites();

    if (mode === 'timeout') {
      await vi.advanceTimersByTimeAsync(29_999);
      expect(f.listResults).toHaveLength(listed);
      await vi.advanceTimersByTimeAsync(1);
    } else {
      barrier.release.resolve();
      await settle();
    }
    expect(f.listResults).toHaveLength(listed + 1);
    expect(
      f.stateUpdates().slice(afterRaw),
      'combined publication does not notify the quarter route again',
    ).not.toContain(rawUpdates[0]);
    expect(f.text()).toContain('Fact delivered after open');
    expect(f.text()).not.toMatch(/Данные неполны|Не удалось прочитать|ранее получен/i);
    expect(f.text()).not.toMatch(incompatible);
    expect(f.text().match(/Fact delivered after open/g)).toHaveLength(1);
    expect(f.reads).toHaveLength(index + 1);

    if (mode !== 'delayed') {
      f.click('К списку');
      expect(f.button('Создать')?.props.disabled).toBe(true);
      const failure = f.holdCompatibility(
        mode === 'host error' ? 'Compatibility refused' : undefined,
      );
      f.click('Цель 11');
      await failure.received.promise;
      if (mode === 'timeout') await vi.advanceTimersByTimeAsync(30_000);
      else failure.release.resolve();
      await settle();
      expect(f.view().view).toMatchObject({ ready: true, readOnly: true });
      expect(f.text()).toMatch(incompatible);
      failure.release.resolve();
    }
    barrier.release.resolve();
    expectNoWrites(f, expected);
  },
);

it('QF-14 shows the new raw fact while readonly getAllKeys is pending and after it aborts', async () => {
  const f = await fixture(quarterEntries);
  await openReview(f);
  expect(f.text()).toContain('Baseline measurement');
  const openNames = [...f.database.openNames];
  expect(openNames).toHaveLength(1);
  const firstList = f.listResults.length;
  const index = f.reads.length;
  const requested = f.database.abortNextReadonlyGetAllKeys();
  f.host.receiveSync(updated.key, updated.value);
  const expected = f.host.committed().entries;
  await f.signal(PluginHooks.PERSISTED_DATA_CHANGED);
  const abort = await requested;
  expect(f.listResults).toHaveLength(firstList);
  expect(f.reads).toHaveLength(index + 1);
  expect((await f.reads[index]!.transport).entries[updated.key]).toBe(updated.value);
  expect
    .soft(f.text(), 'raw fact before DraftStore.list settles')
    .toContain('Fact delivered after open');
  abort();
  await settle();
  expect(f.listResults.slice(firstList)).toEqual([{ keys: [], failed: true }]);
  expect(f.database.openNames).toEqual(openNames);
  expect(f.text()).toContain('Fact delivered after open');
  expect(f.text()).not.toMatch(/черновик|Данные неполны/i);
  expectNoWrites(f, expected);
});

it('QF-14 keeps receipt polling on the combined card path and catalog loads on the raw path', async () => {
  const f = await fixture(quarterEntries);
  const draft = {
    at,
    baseVer: versionOf(baseline),
    fields: {
      action: 'record-kr-value',
      krKey: chain.kr.key,
      value: 'Baseline measurement',
      expectedWipe: 'absent',
      plan: manualPlan(baseline),
    },
  };
  await f.seedDraft(baseline.key, draft);
  f.click('Key result 20');
  await vi.waitFor(() => {
    expect(f.view().measurementView.ready).toBe(true);
  });

  const observedPoll = async (next: typeof updated) => {
    const index = f.reads.length;
    const barrier = f.holdCompatibility();
    f.host.receiveSync(next.key, next.value);
    await vi.waitFor(
      () => {
        expect(f.reads).toHaveLength(index + 1);
      },
      { timeout: 3_000 },
    );
    await barrier.received.promise;
    expect(f.reads[index]!.keys).toEqual([baseline.key, chain.kr.key]);
    expect(f.reads[index]!.subscriptions(), 'receipt poll uses only the combined observer').toBe(1);
    expect((await f.reads[index]!.transport).entries[next.key]).toBe(next.value);
    return barrier;
  };

  const firstPoll = await observedPoll(updated);
  expect(f.host.api.getSyncedDataSaveState).toHaveBeenCalledWith([baseline.key]);
  expect(f.view().measurementView.measurements.map(({ key }) => key)).toEqual([baseline.key]);
  expect(f.text()).not.toContain('Fact delivered after open');
  firstPoll.release.resolve();
  await settle();
  expect(f.view().measurementView.measurements.map(({ key }) => key)).toEqual([
    baseline.key,
    updated.key,
  ]);
  expect(f.text()).toContain('Fact delivered after open');

  const polledOnly = chain.fact(32, 'Old result from receipt poll');
  const oldPoll = await observedPoll(polledOnly);
  f.click('К списку');
  await settle();
  const afterBack = f.reads.length;
  expect(f.reads[afterBack - 1]!.keys).toEqual([]);
  const current = reviewWrite(
    polledOnly.key,
    { kind: 'kr-value', krKey: chain.kr.key, value: 'Current catalog fact' },
    33,
  );
  f.host.receiveSync(current.key, current.value);
  const expected = f.host.committed().entries;
  await openReview(f);
  expect(f.reads.slice(afterBack).map(({ keys }) => keys)).toEqual([[]]);
  expect
    .soft(f.reads[afterBack]!.subscriptions(), 'catalog load additionally observes the raw result')
    .toBe(2);
  const quarter = f.text();
  expect(quarter).toContain(chosenPeriod);
  expect(quarter).toContain('Current catalog fact');
  expect(quarter).not.toContain('Old result from receipt poll');
  oldPoll.release.resolve();
  await settle();
  expect(f.text()).toBe(quarter);
  expect(f.disk(baseline.key)).toEqual(draft);
  expectNoWrites(f, expected, 1);
});
