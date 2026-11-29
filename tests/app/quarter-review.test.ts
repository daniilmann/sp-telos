import { expect, it } from 'vitest';
import type {
  QuarterKeyResult,
  QuarterLabel,
  QuarterObjective,
} from '../../src/core/quarter-review';
import type { ReadSnapshot } from '../../src/platform/facade';
import { goalWrite } from '../fakes/fake-facade';
import {
  reviewChain,
  reviewEntries,
  reviewOtherPeriod,
  reviewPeriod,
  reviewWrite,
} from '../fakes/quarter-review-data';

type EmptyReason = 'absent' | 'partial';
type QuarterReadOutcome =
  | { stamp: number; kind: 'received'; snapshot: ReadSnapshot }
  | { stamp: number; kind: 'rejected' };
type QuarterReadState =
  | { stamp: number; kind: 'loading' }
  | { stamp: number; kind: 'received'; snapshot: ReadSnapshot }
  | { stamp: number; kind: 'rejected'; snapshot?: ReadSnapshot };

interface QuarterViewModel {
  readonly phase: 'loading' | 'ready' | 'error' | 'stale';
  readonly labels: readonly QuarterLabel[];
  readonly selected: string | null;
  readonly selection: 'unselected' | 'present' | 'unavailable';
  readonly objectives: readonly (Omit<QuarterObjective, 'keyResults'> & {
    readonly emptyReason?: EmptyReason;
    readonly keyResults: readonly (QuarterKeyResult & { readonly emptyReason?: EmptyReason })[];
  })[];
  readonly incomplete: boolean;
  readonly hasDeletedLinks: boolean;
  readonly emptyReason?: EmptyReason;
}

interface QuarterReviewApi {
  projectQuarterSnapshot(state: QuarterReadState, selected: string | null): QuarterViewModel;
  settleQuarterRead(state: QuarterReadState, event: QuarterReadOutcome): QuarterReadState;
}

async function loadQuarterApi<Name extends keyof QuarterReviewApi>(
  ...names: readonly Name[]
): Promise<Pick<QuarterReviewApi, Name>> {
  const modulePath = '../../src/app/quarter-review';
  const api = await (import(modulePath) as Promise<QuarterReviewApi>).catch((cause: unknown) => {
    throw Object.assign(new Error(`Expected app/quarter-review to export ${names.join(' and ')}`), {
      cause,
    });
  });
  for (const name of names) expect(api[name], name).toBeTypeOf('function');
  return api;
}

const initial: QuarterReadState = { stamp: 0, kind: 'loading' };
const annual = goalWrite(1, 11);
const chain = reviewChain(annual.key, 20);
const other = reviewChain(annual.key, 30, reviewOtherPeriod);
const first = chain.fact(40, '0');
const second = chain.fact(41, 'new line\ncontinued');
const otherFact = other.fact(42, 'other quarter');
const entries = (...facts: ReadonlyArray<typeof first>) =>
  reviewEntries(annual, chain.objective, chain.kr, ...facts);
const received = (stamp: number, snapshot: ReadSnapshot): QuarterReadOutcome => ({
  stamp,
  kind: 'received',
  snapshot,
});
const rejected = (stamp: number): QuarterReadOutcome => ({ stamp, kind: 'rejected' });
const facts = (view: QuarterViewModel) =>
  view.objectives.flatMap(({ keyResults }) =>
    keyResults.flatMap(({ facts }) => facts.map(({ key, value }) => ({ key, value }))),
  );
const project = (snapshot: ReadSnapshot, selected: string | null = reviewPeriod) =>
  loadQuarterApi('projectQuarterSnapshot').then(({ projectQuarterSnapshot }) =>
    projectQuarterSnapshot({ stamp: 1, kind: 'received', snapshot }, selected),
  );

it('QF-08 treats unread keys alone and a read limitation alone as incomplete', async () => {
  const unknown = await project({ entries: {}, unreadKeys: [first.key] }, null);
  expect(unknown).toMatchObject({
    phase: 'ready',
    selection: 'unselected',
    labels: [],
    objectives: [],
    incomplete: true,
    emptyReason: 'partial',
  });

  const limited = await project(
    { entries: entries(first), readOnlyReason: 'Не удалось перечислить ключи.' },
    null,
  );
  expect(limited).toMatchObject({
    phase: 'ready',
    selection: 'unselected',
    labels: [{ key: reviewPeriod, label: 'II квартал 2026', kind: 'period' }],
    incomplete: true,
  });
  expect(limited.emptyReason).toBeUndefined();
  const selected = await project({
    entries: entries(first),
    readOnlyReason: 'Не удалось перечислить ключи.',
  });
  expect(facts(selected)).toEqual([{ key: first.key, value: '0' }]);
});

