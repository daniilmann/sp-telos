import type { Draft } from '../platform/draft-store';
import { newId, now } from '../platform/facade';
import type {
  WeeklyIntentReply,
  WeeklyIntentRequest,
  WeeklyManualIntent,
  WeeklyPriority,
} from '../platform/weekly-task-api';
import { exactWeek, type WeeklyDirectAction, type WeeklyTarget } from './weekly-task-command';
import {
  parkReturnReason,
  weeklyReasonFromDraft,
  type ReturnReasonInput,
  type WeeklyReasonInput,
} from './weekly-task-input';

export type NewCommand = { readonly kind: 'new'; readonly target: WeeklyTarget } & (
  | {
      readonly command: 'plan' | WeeklyDirectAction;
      readonly input?: never;
      readonly draft?: never;
    }
  | {
      readonly command: 'setPriority';
      readonly priority: WeeklyPriority;
      readonly expectedPriorityToken: string;
      readonly input?: never;
      readonly draft?: never;
    }
  | {
      readonly command: WeeklyReasonInput['kind'];
      readonly input: WeeklyReasonInput;
      readonly draft: Draft | undefined;
    }
);

export async function reconcileDraftIntent(
  sender: { sendIntent(request: WeeklyIntentRequest): Promise<WeeklyIntentReply> },
  intent: WeeklyManualIntent,
) {
  try {
    return await sender.sendIntent({ mode: 'reconcile', intent });
  } catch (error) {
    if (intent.kind === 'setPriority' && error instanceof Error && error.message === 'staleTask')
      return { state: 'rejected' } as const;
    return { state: 'unknown' } as const;
  }
}

function newIntent(taskId: string, action: NewCommand): WeeklyManualIntent {
  const base = {
    version: 1,
    taskId,
    requestId: newId(),
    expectedToken: action.target.row.lifecycleToken,
  } as const;
  if (action.command === 'plan')
    return { ...base, kind: 'plan', week: exactWeek(action.target.week) };
  if (action.command === 'setPriority') {
    const { priority, expectedPriorityToken } = action;
    return { ...base, kind: 'setPriority', priority, expectedPriorityToken };
  }
  if (action.input) {
    const { kind, reason } = action.input;
    return kind === 'setReturnReason'
      ? { ...base, kind, reason, assignmentId: action.input.assignmentId }
      : { ...base, kind, reason };
  }
  if (action.command === 'reopen') {
    const { restoreToken } = action.target;
    return { ...base, kind: 'reopen', ...(restoreToken && { restoreToken }) };
  }
  return { ...base, kind: 'close' };
}

export function draftForAction(
  taskId: string,
  action: NewCommand,
  value: Draft | undefined,
  parked: readonly ReturnReasonInput[],
) {
  const storedInput = weeklyReasonFromDraft(value);
  const shown = action.input;
  if (value && value.fields.intent === undefined && !storedInput && parked.length === 0) return;
  const intent = newIntent(taskId, action);
  const parkedInputs = parkReturnReason(
    parked,
    shown ? storedInput : undefined,
    shown ?? storedInput,
  );
  return {
    fields: {
      intent,
      ...(shown && { inputId: shown.id, inputRevision: shown.revision }),
      ...(shown?.kind === 'setReturnReason' && { inputEndDate: shown.endDate }),
      ...(!shown && storedInput && { input: storedInput }),
      ...(parkedInputs.length > 0 && { parkedReturnReasons: parkedInputs }),
    },
    at: now(),
    baseVer: intent.expectedToken,
  };
}
