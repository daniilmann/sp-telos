import { assert, expect, it } from 'vitest';
import { prepareGoalPlan, type GoalIntent } from '../../src/app/commands';
import { action, readDraft, readMeasurements } from '../../src/app/kr-value-drafts';
import type { Kr, Objective } from '../../src/core/goals';
import { applyPlan, type PlanState } from '../../src/core/plan';
import { decodeRecord, type RecordInput, type StoredRecord } from '../../src/core/records';
import { inspectRecords } from '../../src/platform/facade';

type Entries = PlanState['entries'];
type Fact = Extract<StoredRecord, { kind: 'kr-value' }> & { readonly key: string };

type Label = Readonly<{ key: string; label: string; kind: 'period' | 'reference' }>;
type KeyResult = Readonly<{ key: string; statement: string; facts: readonly Fact[] }>;
type ObjectiveSection = Readonly<{
  key: string;
  statement: string;
  quarter: string;
  annualGoalKey: string;
  annualGoalStatement?: string;
  keyResults: readonly KeyResult[];
}>;

interface QuarterGroups {
  readonly labels: readonly Label[];
  readonly selectedExists: boolean;
  readonly objectives: readonly ObjectiveSection[];
  readonly hasUnknownLinks: boolean;
  readonly hasDeletedLinks: boolean;
}

type Project = (entries: Entries, selected: string | null) => QuarterGroups;

async function loadProjection(): Promise<Project> {
  const { projectQuarterReview } = await import('../../src/core/quarter-review');
  return projectQuarterReview;
}

const at = Date.UTC(2026, 11, 31, 7, 59);
const uuid = (id: number) => `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`;
const key = (kind: string, id: number) => `${kind}:${uuid(id)}`;
const defaultAnnualGoal = key('annual-goal', 1);
const cancelled = {
  status: 'closed',
  outcome: 'cancelled',
  closureReason: 'Priority changed',
} as const;

function raw(id: number, record: RecordInput, options: { v?: number; at?: number } = {}) {
  return JSON.stringify({ v: 2, ver: uuid(id), at, ...options, ...record }, null, 2) + '\n';
}

function annualGoal(id: number, statement: string) {
  return raw(id, { kind: 'annual-goal', status: 'active', statement });
}

function objective(quarter: string, annualGoalKey = defaultAnnualGoal): Objective {
  return {
    kind: 'objective',
    status: 'active',
    statement: 'Improve service',
    annualGoalKey,
    quarter,
  };
}

function kr(objectiveKey: string): Extract<Kr, { status: 'active' }> {
  return {
    kind: 'kr',
    status: 'active',
    statement: 'Reduce waiting time',
    baseline: '12 min',
    target: '8 min',
    dataSource: 'Service report',
    objectiveKey,
    history: [],
  };
}

function measurement(id: number, krKey: string, value = '12,5 кг', recordedAt = at) {
  return raw(id, { kind: 'kr-value', krKey, value }, { at: recordedAt });
}

function chain(
  id: number,
  parent: Objective,
  { v = 2, cancelKr = false }: { v?: 1 | 2; cancelKr?: boolean } = {},
) {
  const objectiveKey = key('objective', id);
  const krKey = key('kr', id + 1);
  const factKey = key('kr-value', id + 2);
  return {
    objectiveKey,
    krKey,
    factKey,
    entries: {
      [objectiveKey]: raw(id, parent, { v }),
      [krKey]: raw(id + 1, cancelKr ? { ...kr(objectiveKey), ...cancelled } : kr(objectiveKey), {
        v,
      }),
      [factKey]: measurement(id + 2, krKey),
    },
  };
}

function decoded(entries: Entries, recordKey: string) {
  const result = decodeRecord(recordKey, entries[recordKey]!);
  assert(result.ok, recordKey);
  return result.value;
}

function factFrom(entries: Entries, factKey: string): Fact {
  const fact = decoded(entries, factKey);
  assert('kind' in fact && fact.kind === 'kr-value', factKey);
  return { ...fact, key: factKey };
}

