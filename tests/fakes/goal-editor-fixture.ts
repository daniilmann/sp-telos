import { expect, vi } from 'vitest';
import { createGoalEditor } from '../../src/app/goal-editor';
import { applyPlan, buildPlan, EMPTY_STATE } from '../../src/core/plan';
import type { RecordInput } from '../../src/core/records';
import { createDraftStore, type Draft } from '../../src/platform/draft-store';
import { createHostFacade, inspectRecords } from '../../src/platform/facade';
import { apply, checkCompatibility } from '../../src/platform/sp-facade';
import { createFakeDraftDatabase } from './fake-draft-database';
import { createFakeHost, manualPlan, versionOf } from './fake-facade';

export const at = Date.UTC(2026, 10, 18, 9, 7);
const databaseName = 'sp-telos-drafts';
export const uuid = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const goalKey = `annual-goal:${uuid(1)}`;
export const objectiveKey = `objective:${uuid(2)}`;
export const krKey = `kr:${uuid(3)}`;
const active = { status: 'active' } as const;
const goal = { ...active, kind: 'annual-goal', statement: 'Годовая цель' } as const;
export const objectiveFields = {
  statement: 'Цель квартала',
  quarter: 'Q4',
  annualGoalKey: goalKey,
};
export const krFields = {
  statement: 'Рабочий результат',
  baseline: '2',
  dataSource: 'Журнал',
  target: '4',
  objectiveKey,
};
export const kr = { ...active, ...krFields, kind: 'kr', history: [] } as const;
export function write(key: string, record: RecordInput, ver: number, base = 'absent') {
  return buildPlan('manual', [{ key, record, base }], { at, newId: () => uuid(ver) }).writes[0]!;
}
export const original = write(goalKey, goal, 11);
const objective = write(objectiveKey, { ...active, ...objectiveFields, kind: 'objective' }, 12);
export const initial = applyPlan(
  EMPTY_STATE,
  manualPlan(original, objective, write(krKey, kr, 13)),
);
export const base = versionOf(original);
export const remote = write(goalKey, { ...goal, statement: 'Чужой ввод' }, 21, base);
export const newGoalKey = `annual-goal:${uuid(4)}`;

type Fields = Readonly<Record<string, string>>;
export type Intent = {
  readonly action: 'create' | 'edit' | 'close' | 'revise';
  readonly fields: Fields;
};

export const edit: Intent = { action: 'edit', fields: { statement: 'Свой ввод — ё' } };
export const poll = (ms = 1000) => vi.advanceTimersByTimeAsync(ms);
export const settle = () => poll(0);

export function fixture() {
  const database = createFakeDraftDatabase();
  let drafts = createDraftStore(database.factory);
  const host = createFakeHost(initial);
  vi.stubGlobal('PluginAPI', host.api);
  const facade = {
    ...createHostFacade(),
    async read(keys?: readonly string[]) {
      const { state, readOnlyReason } = await checkCompatibility(keys);
      return { ...inspectRecords(state), ...(readOnlyReason && { readOnlyReason }) };
    },
    apply: vi.fn(apply),
  };
  let nextId = 100;
  const editor = () =>
    createGoalEditor({ facade, drafts, now: Date.now, newId: () => uuid(nextId++) });
  function restart() {
    database.restart();
    drafts = createDraftStore(database.factory);
    return editor();
  }
  async function mutation() {
    await settle();
    const pending = database.mutations.filter(({ finished }) => !finished);
    expect(pending).toHaveLength(1);
    return pending[0]!;
  }
  async function drain() {
    await settle();
    for (const transaction of database.mutations) {
      if (!transaction.finished) {
        transaction.succeedRequest();
        transaction.complete();
        await settle();
      }
    }
  }
  async function open(key = goalKey) {
    const form = editor();
    await form.open(key);
    return form;
  }
  const disk = (key = goalKey): unknown => database.committedRows(databaseName).get(key);
  function put(key: string, intent: Intent, baseVer: string): Draft {
    const value = { at, baseVer, fields: { ...intent.fields, action: intent.action } };
    drafts.write(key, value);
    return value;
  }
  const lastPlan = () => facade.apply.mock.lastCall![0];
  const polls = host.api.getSyncedDataSaveState;
  const draftStore = () => drafts;
  // prettier-ignore
  return { host, facade, open, restart, mutation, drain, disk, put, draftStore, polls, lastPlan };
}
