// Structural subset of the weekly API at fork 480e98f. The pinned .6 package predates it.
import type { WeeklyDraftProbe } from './draft-store';

export type WeeklyState = 'backlog' | 'planned' | 'closed' | 'cancelled';
export type WeeklyTimeStatus = 'confirmed' | 'localEstimate' | 'crossesWeekBoundary';
export type WeeklyPriority = 1 | 2 | 3 | null;

export interface WeeklyWeek {
  readonly startUtc: number;
  readonly endUtc: number;
  readonly endDate: string;
  readonly zone: string;
}

interface WeeklyCommandBase {
  readonly version: 1;
  readonly taskId: string;
  readonly requestId: string;
  readonly expectedToken: string;
}

export type WeeklyPlanIntent = WeeklyCommandBase & {
  readonly kind: 'plan';
  readonly week: WeeklyWeek;
};

export type WeeklyReasonAction = 'unplan' | 'cancel';
export type WeeklyDirectAction = 'close' | 'reopen';
export type WeeklyReasonIntent = WeeklyCommandBase & {
  readonly kind: WeeklyReasonAction;
  readonly reason: string;
};
type WeeklyPriorityIntent = WeeklyCommandBase & {
  readonly kind: 'setPriority';
  readonly priority: WeeklyPriority;
  readonly expectedPriorityToken: string;
};
export type WeeklyManualIntent =
  | WeeklyPlanIntent
  | WeeklyReasonIntent
  | WeeklyPriorityIntent
  | (WeeklyCommandBase & { readonly kind: 'close' })
  | (WeeklyCommandBase & { readonly kind: 'reopen'; readonly restoreToken?: never });

type WeeklyCommand =
  | WeeklyManualIntent
  | (WeeklyCommandBase &
      (
        | { readonly kind: 'reopen'; readonly restoreToken: string }
        | {
            readonly kind: 'setReturnReason';
            readonly assignmentId: string;
            readonly reason: string;
          }
      ));

export interface WeeklyIntentRequest<Intent extends WeeklyCommand = WeeklyCommand> {
  readonly mode: 'submit' | 'reconcile';
  readonly intent: Intent;
}

export interface AcceptedRef {
  readonly state: 'accepted';
  readonly ref: { readonly opId: string; readonly resultId: string };
}

export type WeeklyIntentReply = AcceptedRef | { readonly state: 'unknown' };

export interface WeeklyMessageContext {
  isCurrent(): boolean;
  runWeeklyIntent(
    request: WeeklyIntentRequest,
    enqueue: (run: () => Promise<AcceptedRef>) => Promise<AcceptedRef>,
  ): Promise<WeeklyIntentReply>;
}

export type WeeklyWriteAvailability =
  | { readonly available: true }
  | {
      readonly available: false;
      readonly reason:
        | 'writeDisabled'
        | 'incompleteSnapshot'
        | 'uncertainTime'
        | 'unsupportedFormat';
    };

export interface WeeklyActionRow {
  readonly taskId: string;
  readonly source: 'active' | 'archive';
  readonly state: WeeklyState;
  readonly lifecycleToken: string;
  readonly priorityToken?: string;
  readonly writeAvailability: WeeklyWriteAvailability;
  readonly availableActions: readonly WeeklyCommand['kind'][];
}

export type WeeklyTaskSaveState = Readonly<{ sync: 'ok' | 'error' | 'offline' }> &
  (
    | Readonly<{ state: 'pending' | 'failed' | 'unknown' | 'superseded' }>
    | Readonly<{ state: 'saved'; savedAt: number; resultId: string }>
  );

export type WeeklySaveCandidate = Extract<WeeklyTaskSaveState, { state: 'saved' }>;

interface WeeklySaveAttempt {
  signal: AbortSignal;
  isCurrent: () => boolean;
  prepare: (signal: AbortSignal) => Promise<WeeklyDraftProbe | null>;
  applySaved: (confirmed: WeeklySaveCandidate) => undefined;
}

type WeeklySaveApplication =
  | { state: 'saved'; draft: 'absent' | 'deleteQueued' }
  | { state: 'superseded' }
  | {
      state: 'unknown';
      reason: 'proof' | 'inactive' | 'draftChanged' | 'storage' | 'timeout' | 'barrierUnavailable';
    };

export interface WeeklyDraftSaveMethod {
  applyWeeklyTaskSave: (
    candidate: WeeklySaveCandidate,
    attempt: WeeklySaveAttempt,
  ) => Promise<WeeklySaveApplication>;
}

export interface WeeklyIntentMethods extends WeeklyDraftSaveMethod {
  sendWeeklyTaskIntent(request: WeeklyIntentRequest, messageId: string): Promise<WeeklyIntentReply>;
  getWeeklyTaskSaveState: (ref: AcceptedRef['ref']) => Promise<WeeklyTaskSaveState>;
}
