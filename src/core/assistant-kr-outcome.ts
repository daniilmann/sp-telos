import {
  assistantJcs,
  isDigest,
  isKrLine,
  isUtcInstant,
  type KrSigningScope,
} from './assistant-kr-format';
import { DECISION_PREFIX, OFFERED_PREFIX } from './assistant-kr-records';
import {
  decodeRecordEnvelope,
  isNonBlank,
  isObject,
  isUuid,
  MODEL_VERSION,
  type Fields,
  type RecordVersion,
} from './record-codec';

export const FACT_PREFIX = 'assistant-kr-value:';
export const OUTCOME_PREFIX = 'assistant-outcome:';
export const ATTESTATION_DOMAIN = 'planner.assistant-kr.outcome.v1\0';
export const protectedKrPrefixes = [OFFERED_PREFIX, DECISION_PREFIX, FACT_PREFIX, OUTCOME_PREFIX];

export function isProtectedKrKey(key: string): boolean {
  return protectedKrPrefixes.some(
    (prefix) => key.startsWith(prefix) && isUuid(key.slice(prefix.length)),
  );
}

export interface ProtectedKrFact extends RecordVersion<2> {
  readonly kind: 'assistant-kr-value';
  readonly krKey: string;
  readonly value: string;
  readonly proposalId: string;
  readonly outcomeKey: string;
}

interface OutcomeBody extends RecordVersion<2> {
  readonly kind: 'assistant-outcome';
  readonly status: 'applied';
  readonly proposalId: string;
  readonly attemptId: string;
  readonly offeredKey: string;
  readonly decisionKey: string;
  readonly factKey: string;
  readonly outcomeKey: string;
}

interface AttestationPayload {
  readonly format: 1;
  readonly scope: KrSigningScope;
  readonly signerId: string;
  readonly proposalId: string;
  readonly attemptId: string;
  readonly consentDigest: string;
  readonly consentAtUtc: string;
  readonly commitPreparedAtUtc: string;
  readonly offeredDigest: string;
  readonly decisionDigest: string;
  readonly factOpId: string;
  readonly outcomeOpId: string;
  readonly factKey: string;
  readonly factVer: string;
  readonly factValueDigest: string;
  readonly outcomeKey: string;
  readonly outcomeVer: string;
  readonly outcomeBodyDigest: string;
}

export interface ProtectedKrOutcome extends OutcomeBody {
  readonly attestation: { readonly payload: AttestationPayload; readonly signature: string };
}

function exactFields(record: Fields, expected: readonly string[]): boolean {
  return (
    Object.keys(record).length === expected.length &&
    expected.every((field) => Object.prototype.hasOwnProperty.call(record, field))
  );
}

function isScope(value: unknown): value is KrSigningScope {
  return (
    isObject(value) &&
    exactFields(value, ['lineId', 'httpsOrigin', 'accountId', 'profileId', 'generation']) &&
    typeof value.lineId === 'string' &&
    typeof value.httpsOrigin === 'string' &&
    typeof value.accountId === 'string' &&
    isKrLine({
      lineId: value.lineId,
      httpsOrigin: value.httpsOrigin,
      accountId: value.accountId,
    }) &&
    isNonBlank(value.profileId) &&
    typeof value.generation === 'number' &&
    Number.isSafeInteger(value.generation) &&
    value.generation >= 0
  );
}

const payloadFields = [
  'format',
  'scope',
  'signerId',
  'proposalId',
  'attemptId',
  'consentDigest',
  'consentAtUtc',
  'commitPreparedAtUtc',
  'offeredDigest',
  'decisionDigest',
  'factOpId',
  'outcomeOpId',
  'factKey',
  'factVer',
  'factValueDigest',
  'outcomeKey',
  'outcomeVer',
  'outcomeBodyDigest',
];

