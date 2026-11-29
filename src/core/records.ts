import type { GoalRecord } from './goals';

export const MODEL_VERSION = 2;
export const MAX_RECORD_BYTES = 256 * 1024;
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

const uuid = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const goalOutcomes = ['achieved', 'completed', 'cancelled'];
const krOutcomes = ['achieved', 'not-achieved', 'cancelled'];
const encoder = new TextEncoder();

type Fields = Record<string, unknown>;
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

interface RecordVersion<Version extends ReadVersion = ReadVersion> {
  readonly v: Version;
  readonly ver: string;
  readonly at: number;
}

export type StoredGoalRecord = RecordVersion | (RecordVersion & (GoalRecord | Tombstone));
export type StoredRecord =
  | StoredGoalRecord
  | (RecordVersion<typeof MODEL_VERSION> & (Initiative | TaskMeta | KrValue));
export type StoredJournalEntry = RecordVersion<typeof MODEL_VERSION> & JournalEntry;
export type DecodedRecord = StoredRecord | StoredJournalEntry;
type DecodeFailure = 'invalid' | 'size' | 'unsupported-version';

type DecodeResult =
  | { readonly ok: true; readonly value: DecodedRecord }
  | { readonly ok: false; readonly reason: DecodeFailure };

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value);
}

export function isObject(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isModelVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function recordByteLength(value: string): number {
  return encoder.encode(value).byteLength;
}

function fitsRecordSize(value: string): boolean {
  return recordByteLength(value) <= MAX_RECORD_BYTES;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, field: unknown) => {
    if (!isObject(field)) return field;
    return Object.fromEntries(
      Object.keys(field)
        .sort((first, second) => (first < second ? -1 : Number(first > second)))
        .map((key) => [key, field[key]]),
    );
  });
}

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

function hasOnlyFields(record: Fields, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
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
  version: RecordVersion,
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

type VersionFields = { readonly v?: unknown; readonly ver?: unknown; readonly at?: unknown };
// Distribute the omission so it preserves the active/closed variants of a record.
type RecordFields<Value> = Value extends object ? Omit<Value, keyof VersionFields> : never;

export function splitRecord<Value extends object>({
  v,
  ver,
  at,
  ...record
}: Value & VersionFields) {
  return { v, ver, at, record: record as RecordFields<Value> };
}

export function decodeRecord(key: string, value: string): DecodeResult {
  if (typeof key !== 'string' || typeof value !== 'string') return { ok: false, reason: 'invalid' };
  const kind = kindForKey(key);
  if (kind === undefined && key !== WIPE_KEY) return { ok: false, reason: 'invalid' };
  if (!fitsRecordSize(value)) return { ok: false, reason: 'size' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (!isObject(parsed)) return { ok: false, reason: 'invalid' };
  const { v, ver, at, record } = splitRecord(parsed);
  if (!isModelVersion(v)) return { ok: false, reason: 'invalid' };
  if (v !== MODEL_VERSION && (v !== 1 || kind === 'journal-entry')) {
    return { ok: false, reason: 'unsupported-version' };
  }
  if (!isUuid(ver) || !isRecordTime(at)) return { ok: false, reason: 'invalid' };

  const decoded = decodeBody(kind, { v, ver, at }, record);
  if (!decoded) return { ok: false, reason: 'invalid' };
  if (kind === 'journal-entry' && !fitsRecordSize(canonicalJson(decoded))) {
    return { ok: false, reason: 'size' };
  }
  return { ok: true, value: decoded };
}