it('QF-05 distinguishes absent quarters, KRs and facts from incomplete sections', async () => {
  const empty = await project({ entries: reviewEntries(annual) }, null);
  expect(empty).toMatchObject({
    labels: [],
    objectives: [],
    phase: 'ready',
    incomplete: false,
    emptyReason: 'absent',
  });

  const withNoKr = reviewEntries(annual, chain.objective, other.objective, other.kr);
  const complete = await project({ entries: withNoKr });
  expect(complete.objectives).toMatchObject([
    { key: chain.objective.key, keyResults: [], emptyReason: 'absent' },
  ]);
  const partial = await project({ entries: withNoKr, unreadKeys: [chain.kr.key] });
  expect(partial.objectives).toMatchObject([
    { key: chain.objective.key, keyResults: [], emptyReason: 'partial' },
  ]);

  const fullKr = await project({ entries: withNoKr }, reviewOtherPeriod);
  const partialKr = await project(
    { entries: withNoKr, unreadKeys: [otherFact.key] },
    reviewOtherPeriod,
  );
  expect(fullKr.objectives).toMatchObject([
    { keyResults: [{ key: other.kr.key, facts: [], emptyReason: 'absent' }] },
  ]);
  expect(partialKr.objectives).toMatchObject([
    { keyResults: [{ key: other.kr.key, facts: [], emptyReason: 'partial' }] },
  ]);
});

it('QF-06 projects only the live readable fact without turning it into a receipt', async () => {
  const removed = reviewWrite(second.key, { deleted: true }, 90);
  // The local draft key is absent from what the host exposed. There is no receipt input.
  const localDraftKey = chain.fact(43, 'local draft only').key;
  const snapshot = { entries: Object.freeze(entries(first, removed)) };
  const before = Object.entries(snapshot.entries);
  const vm = await project(snapshot);
  expect(vm).toMatchObject({ incomplete: false, hasDeletedLinks: false, selection: 'present' });
  expect(facts(vm)).toEqual([{ key: first.key, value: '0' }]);
  const [fact] = vm.objectives[0]!.keyResults[0]!.facts;
  expect(fact).toEqual({ ...JSON.parse(first.value), key: first.key });
  expect(snapshot.entries[localDraftKey]).toBeUndefined();
  expect(Object.entries(snapshot.entries)).toEqual(before);
});

it('QF-08 replaces a full read with each partial read without merging facts or labels', async () => {
  const { projectQuarterSnapshot, settleQuarterRead } = await loadQuarterApi(
    'settleQuarterRead',
    'projectQuarterSnapshot',
  );
  const full = {
    entries: { ...entries(first, second), ...reviewEntries(other.objective, other.kr) },
  };
  const one = { entries: entries(first), unreadKeys: [second.key] };
  const two = { entries: entries(second), unreadKeys: [first.key] };
  let state = settleQuarterRead(initial, received(1, full));
  const show = () => projectQuarterSnapshot(state, reviewPeriod);
  expect(facts(show()).map(({ key }) => key)).toEqual([first.key, second.key]);
  expect(show().labels.map(({ key }) => key)).toEqual([reviewPeriod, reviewOtherPeriod]);

  state = settleQuarterRead(state, received(2, one));
  expect(show()).toMatchObject({ phase: 'ready', incomplete: true, selection: 'present' });
  expect(facts(show())).toEqual([{ key: first.key, value: '0' }]);
  expect(show().labels.map(({ key }) => key)).toEqual([reviewPeriod]);

  state = settleQuarterRead(state, received(3, two));
  expect(show()).toMatchObject({ phase: 'ready', incomplete: true, selection: 'present' });
  expect(facts(show())).toEqual([{ key: second.key, value: 'new line\ncontinued' }]);
  expect(show().labels.map(({ key }) => key)).toEqual([reviewPeriod]);
});

it('QF-03 keeps an unavailable selection, distinguishes temporary loss, and restores it', async () => {
  const { projectQuarterSnapshot, settleQuarterRead } = await loadQuarterApi(
    'projectQuarterSnapshot',
    'settleQuarterRead',
  );
  const live = { entries: entries(first) };
  const missing = { entries: reviewEntries(annual, other.objective, other.kr, otherFact) };
  let state = settleQuarterRead(initial, received(1, live));
  const show = () => projectQuarterSnapshot(state, reviewPeriod);
  expect(facts(show())).toEqual([{ key: first.key, value: '0' }]);

  state = settleQuarterRead(state, received(2, { ...missing, unreadKeys: [chain.objective.key] }));
  expect(show()).toMatchObject({
    selected: reviewPeriod,
    selection: 'unavailable',
    incomplete: true,
    objectives: [],
    labels: [{ key: reviewOtherPeriod }],
  });

  state = settleQuarterRead(state, received(3, missing));
  expect(show()).toMatchObject({
    selected: reviewPeriod,
    selection: 'unavailable',
    incomplete: false,
    objectives: [],
    labels: [{ key: reviewOtherPeriod }],
  });

  state = settleQuarterRead(state, received(4, { entries: entries(second) }));
  expect(show()).toMatchObject({ selected: reviewPeriod, selection: 'present', incomplete: false });
  expect(facts(show())).toEqual([{ key: second.key, value: 'new line\ncontinued' }]);
});