function isPayload(value: unknown, body: OutcomeBody): value is AttestationPayload {
  return (
    isObject(value) &&
    exactFields(value, payloadFields) &&
    value.format === 1 &&
    isScope(value.scope) &&
    isNonBlank(value.signerId) &&
    value.proposalId === body.proposalId &&
    value.attemptId === body.attemptId &&
    isDigest(value.consentDigest) &&
    isUtcInstant(value.consentAtUtc) &&
    isUtcInstant(value.commitPreparedAtUtc) &&
    Date.parse(value.consentAtUtc) <= body.at &&
    Date.parse(value.commitPreparedAtUtc) === body.at &&
    isDigest(value.offeredDigest) &&
    isDigest(value.decisionDigest) &&
    isUuid(value.factOpId) &&
    isUuid(value.outcomeOpId) &&
    value.factOpId !== value.outcomeOpId &&
    value.factKey === body.factKey &&
    value.factVer === body.attemptId &&
    isDigest(value.factValueDigest) &&
    value.outcomeKey === body.outcomeKey &&
    value.outcomeVer === body.ver &&
    isDigest(value.outcomeBodyDigest)
  );
}

function isOutcomeBody(
  key: string,
  version: RecordVersion<2>,
  row: Fields,
): row is Fields & Omit<OutcomeBody, keyof RecordVersion<2>> {
  return (
    exactFields(row, [
      'kind',
      'status',
      'proposalId',
      'attemptId',
      'offeredKey',
      'decisionKey',
      'factKey',
      'outcomeKey',
      'attestation',
    ]) &&
    row.kind === 'assistant-outcome' &&
    row.status === 'applied' &&
    isUuid(row.proposalId) &&
    row.attemptId === version.ver &&
    row.offeredKey === OFFERED_PREFIX + row.proposalId &&
    typeof row.decisionKey === 'string' &&
    row.decisionKey.startsWith(DECISION_PREFIX) &&
    isUuid(row.decisionKey.slice(DECISION_PREFIX.length)) &&
    row.factKey === FACT_PREFIX + version.ver &&
    row.outcomeKey === key &&
    key === OUTCOME_PREFIX + version.ver
  );
}

function readCanonicalEnvelope(bytes: string) {
  const decoded = decodeRecordEnvelope(bytes, [MODEL_VERSION]);
  if (!decoded.ok) return undefined;
  const { version, record } = decoded.value;
  try {
    return assistantJcs({ ...version, ...record }) === bytes ? decoded.value : undefined;
  } catch {
    return undefined;
  }
}

export function readProtectedOutcome(key: string, bytes: string): ProtectedKrOutcome | undefined {
  const decoded = readCanonicalEnvelope(bytes);
  if (!decoded) return undefined;
  const { version, record } = decoded;
  if (!isOutcomeBody(key, version, record)) return undefined;
  const body = { ...version, ...record };
  const entry = record.attestation;
  if (
    !isObject(entry) ||
    !exactFields(entry, ['payload', 'signature']) ||
    !isPayload(entry.payload, body) ||
    typeof entry.signature !== 'string' ||
    !/^[A-Za-z0-9+/]{85}[AQgw]==$/.test(entry.signature)
  )
    return undefined;
  return { ...body, attestation: { payload: entry.payload, signature: entry.signature } };
}

export function readProtectedFact(key: string, bytes: string): ProtectedKrFact | undefined {
  const decoded = readCanonicalEnvelope(bytes);
  if (!decoded) return undefined;
  const { version, record } = decoded;
  const { kind, krKey, value, proposalId, outcomeKey } = record;
  if (
    !exactFields(record, ['kind', 'krKey', 'value', 'proposalId', 'outcomeKey']) ||
    kind !== 'assistant-kr-value' ||
    typeof krKey !== 'string' ||
    !krKey.startsWith('kr:') ||
    !isUuid(krKey.slice(3)) ||
    !isNonBlank(value) ||
    !isUuid(proposalId) ||
    key !== FACT_PREFIX + version.ver ||
    outcomeKey !== OUTCOME_PREFIX + version.ver
  )
    return undefined;
  return { ...version, kind, krKey, value, proposalId, outcomeKey };
}
