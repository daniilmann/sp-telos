import { canonicalJson, isObject, recordByteLength } from '../core/records';
import type {
  WeeklyActionRow,
  WeeklyDirectAction,
  WeeklyManualIntent,
  WeeklyPriority,
  WeeklyReasonAction,
  WeeklyReturnFact,
  WeeklyState,
  WeeklyWeek,
} from '../platform/weekly-task-api';

export type { WeeklyDirectAction, WeeklyPriority, WeeklyReasonAction, WeeklyReturnFact };
export type WeeklyManualAction = WeeklyManualIntent['kind'];

export interface WeeklyTarget {
  readonly row: WeeklyActionRow;
  readonly week: WeeklyWeek;
  readonly restoreToken?: string;
  readonly lastReturn?: WeeklyReturnFact;
}

export type WeeklyRestoreTarget = WeeklyTarget & { readonly restoreToken: string };

type ActiveAction = Exclude<WeeklyManualAction, 'setReturnReason'>;

const sourceStates: Readonly<Record<ActiveAction, readonly WeeklyState[]>> = {
  plan: ['backlog'],
  close: ['backlog', 'planned'],
  reopen: ['closed', 'cancelled'],
  unplan: ['planned'],
  cancel: ['backlog', 'planned'],
  setPriority: ['backlog', 'planned', 'closed', 'cancelled'],
};

export function canAct(
  row: WeeklyActionRow | undefined,
  kind: ActiveAction,
): row is WeeklyActionRow {
  return Boolean(
    row?.source === 'active' &&
    row.lifecycleToken &&
    row.writeAvailability.available &&
    sourceStates[kind].includes(row.state) &&
    row.availableActions.includes(kind),
  );
}

export function canSetReturnReason(
  row: WeeklyActionRow | undefined,
  fact: WeeklyReturnFact | undefined,
): row is WeeklyActionRow {
  return Boolean(
    fact?.assignmentId &&
    row?.lifecycleToken &&
    row.writeAvailability.available &&
    row.availableActions.includes('setReturnReason'),
  );
}

export function canRestoreArchive(row: WeeklyActionRow | undefined): row is WeeklyActionRow {
  return Boolean(
    row?.source === 'archive' &&
    row.lifecycleToken &&
    row.writeAvailability.available &&
    row.availableActions.includes('reopen'),
  );
}

export function isReasonAction(kind: unknown): kind is WeeklyReasonAction {
  return kind === 'unplan' || kind === 'cancel';
}

export function isWeeklyPriority(value: unknown): value is WeeklyPriority {
  return value === null || value === 1 || value === 2 || value === 3;
}

const maxReasonBytes = 4096;

export function weeklyReasonError(reason: string): string | undefined {
  if (!reason.trim()) return 'Укажите фактическую причину.';
  if (recordByteLength(JSON.stringify(reason)) > maxReasonBytes) {
    return 'Причина превышает 4096 байт в JSON.';
  }
}

export function exactWeek({ startUtc, endUtc, endDate, zone }: WeeklyWeek): WeeklyWeek {
  return { startUtc, endUtc, endDate, zone };
}

function isWeek(week: unknown): week is WeeklyWeek {
  return (
    isObject(week) &&
    typeof week.startUtc === 'number' &&
    Number.isFinite(week.startUtc) &&
    typeof week.endUtc === 'number' &&
    Number.isFinite(week.endUtc) &&
    week.endUtc > week.startUtc &&
    typeof week.endDate === 'string' &&
    typeof week.zone === 'string'
  );
}

export function isManualIntent(intent: unknown, taskId: string): intent is WeeklyManualIntent {
  if (
    !isObject(intent) ||
    intent.version !== 1 ||
    intent.taskId !== taskId ||
    typeof intent.requestId !== 'string' ||
    !intent.requestId ||
    typeof intent.expectedToken !== 'string'
  )
    return false;

  switch (intent.kind) {
    case 'plan':
      return isWeek(intent.week);
    case 'close':
      return true;
    case 'reopen':
      return (
        !('restoreToken' in intent) ||
        (typeof intent.restoreToken === 'string' && intent.restoreToken.length > 0)
      );
    case 'cancel':
    case 'unplan':
      return typeof intent.reason === 'string' && !weeklyReasonError(intent.reason);
    case 'setReturnReason':
      return (
        typeof intent.assignmentId === 'string' &&
        Boolean(intent.assignmentId.trim()) &&
        typeof intent.reason === 'string' &&
        !weeklyReasonError(intent.reason)
      );
    case 'setPriority':
      return (
        isWeeklyPriority(intent.priority) &&
        typeof intent.expectedPriorityToken === 'string' &&
        intent.expectedPriorityToken.length > 0
      );
    default:
      return false;
  }
}

export function sameTarget(
  intent: WeeklyManualIntent,
  { row, week, restoreToken, lastReturn }: WeeklyTarget,
): boolean {
  if (intent.kind === 'setReturnReason') {
    return (
      row.taskId === intent.taskId &&
      row.lifecycleToken === intent.expectedToken &&
      lastReturn?.assignmentId === intent.assignmentId
    );
  }
  const intentRestoreToken = intent.kind === 'reopen' ? intent.restoreToken : undefined;
  return (
    row.taskId === intent.taskId &&
    row.source === (intentRestoreToken ? 'archive' : 'active') &&
    intentRestoreToken === restoreToken &&
    (intentRestoreToken !== undefined || sourceStates[intent.kind].includes(row.state)) &&
    row.lifecycleToken === intent.expectedToken &&
    (intent.kind !== 'setPriority' || row.priorityToken === intent.expectedPriorityToken) &&
    (intent.kind !== 'plan' || canonicalJson(exactWeek(week)) === canonicalJson(intent.week))
  );
}

export function commandAvailability(intent: WeeklyManualIntent, target: WeeklyTarget | undefined) {
  if (!target) return 'waiting';
  const availability = target.row.writeAvailability;
  if (
    !availability.available &&
    (availability.reason === 'uncertainTime' || availability.reason === 'incompleteSnapshot')
  )
    return 'waiting';
  if (!sameTarget(intent, target)) return 'changed';
  const { row, lastReturn, restoreToken } = target;
  if (intent.kind === 'setReturnReason') {
    return canSetReturnReason(row, lastReturn) ? 'ready' : 'waiting';
  }
  const available = restoreToken ? canRestoreArchive(row) : canAct(row, intent.kind);
  return available ? 'ready' : 'waiting';
}
