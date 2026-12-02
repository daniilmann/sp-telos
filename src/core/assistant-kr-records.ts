import {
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

export const OFFERED_PREFIX = 'assistant-offered:';
export const DECISION_PREFIX = 'assistant-decision:';

interface QuoteRef {
  readonly start: number;
  readonly end: number;
}

interface Agent {
  readonly providerId: string;
  readonly model: string;
}

interface Measurement {
  readonly turnId: string;
  readonly krRef: string;
  readonly quoteRef: QuoteRef;
  readonly value: number;
  readonly agent: Agent;
}

export type AssistantOfferedMeasurement = Measurement & { readonly offeredAtUtc: string };

export type AssistantOfferedRecord = Measurement &
  RecordVersion<typeof MODEL_VERSION> & {
    readonly kind: 'offered';
    readonly lineId: string;
    readonly proposalId: string;
  };

export type UnapprovedDecision = 'rejected' | 'deferred';

export type AssistantDecision =
  | { readonly status: 'approved'; readonly approvedValue: string }
  | { readonly status: UnapprovedDecision };

type DecisionBody = AssistantDecision & {
  readonly kind: 'decision';
  readonly lineId: string;
  readonly proposalId: string;
  readonly offeredVer: string;
  readonly previousDecisionVer?: string;
};

export type AssistantDecisionRecord = DecisionBody & RecordVersion<typeof MODEL_VERSION>;

type AssistantKrRecord = AssistantOfferedRecord | AssistantDecisionRecord;

const measurementFields = ['turnId', 'krRef', 'quoteRef', 'value', 'agent'];

function hasExactFields(value: Fields, fields: readonly string[]): boolean {
  return Object.keys(value).length === fields.length && hasOnlyFields(value, fields);
}

function isQuoteRef(value: unknown): value is QuoteRef {
  return (
    isObject(value) &&
    hasExactFields(value, ['start', 'end']) &&
    typeof value.start === 'number' &&
    typeof value.end === 'number' &&
    Number.isSafeInteger(value.start) &&
    Number.isSafeInteger(value.end) &&
    value.start >= 0 &&
    value.start < value.end
  );
}

function isAgent(value: unknown): value is Agent {
  return (
    isObject(value) &&
    hasExactFields(value, ['providerId', 'model']) &&
    isNonBlank(value.providerId) &&
    isNonBlank(value.model)
  );
}

function isMeasurement(record: Fields): record is Fields & Measurement {
  return (
    isUuid(record.turnId) &&
    typeof record.krRef === 'string' &&
    record.krRef.startsWith('kr:') &&
    isUuid(record.krRef.slice('kr:'.length)) &&
    isQuoteRef(record.quoteRef) &&
    typeof record.value === 'number' &&
    Number.isFinite(record.value) &&
    isAgent(record.agent)
  );
}

export function readOfferedMeasurement(value: unknown): (Measurement & { at: number }) | undefined {
  if (
    !isObject(value) ||
    !hasExactFields(value, [...measurementFields, 'offeredAtUtc']) ||
    !isMeasurement(value) ||
    typeof value.offeredAtUtc !== 'string'
  ) {
    return undefined;
  }
  const at = Date.parse(value.offeredAtUtc);
  if (!Number.isFinite(at) || new Date(at).toISOString() !== value.offeredAtUtc) return undefined;
  const { turnId, krRef, quoteRef, agent } = value;
  return {
    at,
    turnId,
    krRef,
    quoteRef: { start: quoteRef.start, end: quoteRef.end },
    value: value.value,
    agent: { providerId: agent.providerId, model: agent.model },
  };
}

function isOffered(
  key: string,
  record: Fields,
): record is Fields & Omit<AssistantOfferedRecord, keyof RecordVersion<number>> {
  return (
    record.kind === 'offered' &&
    isUuid(record.proposalId) &&
    key === OFFERED_PREFIX + record.proposalId &&
    isNonBlank(record.lineId) &&
    hasOnlyFields(record, ['kind', 'proposalId', 'lineId', ...measurementFields]) &&
    isMeasurement(record)
  );
}

export function isUnapprovedDecision(value: unknown): value is UnapprovedDecision {
  return value === 'rejected' || value === 'deferred';
}

function isDecision(key: string, record: Fields): record is Fields & DecisionBody {
  const previous = record.previousDecisionVer;
  if (
    record.kind !== 'decision' ||
    !isUuid(record.proposalId) ||
    !isUuid(record.offeredVer) ||
    !isNonBlank(record.lineId) ||
    (previous !== undefined && !isUuid(previous)) ||
    key !== DECISION_PREFIX + (previous ?? record.proposalId)
  ) {
    return false;
  }
  const common = ['kind', 'lineId', 'proposalId', 'offeredVer', 'previousDecisionVer'];
  if (record.status === 'approved') {
    return (
      isNonBlank(record.approvedValue) &&
      hasOnlyFields(record, [...common, 'status', 'approvedValue'])
    );
  }
  return isUnapprovedDecision(record.status) && hasOnlyFields(record, [...common, 'status']);
}

export function decodeAssistantKrRecord(
  key: string,
  bytes: string,
): DecodeResult<AssistantKrRecord> {
  const envelope = decodeRecordEnvelope(bytes, [MODEL_VERSION]);
  if (!envelope.ok) return envelope;
  const { version, record } = envelope.value;
  if (isOffered(key, record)) return { ok: true, value: { ...version, ...record } };
  if (isDecision(key, record)) return { ok: true, value: { ...version, ...record } };
  return { ok: false, reason: 'invalid' };
}