function edit(entries: Entries, recordKey: string, fields: GoalIntent['fields'], id: number) {
  return applyEditorIntent(entries, recordKey, { action: 'edit', fields }, id);
}

function applyEditorIntent(entries: Entries, recordKey: string, intent: GoalIntent, id: number) {
  const state = { entries };
  const prepared = prepareGoalPlan({
    state,
    key: recordKey,
    intent,
    baseVer: decoded(entries, recordKey).ver,
    previousValue: undefined,
    handoffVer: undefined,
    at: at + 60_000,
    newId: () => uuid(id),
  });
  assert('plan' in prepared, JSON.stringify(prepared));
  const after = applyPlan(state, prepared.plan).entries;
  expect(after).toStrictEqual({ ...entries, [recordKey]: prepared.write.value });
  return Object.freeze(after);
}

function result(entries: Entries, krKey: string) {
  return { key: krKey, facts: readMeasurements(krKey, entries) };
}

function expectChains(
  review: QuarterGroups,
  entries: Entries,
  ...chains: readonly ReturnType<typeof chain>[]
) {
  expect(review.selectedExists).toBe(true);
  expect(review.objectives).toMatchObject(
    chains.map((item) => ({
      key: item.objectiveKey,
      keyResults: [{ key: item.krKey, facts: [factFrom(entries, item.factKey)] }],
    })),
  );
}

it('separates years and includes live facts under legacy and cancelled parents', async () => {
  const older = chain(10, objective('2025-Q4'), { v: 1 });
  const cancelledObjective = chain(20, { ...objective('2026-Q4'), ...cancelled }, { v: 1 });
  const cancelledKr = chain(30, objective('2026 Q4'), { cancelKr: true });
  const samePeriod = chain(40, objective(' 2026  q4 '));
  const otherQuarter = chain(50, objective('2026-Q3'));
  const entries = Object.freeze({
    ...otherQuarter.entries,
    ...samePeriod.entries,
    ...cancelledKr.entries,
    ...older.entries,
    ...cancelledObjective.entries,
  });
  const before = { ...entries };
  expect(decoded(entries, cancelledObjective.objectiveKey)).toMatchObject({ v: 1, ...cancelled });
  expect(decoded(entries, cancelledKr.krKey)).toMatchObject(cancelled);

  const project = await loadProjection();
  const review = project(entries, '2026-Q4');
  expect(new Set(review.labels)).toStrictEqual(
    new Set([
      { key: '2025-Q4', label: 'IV квартал 2025', kind: 'period' },
      { key: '2026-Q3', label: 'III квартал 2026', kind: 'period' },
      { key: '2026-Q4', label: 'IV квартал 2026', kind: 'period' },
    ]),
  );
  expectChains(review, entries, cancelledObjective, cancelledKr, samePeriod);
  const sourceLabels = ['2026-Q4', '2026 Q4', ' 2026  q4 '];
  expect(review.objectives.map(({ quarter }) => quarter)).toEqual(sourceLabels);
  expectChains(project(entries, '2025-Q4'), entries, older);
  expect(entries).toStrictEqual(before);
});

it('recognizes only explicit period syntax and preserves exact reference labels', async () => {
  const references = [
    ' Осенний квартал ',
    'Осенний квартал',
    '2026\tQ4',
    '2026\u00a0Q4',
    '2026 - Q4',
    '2026- Q4',
    '2026 Q 4',
    '2026\u2011Q4',
    '２０２６-Q4',
    '2026-Q0',
    '2026-Q5',
  ];
  const chains = references.map((quarter, index) => chain(10 + index * 3, objective(quarter)));
  const entries = Object.freeze(Object.assign({}, ...chains.map((item) => item.entries)));
  const project = await loadProjection();
  const unselected = project(entries, null);
  expect(new Set(unselected.labels)).toStrictEqual(
    new Set(references.map((label) => ({ key: label, label, kind: 'reference' }))),
  );
  expect(unselected.selectedExists).toBe(false);
  expect(unselected.objectives).toStrictEqual([]);
  for (const [index, item] of chains.entries()) {
    expectChains(project(entries, references[index]!), entries, item);
  }
});

