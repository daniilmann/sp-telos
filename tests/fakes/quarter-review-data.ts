import { buildPlan } from '../../src/core/plan';
import type { RecordInput } from '../../src/core/records';

const reviewAt = Date.UTC(2026, 10, 18, 9);
export const reviewPeriod = '2026-Q2';
export const reviewOtherPeriod = '2026-Q3';
const uuid = (id: number) => `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`;

export function reviewWrite(key: string, record: RecordInput, id: number) {
  return buildPlan('manual', [{ key, base: 'absent', record }], {
    at: reviewAt,
    newId: () => uuid(id),
  }).writes[0]!;
}

export function reviewChain(annualGoalKey: string, id: number, quarter = reviewPeriod) {
  const objective = reviewWrite(
    `objective:${uuid(id)}`,
    {
      kind: 'objective',
      status: 'active',
      statement: `Objective ${String(id)}`,
      annualGoalKey,
      quarter,
    },
    id,
  );
  const kr = reviewWrite(
    `kr:${uuid(id + 1)}`,
    {
      kind: 'kr',
      status: 'active',
      statement: `Key result ${String(id)}`,
      objectiveKey: objective.key,
      baseline: '12 min',
      target: '8 min',
      dataSource: 'Service report',
      history: [],
    },
    id + 1,
  );
  const fact = (number: number, value: string) =>
    reviewWrite(`kr-value:${uuid(number)}`, { kind: 'kr-value', krKey: kr.key, value }, number);
  return { objective, kr, fact };
}

export function reviewEntries(...writes: ReadonlyArray<{ key: string; value: string }>) {
  return Object.fromEntries(writes.map(({ key, value }) => [key, value]));
}
