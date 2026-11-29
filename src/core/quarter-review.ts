import type { Kr, Objective } from './goals';
import { compareKrFacts, readFact, type KrFact } from './kr-measurements';
import type { PlanState } from './plan';
import { decodeRecord, KR_VALUE_PREFIX } from './records';

export interface QuarterLabel {
  readonly key: string;
  readonly label: string;
  readonly kind: 'period' | 'reference';
}

export interface QuarterKeyResult {
  readonly key: string;
  readonly statement: string;
  readonly facts: readonly KrFact[];
}

export interface QuarterObjective {
  readonly key: string;
  readonly statement: string;
  readonly quarter: string;
  readonly annualGoalKey: string;
  readonly annualGoalStatement?: string;
  readonly keyResults: readonly QuarterKeyResult[];
}

export interface QuarterGroups {
  readonly labels: readonly QuarterLabel[];
  readonly selectedExists: boolean;
  readonly objectives: readonly QuarterObjective[];
  readonly hasUnknownLinks: boolean;
  readonly hasDeletedLinks: boolean;
}

export function quarterLabel(raw: string): QuarterLabel {
  const [, year, number] = /^(\d{4})(?:-| +)[Qq]([1-4])$/.exec(raw.trim()) ?? [];
  const roman = ['I', 'II', 'III', 'IV'][Number(number) - 1];
  return year && number && roman
    ? { key: `${year}-Q${number}`, label: `${roman} квартал ${year}`, kind: 'period' }
    : { key: raw, label: raw, kind: 'reference' };
}

function append<Row>(groups: Map<string, Row[]>, key: string, row: Row) {
  const group = groups.get(key);
  if (group) group.push(row);
  else groups.set(key, [row]);
}

function indexRecords(entries: PlanState['entries']) {
  const goals = new Map<string, string>();
  const objectives = new Map<string, Objective>();
  const keyResults = new Map<string, Kr>();
  const facts = new Map<string, KrFact[]>();
  const deleted = new Set<string>();
  for (const [key, raw] of Object.entries(entries)) {
    if (key.startsWith(KR_VALUE_PREFIX)) {
      const fact = readFact(key, raw);
      if (fact) append(facts, fact.krKey, fact);
      continue;
    }
    const decoded = decodeRecord(key, raw);
    if (!decoded.ok) continue;
    const record = decoded.value;
    if ('deleted' in record) deleted.add(key);
    if (!('kind' in record)) continue;
    if (record.kind === 'annual-goal') goals.set(key, record.statement);
    if (record.kind === 'objective') objectives.set(key, record);
    if (record.kind === 'kr') keyResults.set(key, record);
  }
  return { goals, objectives, keyResults, facts, deleted };
}

function compareSections(a: { statement: string; key: string }, b: typeof a): number {
  return a.statement.localeCompare(b.statement) || a.key.localeCompare(b.key);
}

export function projectQuarterReview(
  entries: PlanState['entries'],
  selected: string | null,
): QuarterGroups {
  const { goals, objectives, keyResults, facts, deleted } = indexRecords(entries);
  const missingParents = new Set<string>();
  const resultsByObjective = new Map<string, QuarterKeyResult[]>();
  for (const krKey of facts.keys()) {
    if (!keyResults.has(krKey)) missingParents.add(krKey);
  }
  for (const [key, { objectiveKey, statement }] of keyResults) {
    if (!objectives.has(objectiveKey)) missingParents.add(objectiveKey);
    append(resultsByObjective, objectiveKey, {
      key,
      statement,
      facts: (facts.get(key) ?? []).sort(compareKrFacts),
    });
  }

  const labels = new Map<string, QuarterLabel>();
  const sections: QuarterObjective[] = [];
  for (const [key, { statement, quarter, annualGoalKey }] of objectives) {
    const label = quarterLabel(quarter);
    labels.set(label.key, label);
    if (label.key !== selected) continue;
    const annualGoalStatement = goals.get(annualGoalKey);
    sections.push({
      key,
      statement,
      quarter,
      annualGoalKey,
      ...(annualGoalStatement === undefined ? {} : { annualGoalStatement }),
      keyResults: (resultsByObjective.get(key) ?? []).sort(compareSections),
    });
  }

  const missing = [...missingParents];
  sections.sort(compareSections);
  return {
    labels: [...labels.values()].sort((a, b) => a.key.localeCompare(b.key)),
    selectedExists: selected !== null && labels.has(selected),
    objectives: sections,
    hasUnknownLinks: missing.some((key) => !deleted.has(key)),
    hasDeletedLinks: missing.some((key) => deleted.has(key)),
  };
}
