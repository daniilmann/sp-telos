import { PluginHooks } from '@super-productivity/plugin-api';
import { expect, it } from 'vitest';
import { WIPE_KEY } from '../../src/core/records';
import {
  chosenPeriod,
  expectNoWrites,
  fixture,
  goal,
  openReview,
  otherPeriod,
  quarterTitle,
  remount,
  settle,
  startReviewRead,
} from '../fakes/linked-view';
import {
  reviewChain,
  reviewEntries,
  reviewOtherPeriod,
  reviewWrite,
} from '../fakes/quarter-review-data';

const q2 = reviewChain(goal.key, 20);
const q3 = reviewChain(goal.key, 30, reviewOtherPeriod);
const baseline = q2.fact(40, 'Baseline row');
const outside = q3.fact(41, 'Other quarter row');
const initial = reviewEntries(goal, q2.objective, q2.kr, q3.objective, q3.kr, baseline, outside);
const readError = /Не удалось прочитать данные/i;
const stale = /ранее получен/i;
const loading = /Загрузка/;
const staleKind = ['received', 'rejected'] as const;
type ViewFixture = Awaited<ReturnType<typeof fixture>>;

function update(f: ViewFixture, id: number, value: string) {
  const write = reviewWrite(baseline.key, { kind: 'kr-value', krKey: q2.kr.key, value }, id);
  f.host.receiveSync(write.key, write.value);
}

async function selectedReview(entries = initial) {
  const f = await fixture(entries);
  await openReview(f, true);
  expectReview(f, 'Baseline row');
  return f;
}

function expectReview(f: ViewFixture, row: string) {
  expect(f.text()).toContain(quarterTitle);
  expect(f.text()).toContain(chosenPeriod);
  expect(f.text()).toContain(row);
  expect(f.text()).not.toContain('Other quarter row');
}

async function openSinglePeriodWithDelayedCompatibility() {
  const f = await fixture(reviewEntries(goal, q2.objective, q2.kr, baseline));
  const compatibility = f.holdCompatibility();
  await openReview(f);
  await compatibility.received.promise;
  expect
    .soft(f.text(), 'the first full read opens the only period before compatibility')
    .toContain('Baseline row');
  compatibility.release.resolve();
  await settle();
  expectReview(f, 'Baseline row');
  return f;
}

function expectUnselectedPeriods(f: ViewFixture, message: string) {
  expect
    .soft(
      {
        periods: [chosenPeriod, otherPeriod].filter((period) => f.button(period)),
        hasSelection: f.button('К выбору периода') !== undefined,
      },
      message,
    )
    .toEqual({ periods: [chosenPeriod, otherPeriod], hasSelection: false });
}

it('QF-11 accepts the first completed raw read while the newer request is pending', async () => {
  const f = await selectedReview();
  const compatibility = f.holdCompatibility();
  update(f, 42, 'First completed row');
  const first = await startReviewRead(f);
  await compatibility.received.promise;
  update(f, 43, 'Second completed row');
  const second = await startReviewRead(f);
  const bytes = f.host.committed().entries;
  expectReview(f, 'Baseline row');

  first.resolve();
  await settle();
  expect
    .soft(f.text(), 'read 1 is accepted while read 2 is pending')
    .toContain('First completed row');
  expect(f.text()).not.toContain('Second completed row');

  second.resolve();
  await settle();
  expectReview(f, 'Second completed row');
  compatibility.release.resolve();
  await settle();
  expectReview(f, 'Second completed row');
  expect(f.text()).not.toMatch(/First completed row|Baseline row/);
  expectNoWrites(f, bytes);
});

it.each(staleKind)('QF-11 ignores an older %s after a newer raw success', async (kind) => {
  const f = await selectedReview();
  update(f, 42, 'Older row');
  const old = await startReviewRead(f, kind);
  const compatibility = f.holdCompatibility();
  update(f, 43, 'Newest row');
  const fresh = await startReviewRead(f);
  const bytes = f.host.committed().entries;
  await compatibility.received.promise;
  fresh.resolve();
  await settle();
  expect
    .soft(f.text(), 'new raw success is visible with compatibility still pending')
    .toContain('Newest row');
  const accepted = f.text();
  old.resolve();
  await settle();
  expect.soft(f.text(), 'old completion leaves rows, selection and status intact').toBe(accepted);
  compatibility.release.resolve();
  await settle();
  expectReview(f, 'Newest row');
  expect(f.text()).not.toMatch(readError);
  expectNoWrites(f, bytes);
});