it('shows both Q4 reference chains and separates them after editor clarification', async () => {
  const anotherAnnualGoal = key('annual-goal', 2);
  const older = chain(10, objective('Q4'));
  const newer = chain(20, objective('Q4', anotherAnnualGoal));
  const entries = Object.freeze({
    [defaultAnnualGoal]: annualGoal(1, 'Goals for 2025'),
    [anotherAnnualGoal]: annualGoal(2, 'Goals for 2026'),
    ...newer.entries,
    ...older.entries,
  });
  const first = edit(entries, older.objectiveKey, { quarter: '2025-Q4' }, 80);
  const second = edit(first, newer.objectiveKey, { quarter: '2026-Q4' }, 81);

  const project = await loadProjection();
  const reference = project(entries, 'Q4');
  expect(reference.labels).toStrictEqual([{ key: 'Q4', label: 'Q4', kind: 'reference' }]);
  expect(reference.objectives).toMatchObject([
    { annualGoalKey: defaultAnnualGoal, annualGoalStatement: 'Goals for 2025', quarter: 'Q4' },
    { annualGoalKey: anotherAnnualGoal, annualGoalStatement: 'Goals for 2026', quarter: 'Q4' },
  ]);
  expectChains(reference, entries, older, newer);
  expectChains(project(first, '2025-Q4'), first, older);
  expectChains(project(first, 'Q4'), first, newer);
  expect(project(second, 'Q4')).toMatchObject({ selectedExists: false, objectives: [] });
  const labels = project(second, 'Q4').labels;
  expect(new Set(labels.map(({ key }) => key))).toEqual(new Set(['2025-Q4', '2026-Q4']));
  expectChains(project(second, '2025-Q4'), second, older);
  expectChains(project(second, '2026-Q4'), second, newer);
});

it('preserves each original fact and matches measurement-card UTC and key order', async () => {
  const item = chain(10, objective('2026-Q4'));
  const zero = key('kr-value', 13);
  const repeated = key('kr-value', 14);
  const multiline = key('kr-value', 15);
  const note = '  Наблюдение 🚀\r\n  Повторный замер\n';
  const entries = Object.freeze({
    [multiline]: measurement(15, item.krKey, note, at + 60_000),
    [repeated]: measurement(14, item.krKey),
    ...item.entries,
    [zero]: measurement(13, item.krKey, '0', at - 60_000),
  });
  const before = { ...entries };
  const keys = [zero, item.factKey, repeated, multiline];
  const expected = keys.map((factKey) => factFrom(entries, factKey));
  expect(expected.map(({ value, at }) => [value, at])).toEqual([
    ['0', at - 60_000],
    ['12,5 кг', at],
    ['12,5 кг', at],
    [note, at + 60_000],
  ]);
  expect(readMeasurements(item.krKey, entries)).toStrictEqual(expected);

  const project = await loadProjection();
  const selected = project(entries, '2026-Q4');
  expect(selected.objectives[0]!.keyResults[0]!.key).toBe(item.krKey);
  expect(selected.objectives[0]!.keyResults[0]!.facts).toStrictEqual(expected);
  expect(entries).toStrictEqual(before);
});

it('distinguishes no periods, an Objective without KRs, and a KR without facts', async () => {
  const item = chain(10, objective('2026-Q4'));
  const onlyObjective = { [item.objectiveKey]: item.entries[item.objectiveKey]! };
  const noFacts = { ...onlyObjective, [item.krKey]: item.entries[item.krKey]! };

  const project = await loadProjection();
  expect(project({}, null)).toStrictEqual({
    labels: [],
    selectedExists: false,
    objectives: [],
    hasUnknownLinks: false,
    hasDeletedLinks: false,
  });
  expect(project(onlyObjective, '2026-Q4')).toMatchObject({
    selectedExists: true,
    objectives: [{ key: item.objectiveKey, keyResults: [] }],
  });
  expect(project(noFacts, '2026-Q4')).toMatchObject({
    selectedExists: true,
    objectives: [{ key: item.objectiveKey, keyResults: [{ key: item.krKey, facts: [] }] }],
  });
});

