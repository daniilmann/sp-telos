import type { GoalRecord } from './goals';

import {
  canonicalJson,
  MAX_RECORD_BYTES,
  recordByteLength,
  decodeRecordEnvelope,
  hasOnlyFields,
  isNonBlank,
  isObject,
  isUuid,
  MODEL_VERSION,
  type DecodeResult,
  type Fields,
  type RecordVersion,
} from './record-codec';

export {
  canonicalJson,
  isModelVersion,
  isObject,
  isUuid,
  MAX_RECORD_BYTES,
  MODEL_VERSION,
  recordByteLength,
  splitRecord,
} from './record-codec';
export { decodeAssistantKrRecord } from './assistant-kr-records';

export const KR_VALUE_PREFIX = 'kr-value:';
export const JOURNAL_ENTRY_PREFIX = 'journal-entry:';
export const RECORD_PREFIXES = [
  'annual-goal:',
  'objective:',
  'kr:',
  KR_VALUE_PREFIX,
  'initiative:',
  'task-meta:',
  JOURNAL_ENTRY_PREFIX,
] as const;
export const WIPE_KEY = 'meta:wipe';

const goalOutcomes = ['achieved', 'completed', 'cancelled'];
const krOutcomes = ['achieved', 'not-achieved', 'cancelled'];

type GoalKind = GoalRecord['kind'];
type RecordKind =
  | GoalKind
  | Initiative['kind']
  | TaskMeta['kind']
  | KrValue['kind']
  | 'journal-entry';
type Tombstone = { readonly deleted: true };

type InitiativeSchedule =
  | { readonly initiativeType: 'one-off'; readonly cadence?: never }
  | { readonly initiativeType: 'regular'; readonly cadence: string };

export type Initiative = {
  readonly kind: 'initiative';
  readonly projectKey: string;
  readonly krKey: string;
} & InitiativeSchedule;

export interface TaskMeta {
  readonly kind: 'task-meta';
  readonly taskKey: string;
  readonly initiativeKey?: string;
  readonly sphereTagKey?: string;
  readonly directKrKeys?: readonly string[];
}

export interface KrValue {
  readonly kind: 'kr-value';
  readonly krKey: string;
  readonly value: string;
}

export type JournalLink = `annual-goal:${string}` | `objective:${string}` | `task:${string}`;

interface JournalEntry {
  readonly kind: 'journal-entry';
  readonly createdAt: number;
  readonly text: string;
  readonly link?: JournalLink | undefined;
}

export type RecordInput =
  | GoalRecord
  | Initiative
  | TaskMeta
  | KrValue
  | JournalEntry
  | Tombstone
  | Record<string, never>;

type ReadVersion = 1 | typeof MODEL_VERSION;

export type StoredGoalRecord =
  | RecordVersion<ReadVersion>
  | (RecordVersion<ReadVersion> & (GoalRecord | Tombstone));
export type StoredRecord =
  | StoredGoalRecord
  | (RecordVersion<typeof MODEL_VERSION> & (Initiative | TaskMeta | KrValue));
export type StoredJournalEntry = RecordVersion<typeof MODEL_VERSION> & JournalEntry;
export type DecodedRecord = StoredRecord | StoredJournalEntry;

function kindForKey(key: string): RecordKind | undefined {
  const [kind, id, extra] = key.split(':');
  if (extra !== undefined || !isUuid(id)) return undefined;
  switch (kind) {
    case 'annual-goal':
    case 'objective':
    case 'kr':
    case 'kr-value':
    case 'initiative':
    case 'task-meta':
    case 'journal-entry':
      return kind;
    default:
      return undefined;
  }
}

export function isRecordKeyOfKind(value: unknown, kind: RecordKind): value is string {
  return typeof value === 'string' && kindForKey(value) === kind;
}

export function isBaseKey(value: unknown, kind: 'project' | 'task' | 'tag'): value is string {
  const prefix = `${kind}:`;
  return typeof value === 'string' && value.startsWith(prefix) && value.length > prefix.length;
}

function isRecordTime(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    !Number.isNaN(new Date(value).getTime())
  );
}

function isLifecycleRecord(
  record: Fields,
  fields: readonly string[],
  outcomes: readonly string[],
): boolean {
  const common = ['kind', 'statement', 'status', ...fields];
  if (!isNonBlank(record.statement)) return false;
  if (record.status === 'active') return hasOnlyFields(record, common);
  return (
    record.status === 'closed' &&
    typeof record.outcome === 'string' &&
    outcomes.includes(record.outcome) &&
    isNonBlank(record.closureReason) &&
    hasOnlyFields(record, [...common, 'outcome', 'closureReason'])
  );
}

function isKrVersion(record: Fields, fields: readonly string[]): boolean {
  return (
    record.kind === 'kr' &&
    isNonBlank(record.baseline) &&
    isNonBlank(record.dataSource) &&
    isNonBlank(record.target) &&
    isRecordKeyOfKind(record.objectiveKey, 'objective') &&
    isLifecycleRecord(
      record,
      ['baseline', 'dataSource', 'target', 'objectiveKey', ...fields],
      krOutcomes,
    )
  );
}

function isKrRevision(value: unknown): boolean {
  return (
    isObject(value) && isNonBlank(value.revisionReason) && isKrVersion(value, ['revisionReason'])
  );
}