it('QF-11 shows initial refusal, marks stale rows on a newer refusal, and recovers manually', async () => {
  const f = await fixture(initial);
  const opening = f.holdRead('rejected');
  await openReview(f);
  expect(f.text()).toMatch(loading);
  expect(f.text()).not.toMatch(readError);
  opening.resolve();
  await settle();
  expect.soft(f.text(), 'initial raw refusal has its own status').toMatch(readError);
  expect.soft(f.text()).not.toMatch(loading);
  expect(f.text()).not.toContain('Baseline row');
  f.click('Обновить');
  await settle();
  f.click(chosenPeriod);
  await settle();
  expectReview(f, 'Baseline row');

  update(f, 42, 'Older ignored row');
  const old = await startReviewRead(f);
  const olderFailure = await startReviewRead(f, 'rejected');
  const compatibility = f.holdCompatibility();
  const latestFailure = await startReviewRead(f, 'rejected');
  await compatibility.received.promise;
  const beforeRefusal = f.stateWrites();
  latestFailure.resolve();
  await settle();
  expectReview(f, 'Baseline row');
  expect
    .soft(f.text(), 'latest refusal is visible before compatibility settles')
    .toMatch(readError);
  expect.soft(f.text()).toMatch(stale);
  expect
    .soft(f.stateUpdates().slice(beforeRefusal), 'one route update for the raw refusal')
    .toHaveLength(1);
  const refused = f.text();
  old.resolve();
  olderFailure.resolve();
  await settle();
  expect
    .soft(f.text(), 'older success and refusal preserve the accepted error and previous rows')
    .toBe(refused);
  compatibility.release.resolve();

  update(f, 43, 'Recovered row');
  const bytes = f.host.committed().entries;
  f.click('Обновить');
  await settle();
  expectReview(f, 'Recovered row');
  expect(f.text()).not.toMatch(stale);
  expect(f.text()).not.toMatch(readError);
  expectNoWrites(f, bytes);
});

it.each(staleKind)(
  'QF-11 keeps the catalog visible when an old %s completes after exit',
  async (kind) => {
    const f =
      kind === 'received'
        ? await openSinglePeriodWithDelayedCompatibility()
        : await selectedReview();
    const old = await startReviewRead(f, kind);
    const bytes = f.host.committed().entries;
    f.click('К списку');
    await settle();
    expect(f.button(quarterTitle)).toBeDefined();
    const catalog = f.text();
    old.resolve();
    await settle();
    expect(f.text(), 'old outcome after exit leaves catalog and status unchanged').toBe(catalog);
    expectNoWrites(f, bytes);
  },
);

it.each(staleKind)(
  'QF-11 keeps the chosen quarter on reentry against a previous %s before and after fresh data',
  async (kind) => {
    const f = await selectedReview();
    update(f, 42, 'Previous visit row');
    const earlyOld = await startReviewRead(f, kind);
    const lateOld = await startReviewRead(f, kind);
    f.click('К списку');
    update(f, 43, 'Fresh visit row');
    const bytes = f.host.committed().entries;
    const fresh = f.holdRead();
    const index = f.reads.length;
    const compatibility = f.holdCompatibility();
    await openReview(f);
    await compatibility.received.promise;
    expect(f.reads.slice(index).map(({ keys }) => keys)).toEqual([[]]);
    expect(f.text()).toContain(chosenPeriod);
    expect(f.text()).toMatch(loading);
    expect(f.text()).not.toMatch(/Baseline row|Previous visit row|Fresh visit row/);
    const beforeFresh = f.text();

    earlyOld.resolve();
    await settle();
    expect(f.text(), 'the old visit cannot settle the new visit while it loads').toBe(beforeFresh);
    fresh.resolve();
    await settle();
    expect
      .soft(f.text(), 'reentry shows fresh data before compatibility')
      .toContain('Fresh visit row');
    expect(f.text()).toContain(chosenPeriod);
    expect(f.text()).not.toContain('Previous visit row');
    compatibility.release.resolve();
    await settle();
    expectReview(f, 'Fresh visit row');
    const afterFresh = f.text();
    lateOld.resolve();
    await settle();
    expect(f.text(), 'the old visit cannot settle an already populated new visit').toBe(afterFresh);
    expectNoWrites(f, bytes);
  },
);

it('QF-11 resets the selected quarter on a new wipe marker in the live View', async () => {
  const f = await selectedReview();
  update(f, 42, 'Before wipe row');
  const old = await startReviewRead(f);
  const oldFailure = await startReviewRead(f, 'rejected');
  const wipe = reviewWrite(WIPE_KEY, {}, 90);
  f.host.receiveSync(wipe.key, wipe.value);
  update(f, 43, 'After wipe row');
  const bytes = f.host.committed().entries;
  const compatibility = f.holdCompatibility();
  const index = f.reads.length;
  await f.signal(PluginHooks.PERSISTED_DATA_CHANGED);
  await compatibility.received.promise;
  expect((await f.reads[index]!.transport).entries[WIPE_KEY]).toBe(wipe.value);
  expectUnselectedPeriods(
    f,
    'the new wipe resets selection and offers periods before compatibility',
  );
  compatibility.release.resolve();
  await settle();
  expect(f.button(chosenPeriod)).toBeDefined();
  expect(f.button(otherPeriod)).toBeDefined();
  expect(f.text()).not.toMatch(/After wipe row|Before wipe row/);
  f.click(chosenPeriod);
  expectReview(f, 'After wipe row');
  const afterWipe = f.text();
  old.resolve();
  oldFailure.resolve();
  await settle();
  expect(f.text()).toBe(afterWipe);
  await f.signal(PluginHooks.PERSISTED_DATA_CHANGED);
  expect(f.text(), 'rereading the same wipe does not reset a fresh selection').toBe(afterWipe);
  expectNoWrites(f, bytes);
});