it('includes readable facts without a receipt and omits tombstones and local-only drafts', async () => {
  const item = chain(10, objective('2026-Q4'));
  const deleted = key('kr-value', 13);
  const draftKey = key('kr-value', 14);
  const fields = { action, krKey: item.krKey, value: 'Unsubmitted', expectedWipe: 'absent' };
  const entries = Object.freeze({ ...item.entries, [deleted]: raw(13, { deleted: true }) });
  expect(readDraft(draftKey, { fields, baseVer: 'absent', at })?.key).toBe(draftKey);
  expect(decoded(entries, deleted)).toMatchObject({ deleted: true });
  expect(readMeasurements(item.krKey, entries)).toStrictEqual([factFrom(entries, item.factKey)]);

  const project = await loadProjection();
  const selected = project(entries, '2026-Q4');
  expectChains(selected, entries, item);
  expect(selected).toMatchObject({ hasUnknownLinks: false, hasDeletedLinks: false });
});

it('keeps a late fact with its KR after a title change and closure', async () => {
  const item = chain(10, objective('2026-Q4'));
  const late = measurement(12, item.krKey, '15 мин', Date.UTC(2027, 0, 5));
  const entries = Object.freeze({ ...item.entries, [item.factKey]: late });
  const renamed = edit(entries, item.krKey, { statement: 'New wording' }, 80);
  const closure = { action: 'close', fields: { outcome: 'achieved', reason: 'Reviewed' } } as const;
  const closed = applyEditorIntent(renamed, item.krKey, closure, 81);

  const project = await loadProjection();
  for (const snapshot of [entries, renamed, closed]) {
    expectChains(project(snapshot, '2026-Q4'), snapshot, item);
    expect(snapshot[item.factKey]).toBe(late);
  }
  expect(project(closed, '2026-Q4').objectives[0]!.keyResults[0]!.statement).toBe('New wording');
});

it('projects only current readable facts when successive reads omit different keys', async () => {
  const item = chain(10, objective('2026-Q4'));
  const otherFact = key('kr-value', 13);
  const valid = { ...item.entries, [otherFact]: measurement(13, item.krKey, 'Another reading') };
  const damaged = inspectRecords({ entries: { ...valid, [otherFact]: '{' } });
  const fact = { kind: 'kr-value', krKey: item.krKey, value: 'Future' } as const;
  const future = inspectRecords({ entries: { ...valid, [item.factKey]: raw(12, fact, { v: 3 }) } });
  expect(damaged.unreadKeys).toEqual([otherFact]);
  expect(future.unreadKeys).toEqual([item.factKey]);
  expect(future.readOnlyReason).toBeDefined();

  const project = await loadProjection();
  expectChains(project(damaged.entries, '2026-Q4'), damaged.entries, item);
  expectChains(project(future.entries, '2026-Q4'), future.entries, { ...item, factKey: otherFact });
});

it('shows an orphaned fact only after both parents arrive', async () => {
  const item = chain(10, objective('2026-Q4'));
  const visible = chain(20, objective('2026-Q4'));
  const withoutKr = { ...visible.entries, [item.factKey]: item.entries[item.factKey]! };
  const withoutObjective = { ...withoutKr, [item.krKey]: item.entries[item.krKey]! };
  const complete = { ...visible.entries, ...item.entries };

  const project = await loadProjection();
  for (const partial of [withoutKr, withoutObjective]) {
    const review = project(partial, '2026-Q4');
    expect(review).toMatchObject({ hasUnknownLinks: true, hasDeletedLinks: false });
    expectChains(review, partial, visible);
  }
  const review = project(complete, '2026-Q4');
  expect(review).toMatchObject({ hasUnknownLinks: false, hasDeletedLinks: false });
  expectChains(review, complete, item, visible);
});