function isGoalRecord(
  record: Fields,
  kind: GoalKind,
  version: ReadVersion,
): record is Fields & GoalRecord {
  if (record.kind !== kind) return false;
  if (kind === 'kr') {
    return (
      isKrVersion(record, ['history']) &&
      Array.isArray(record.history) &&
      record.history.every(isKrRevision)
    );
  }

  const sphereFields = version === MODEL_VERSION ? ['sphereTagKey'] : [];
  if ('sphereTagKey' in record && !isBaseKey(record.sphereTagKey, 'tag')) return false;
  if (kind === 'annual-goal') return isLifecycleRecord(record, sphereFields, goalOutcomes);
  return (
    isNonBlank(record.quarter) &&
    isRecordKeyOfKind(record.annualGoalKey, 'annual-goal') &&
    isLifecycleRecord(record, ['quarter', 'annualGoalKey', ...sphereFields], goalOutcomes)
  );
}

function isInitiative(record: Fields): record is Fields & Initiative {
  if (
    record.kind !== 'initiative' ||
    !isBaseKey(record.projectKey, 'project') ||
    !isRecordKeyOfKind(record.krKey, 'kr')
  )
    return false;

  const fields = ['kind', 'projectKey', 'krKey', 'initiativeType'];
  if (record.initiativeType === 'one-off') return hasOnlyFields(record, fields);
  return (
    record.initiativeType === 'regular' &&
    isNonBlank(record.cadence) &&
    hasOnlyFields(record, [...fields, 'cadence'])
  );
}

function isKrKeySet(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every((key) => isRecordKeyOfKind(key, 'kr')) &&
    new Set(value).size === value.length
  );
}

function isTaskMeta(record: Fields): record is Fields & TaskMeta {
  return (
    record.kind === 'task-meta' &&
    isBaseKey(record.taskKey, 'task') &&
    (!('initiativeKey' in record) || isRecordKeyOfKind(record.initiativeKey, 'initiative')) &&
    (!('sphereTagKey' in record) || isBaseKey(record.sphereTagKey, 'tag')) &&
    (!('directKrKeys' in record) || isKrKeySet(record.directKrKeys)) &&
    hasOnlyFields(record, ['kind', 'taskKey', 'initiativeKey', 'sphereTagKey', 'directKrKeys'])
  );
}

function isKrValue(record: Fields): record is Fields & KrValue {
  return (
    record.kind === 'kr-value' &&
    isRecordKeyOfKind(record.krKey, 'kr') &&
    isNonBlank(record.value) &&
    hasOnlyFields(record, ['kind', 'krKey', 'value'])
  );
}

function isJournalLink(value: unknown): value is JournalLink {
  return (
    isRecordKeyOfKind(value, 'annual-goal') ||
    isRecordKeyOfKind(value, 'objective') ||
    isBaseKey(value, 'task')
  );
}

function isJournalEntry(record: Fields): record is Fields & JournalEntry {
  return (
    record.kind === 'journal-entry' &&
    isRecordTime(record.createdAt) &&
    isNonBlank(record.text) &&
    (!('link' in record) || isJournalLink(record.link)) &&
    hasOnlyFields(record, ['kind', 'createdAt', 'text', 'link'])
  );
}

function decodeBody(
  kind: RecordKind | undefined,
  version: RecordVersion<ReadVersion>,
  record: Fields,
): DecodedRecord | undefined {
  if (kind === undefined) return hasOnlyFields(record, []) ? version : undefined;
  if (version.v === 1 && (kind === 'initiative' || kind === 'task-meta' || kind === 'kr-value'))
    return undefined;
  if (record.deleted === true && hasOnlyFields(record, ['deleted'])) {
    return { ...version, deleted: true };
  }
  if (kind === 'initiative' || kind === 'task-meta') {
    const valid = kind === 'initiative' ? isInitiative(record) : isTaskMeta(record);
    return valid ? { ...version, v: MODEL_VERSION, ...record } : undefined;
  }
  if (kind === 'kr-value') {
    return isKrValue(record) ? { ...version, v: MODEL_VERSION, ...record } : undefined;
  }
  if (kind === 'journal-entry') {
    return isJournalEntry(record) ? { ...version, v: MODEL_VERSION, ...record } : undefined;
  }
  return isGoalRecord(record, kind, version.v) ? { ...version, ...record } : undefined;
}

export function decodeRecord(key: string, value: string): DecodeResult<DecodedRecord> {
  if (typeof key !== 'string') return { ok: false, reason: 'invalid' };
  const kind = kindForKey(key);
  if (kind === undefined && key !== WIPE_KEY) return { ok: false, reason: 'invalid' };
  const envelope = decodeRecordEnvelope(value, [1, MODEL_VERSION] as const);
  if (!envelope.ok) return envelope;
  const { version, record } = envelope.value;
  if (kind === 'journal-entry' && version.v !== MODEL_VERSION)
    return { ok: false, reason: 'unsupported-version' };
  const decoded = decodeBody(kind, version, record);
  if (!decoded) return { ok: false, reason: 'invalid' };
  if (kind === 'journal-entry' && recordByteLength(canonicalJson(decoded)) > MAX_RECORD_BYTES)
    return { ok: false, reason: 'size' };
  return { ok: true, value: decoded };
}
