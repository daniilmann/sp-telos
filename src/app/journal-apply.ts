import type { JournalCaptureRejectionV1 } from '@super-productivity/plugin-api';
import { isPlan, type Plan } from '../core/plan';
import { isObject, isUuid, JOURNAL_ENTRY_PREFIX, MODEL_VERSION } from '../core/records';
import type { PlanHandoff } from '../platform/facade';

export interface JournalApplyCommand {
  readonly cmd: 'apply';
  readonly plan: Plan;
  readonly expectedWipe: string;
  readonly forceSync?: true;
  readonly paceEditing?: true;
}

export type JournalCommand = JournalApplyCommand & {
  readonly plan: Plan & { readonly writes: readonly [Plan['writes'][number]] };
  readonly requestId: string;
};

export type JournalRejectCode =
  | 'plan-precondition'
  | 'reference-precondition'
  | 'wipe-precondition'
  | JournalCaptureRejectionV1;

export type JournalApplyResponse =
  | { readonly kind: 'handoff'; readonly handoff: PlanHandoff }
  | { readonly kind: 'rejected'; readonly code: JournalRejectCode }
  | { readonly kind: 'unknown' };

export type JournalApplyOutcome = JournalApplyResponse & { readonly requestId: string };

export function includesJournalWrite(plan: Plan): boolean {
  return plan.writes.some(({ key }) => key.startsWith(JOURNAL_ENTRY_PREFIX));
}

export function isJournalCommand(message: unknown): message is JournalCommand {
  if (!isObject(message) || message.cmd !== 'apply' || !isPlan(message.plan)) return false;
  const { plan } = message;
  const keys = Object.keys(message);
  const required = ['cmd', 'plan', 'expectedWipe', 'requestId'];
  return (
    plan.v === MODEL_VERSION &&
    plan.origin === 'manual' &&
    plan.writes.length === 1 &&
    includesJournalWrite(plan) &&
    required.every((key) => keys.includes(key)) &&
    isUuid(message.requestId) &&
    (message.expectedWipe === 'absent' || isUuid(message.expectedWipe)) &&
    (!('forceSync' in message) || (keys.includes('forceSync') && message.forceSync === true)) &&
    (!('paceEditing' in message) ||
      (keys.includes('paceEditing') && message.paceEditing === true)) &&
    keys.every((key) => required.includes(key) || key === 'forceSync' || key === 'paceEditing')
  );
}

export function isJournalCaptureRejection(code: unknown): code is JournalCaptureRejectionV1 {
  return (
    code === 'profile-precondition' || code === 'request-conflict' || code === 'capture-rejected'
  );
}

function isJournalRejectCode(code: unknown): code is JournalRejectCode {
  return (
    code === 'plan-precondition' ||
    code === 'reference-precondition' ||
    code === 'wipe-precondition' ||
    isJournalCaptureRejection(code)
  );
}

function hasFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === fields.length && fields.every((field) => keys.includes(field));
}

function readHandoff(handoff: unknown, plan: Plan): PlanHandoff | undefined {
  if (!isObject(handoff) || !hasFields(handoff, ['transferred', 'total', 'writes'])) return;
  const { transferred, total, writes } = handoff;
  const [expected] = plan.writes;
  if ((transferred !== 0 && transferred !== 1) || total !== 1 || plan.writes.length !== 1) return;
  if (!Array.isArray(writes) || writes.length !== 1 || !expected) return;
  const actual: unknown = writes[0];
  if (
    !isObject(actual) ||
    !hasFields(actual, ['key', 'base', 'value']) ||
    actual.key !== expected.key ||
    actual.base !== expected.base ||
    actual.value !== expected.value
  )
    return;
  return { transferred, total, writes: plan.writes };
}

export function readJournalApplyResponse(value: unknown, plan: Plan): JournalApplyResponse {
  if (isObject(value)) {
    if (
      value.kind === 'rejected' &&
      hasFields(value, ['kind', 'code']) &&
      isJournalRejectCode(value.code)
    )
      return { kind: 'rejected', code: value.code };
    if (value.kind === 'handoff' && hasFields(value, ['kind', 'handoff'])) {
      const handoff = readHandoff(value.handoff, plan);
      if (handoff) return { kind: 'handoff', handoff };
    }
  }
  return { kind: 'unknown' };
}