it.each(['krKey', 'objectiveKey'] as const)('flags a deleted %s link', async (parent) => {
  const item = chain(10, objective('2026-Q4'));
  const other = chain(20, objective('2026-Q4'));
  const before = { ...item.entries, ...other.entries, [item[parent]]: raw(80, { deleted: true }) };
  const entries = Object.freeze({ ...before });
  expect(decoded(entries, item[parent])).toMatchObject({ deleted: true });

  const project = await loadProjection();
  const review = project(entries, '2026-Q4');
  expect(review).toMatchObject({ hasUnknownLinks: false, hasDeletedLinks: true });
  const sections = [{ key: other.objectiveKey, keyResults: [result(entries, other.krKey)] }];
  if (parent === 'krKey') sections.unshift({ key: item.objectiveKey, keyResults: [] });
  expect(review.objectives).toMatchObject(sections);
  expect(entries).toStrictEqual(before);
});

it.each([
  { from: '2025-Q4', to: '2026-Q4', fromKey: '2025-Q4', toKey: '2026-Q4' },
  { from: '2026 Q4', to: '2026-Q4', fromKey: '2026-Q4', toKey: '2026-Q4' },
  { from: 'Q4', to: 'Осенний квартал', fromKey: 'Q4', toKey: 'Осенний квартал' },
])(
  'moves facts from $from to $to by the current KR association',
  async ({ from, to, fromKey, toKey }) => {
    const source = chain(10, objective(from));
    const destination = chain(20, objective(to));
    const movingKr = key('kr', 30);
    const entries = Object.freeze({
      ...destination.entries,
      ...source.entries,
      [movingKr]: raw(30, kr(source.objectiveKey)),
      [key('kr-value', 31)]: measurement(31, movingKr),
      [key('kr-value', 32)]: measurement(32, movingKr, '0'),
    });
    const after = edit(entries, movingKr, { objectiveKey: destination.objectiveKey }, 80);
    const moving = result(entries, movingKr);
    expect(moving.facts.map(({ key }) => key)).toEqual([key('kr-value', 31), key('kr-value', 32)]);

    const project = await loadProjection();
    const before = project(entries, fromKey);
    const afterSource = project(after, fromKey);
    const afterDestination = project(after, toKey);
    const sourceKr = result(entries, source.krKey);
    const destinationKr = result(entries, destination.krKey);
    expect(before.objectives[0]!.keyResults).toMatchObject([sourceKr, moving]);
    expect(afterSource.objectives[0]).toMatchObject({
      key: source.objectiveKey,
      keyResults: [sourceKr],
    });
    const destinationSection = {
      key: destination.objectiveKey,
      keyResults: [destinationKr, moving],
    };
    expect(afterDestination.objectives.at(-1)).toMatchObject(destinationSection);
    expect(afterSource.labels).toStrictEqual(before.labels);
  },
);

it('retains the period for equivalent spelling and clears it when the last Objective leaves', async () => {
  const item = chain(10, objective('2026-Q4'));
  const entries = Object.freeze({ ...item.entries, [defaultAnnualGoal]: annualGoal(1, 'Goals') });
  const renamed = edit(entries, item.objectiveKey, { quarter: ' 2026  q4 ' }, 80);
  const moved = edit(renamed, item.objectiveKey, { quarter: '2027-Q1' }, 81);
  const deleted = Object.freeze({ ...renamed, [item.objectiveKey]: raw(82, { deleted: true }) });

  const project = await loadProjection();
  const same = project(renamed, '2026-Q4');
  expect(same.labels).toStrictEqual(project(entries, '2026-Q4').labels);
  expect(same.objectives[0]!.quarter).toBe(' 2026  q4 ');
  expectChains(same, renamed, item);
  for (const snapshot of [moved, deleted]) {
    expect(project(snapshot, '2026-Q4')).toMatchObject({ selectedExists: false, objectives: [] });
  }
  expectChains(project(moved, '2027-Q1'), moved, item);
});