it.each(['import', 'profile'] as const)(
  'QF-11 resets selection on %s and blocks late outcomes after the old View unmounts',
  async (kind) => {
    const previousPeriod = reviewChain(goal.key, 30, '2026-Q4');
    const f = await selectedReview({ ...initial, ...reviewEntries(previousPeriod.objective) });
    update(f, 42, 'Unmounted view row');
    const old = await startReviewRead(f);
    const oldFailure = await startReviewRead(f, 'rejected');
    const replacement = reviewWrite(
      baseline.key,
      { kind: 'kr-value', krKey: q2.kr.key, value: 'Replacement context row' },
      43,
    );
    const oldBytes = f.host.committed().entries;
    const bytes = { ...initial, ...reviewEntries(replacement) };
    const next = await remount(f, bytes, kind);
    expect(next.button(quarterTitle)).toBeDefined();
    const compatibility = next.holdCompatibility();
    const fresh = next.holdRead();
    const index = next.reads.length;
    await openReview(next);
    await compatibility.received.promise;
    expect(next.text()).toMatch(loading);
    expect((await next.reads[index]!.transport).entries[replacement.key]).toBe(replacement.value);
    fresh.resolve();
    await settle();
    expectUnselectedPeriods(
      next,
      'the new View offers periods from the fresh read before compatibility',
    );
    compatibility.release.resolve();
    await settle();
    expect(next.button(chosenPeriod)).toBeDefined();
    expect(next.button(otherPeriod)).toBeDefined();
    expect(next.text()).not.toMatch(/Unmounted view row|Replacement context row/);
    next.click(chosenPeriod);
    expectReview(next, 'Replacement context row');
    const current = next.text();
    const writes = next.stateWrites();
    old.resolve();
    oldFailure.resolve();
    await settle();
    expect(next.stateWrites(), 'disposed View cannot call a state setter').toBe(writes);
    expect(next.text()).toBe(current);
    expectNoWrites(f, kind === 'import' ? bytes : oldBytes);
    expectNoWrites(next, bytes);
  },
);

it('shows a choice on a first partial read and hides local-only measurements', async () => {
  const unread = q2.fact(45, 'Temporarily unread row');
  const local = q2.fact(46, 'Local-only row');
  const bytes = reviewEntries(goal, q2.objective, q2.kr, baseline, unread);
  const f = await fixture(bytes);
  const draft = {
    at: 1,
    baseVer: 'absent',
    fields: {
      action: 'record-kr-value',
      krKey: q2.kr.key,
      value: 'Local-only row',
      expectedWipe: 'absent',
    },
  };
  await f.seedDraft(local.key, draft);
  const read = f.host.api.loadSyncedData.getMockImplementation()!;
  f.host.api.loadSyncedData.mockImplementation((key) =>
    key === unread.key ? Promise.reject(new Error('Unread key')) : read(key),
  );

  const index = f.reads.length;
  await openReview(f);
  expect((await f.reads[index]!.transport).unreadKeys).toEqual([unread.key]);
  expect(f.button(chosenPeriod)).toBeDefined();
  expect(f.text()).not.toContain('Baseline row');
  expect
    .soft(f.text(), 'partial read warns before the user has made a choice')
    .toMatch(/Данные неполны/i);
  f.click(chosenPeriod);
  expectReview(f, 'Baseline row');
  expect(f.text()).not.toMatch(
    /В текущих данных нет внесённых фактов|Temporarily unread row|Local-only row|Сохранено/,
  );

  f.host.api.loadSyncedData.mockImplementation(read);
  f.click('Обновить');
  await settle();
  expectReview(f, 'Temporarily unread row');
  expect(f.text()).not.toMatch(/Данные неполны|Local-only row|Сохранено/i);
  expect(f.disk(local.key)).toEqual(draft);
  expectNoWrites(f, bytes, 1);
});

it('QF-11 allows a manual raw refresh when hook registration fails', async () => {
  const f = await fixture(initial, undefined, undefined, {
    denyHook: PluginHooks.PERSISTED_DATA_CHANGED,
  });
  expect(f.api.registerHook.mock.calls.map(([hook]) => hook)).toContain(
    PluginHooks.PERSISTED_DATA_CHANGED,
  );
  await openReview(f, true);
  expect(f.text()).toContain('Baseline row');
  expect.soft(f.text()).toMatch(/Не удалось подписаться на обновления/);
  update(f, 44, 'Manually refreshed row');
  const expected = f.host.committed().entries;
  const index = f.reads.length;
  const barrier = f.holdCompatibility();
  f.click('Обновить');
  await settle();
  await barrier.received.promise;
  expect
    .soft(f.text(), 'manual refresh publishes before compatibility')
    .toContain('Manually refreshed row');
  expect(f.reads.slice(index).map(({ keys }) => keys)).toEqual([[]]);
  barrier.release.resolve();
  await settle();
  expect(f.text()).toContain('Manually refreshed row');
  expect.soft(f.text()).toMatch(/Не удалось подписаться на обновления/);
  expectNoWrites(f, expected);
});