it.each(['KR', 'Objective'] as const)(
  'QF-09/12 distinguishes a missing %s from its tombstone and recovers the chain',
  async (parent) => {
    const { projectQuarterSnapshot, settleQuarterRead } = await loadQuarterApi(
      'projectQuarterSnapshot',
      'settleQuarterRead',
    );
    const [missing, present] =
      parent === 'KR' ? [chain.kr, chain.objective] : [chain.objective, chain.kr];
    const base = reviewEntries(annual, present, first, other.objective, other.kr, otherFact);
    const tombstone = reviewWrite(missing.key, { deleted: true }, 91);
    let state = settleQuarterRead(initial, received(1, { entries: base }));
    const show = (selected = reviewPeriod) => projectQuarterSnapshot(state, selected);
    expect(show()).toMatchObject({ incomplete: true, hasDeletedLinks: false });
    expect(facts(show())).toEqual([]);
    expect(facts(show(reviewOtherPeriod))).toEqual([
      { key: otherFact.key, value: 'other quarter' },
    ]);

    state = settleQuarterRead(
      state,
      received(2, { entries: Object.freeze({ ...base, ...reviewEntries(tombstone) }) }),
    );
    expect(show()).toMatchObject({ incomplete: false, hasDeletedLinks: true });
    expect(facts(show())).toEqual([]);
    expect(facts(show(reviewOtherPeriod))).toEqual([
      { key: otherFact.key, value: 'other quarter' },
    ]);

    state = settleQuarterRead(
      state,
      received(3, { entries: { ...base, ...reviewEntries(missing) } }),
    );
    expect(show()).toMatchObject({
      incomplete: false,
      hasDeletedLinks: false,
      selection: 'present',
    });
    expect(facts(show())).toEqual([{ key: first.key, value: '0' }]);
  },
);

it('QF-11 distinguishes loading, initial rejection, stale rows and recovered rows', async () => {
  const { projectQuarterSnapshot, settleQuarterRead } = await loadQuarterApi(
    'projectQuarterSnapshot',
    'settleQuarterRead',
  );
  let state: QuarterReadState = initial;
  const show = () => projectQuarterSnapshot(state, reviewPeriod);
  expect(show()).toMatchObject({ phase: 'loading', labels: [], objectives: [] });
  expect(show().emptyReason).toBeUndefined();
  state = settleQuarterRead(state, rejected(1));
  expect(show()).toMatchObject({ phase: 'error', labels: [], objectives: [] });
  expect(show().emptyReason).toBeUndefined();

  state = settleQuarterRead(
    state,
    received(2, { entries: entries(first), unreadKeys: [second.key] }),
  );
  state = settleQuarterRead(state, rejected(3));
  expect(show()).toMatchObject({ phase: 'stale', selection: 'present', incomplete: true });
  expect(facts(show())).toEqual([{ key: first.key, value: '0' }]);

  state = settleQuarterRead(state, received(4, { entries: entries(second) }));
  expect(show()).toMatchObject({ phase: 'ready', selection: 'present', incomplete: false });
  expect(facts(show())).toEqual([{ key: second.key, value: 'new line\ncontinued' }]);
});

it.each(['received', 'rejected'] as const)(
  'QF-11 keeps a newer %s when earlier and duplicate completions disagree',
  async (kind) => {
    const { projectQuarterSnapshot, settleQuarterRead } = await loadQuarterApi(
      'settleQuarterRead',
      'projectQuarterSnapshot',
    );
    const firstRead = { entries: entries(first) };
    const secondRead = { entries: entries(second) };
    const established = settleQuarterRead(initial, received(1, firstRead));
    const state = settleQuarterRead(
      established,
      kind === 'received' ? received(2, secondRead) : rejected(2),
    );
    const shown = projectQuarterSnapshot(state, reviewPeriod);
    expect(shown.phase).toBe(kind === 'received' ? 'ready' : 'stale');
    expect(facts(shown).map(({ key }) => key)).toEqual([
      kind === 'received' ? second.key : first.key,
    ]);
    for (const outcome of [
      received(1, firstRead),
      rejected(1),
      received(2, firstRead),
      rejected(2),
    ]) {
      const ignored = settleQuarterRead(state, outcome);
      expect(ignored).toEqual(state);
      expect(projectQuarterSnapshot(ignored, reviewPeriod)).toEqual(shown);
    }
  },
);

it('QF-11 rejects a completion at the opening watermark even before the first snapshot', async () => {
  const { settleQuarterRead } = await loadQuarterApi('settleQuarterRead');
  const opening: QuarterReadState = { kind: 'loading', stamp: 2 };
  expect(settleQuarterRead(opening, received(2, { entries: entries(first) }))).toEqual(opening);
  expect(settleQuarterRead(opening, rejected(1))).toEqual(opening);
  expect(settleQuarterRead(opening, received(3, { entries: entries(second) }))).not.toEqual(
    opening,
  );
});
