import { canonicalJson } from '../core/records';
import {
  matchesExactDraft,
  type Draft,
  type WeeklyDraftStore,
  type WeeklyRemovalOutcome,
} from '../platform/draft-store';
import { newId, now } from '../platform/facade';
import type {
  AcceptedRef,
  WeeklyActionRow,
  WeeklyDraftSaveMethod,
  WeeklyIntentReply,
  WeeklyIntentRequest,
  WeeklyManualIntent,
  WeeklyPriority,
  WeeklyTaskSaveState,
  WeeklyWeek,
} from '../platform/weekly-task-api';
import {
  createWeeklyDraftAttempts,
  type Attempt,
  type WeeklyDraftStatus,
} from './weekly-draft-attempts';
import {
  canAct,
  canRestoreArchive,
  commandAvailability,
  exactWeek,
  isManualIntent,
  isReasonAction,
  sameTarget,
  weeklyReasonError,
  type WeeklyDirectAction,
  type WeeklyReasonAction,
  type WeeklyTarget,
} from './weekly-task-command';
import {
  createWeeklyDraftWrites,
  createWeeklyReasonInputs,
  sameWeeklyInput,
  weeklyDraftKey,
  weeklyReasonFromDraft,
  type WeeklyReasonInput,
} from './weekly-task-input';
import { createWeeklyTaskSave, retryOnly } from './weekly-task-save';

export { offersWeeklyAction, type WeeklyDraftStatus } from './weekly-draft-attempts';
export { weeklyDraftKey } from './weekly-task-input';

interface Dependencies extends WeeklyDraftSaveMethod {
  readonly drafts: WeeklyDraftStore;
  sendIntent(request: WeeklyIntentRequest<WeeklyManualIntent>): Promise<WeeklyIntentReply>;
  readonly readSaveState: (ref: AcceptedRef['ref']) => Promise<WeeklyTaskSaveState>;
  readonly onStatus: (status: WeeklyDraftStatus) => void;
  readonly onAccepted?: () => void;
  readonly onRemoval?: (taskId: string, outcome: WeeklyRemovalOutcome | 'retired') => void;
  readonly currentPlan?: (taskId: string) => WeeklyTarget | undefined;
  readonly readPriorityToken?: (taskId: string) => Promise<string | undefined>;
  readonly onInput?: (taskId: string, input: WeeklyReasonInput | undefined) => void;
  readonly onInputWrite?: (taskId: string, saved: boolean) => void;
}

interface DraftIntent {
  readonly intent: WeeklyManualIntent;
  readonly draft: Draft;
  editedDraft?: Draft;
  phase: 'waiting' | 'changed' | 'sent' | 'cold' | 'coldUnknown' | 'rejected' | 'settled';
  ref?: AcceptedRef['ref'];
}

type NewCommand = { readonly kind: 'new'; readonly target: WeeklyTarget } & (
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
      readonly command: WeeklyReasonAction;
      readonly input: WeeklyReasonInput;
      readonly draft: Draft | undefined;
    }
);
type Action = NewCommand | { readonly kind: 'resume' | 'retry' };

function canReplace(request: DraftIntent, action: NewCommand): boolean {
  const { phase, intent } = request;
  const { target, command, input } = action;
  return (
    phase === 'changed' ||
    phase === 'coldUnknown' ||
    phase === 'rejected' ||
    phase === 'settled' ||
    (phase === 'sent' &&
      input !== undefined &&
      intent.expectedToken !== target.row.lifecycleToken) ||
    (phase === 'waiting' &&
      (intent.kind !== command ||
        !sameTarget(intent, target) ||
        (command === 'setPriority' &&
          intent.kind === command &&
          intent.priority !== action.priority) ||
        (input !== undefined && !sameWeeklyInput(input, weeklyReasonFromDraft(request.draft)))))
  );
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
  if (action.input) return { ...base, kind: action.input.kind, reason: action.input.reason };
  if (action.command === 'reopen') {
    const { restoreToken } = action.target;
    return { ...base, kind: 'reopen', ...(restoreToken && { restoreToken }) };
  }
  return { ...base, kind: 'close' };
}

function draftForAction(taskId: string, action: NewCommand, value: Draft | undefined) {
  const storedInput = weeklyReasonFromDraft(value);
  const shown = action.input;
  if (value && value.fields.intent === undefined && !storedInput) return;
  const intent = newIntent(taskId, action);
  return {
    fields: {
      intent,
      ...(shown && { inputId: shown.id, inputRevision: shown.revision }),
      ...(!shown && storedInput && { input: storedInput }),
    },
    at: now(),
    baseVer: intent.expectedToken,
  };
}

const rejectedCommands = new Set([
  'invalidInput',
  'unsupportedFormat',
  'requestIdConflict',
  'missingTask',
  'staleTask',
  'ambiguousRestore',
  'staleWeek',
  'uncertainTime',
  'incompleteSnapshot',
  'writeDisabled',
]);

export function createWeeklyTaskDraft(deps: Dependencies) {
  const {
    drafts,
    readSaveState,
    applyWeeklyTaskSave,
    onStatus,
    onAccepted,
    onRemoval,
    currentPlan,
    readPriorityToken,
    onInput = () => undefined,
    onInputWrite = () => undefined,
  } = deps;
  const intents = new Map<string, DraftIntent>();
  const attempts = createWeeklyDraftAttempts(onStatus);
  const writeDraft = createWeeklyDraftWrites();
  const inputs = createWeeklyReasonInputs(
    drafts,
    writeDraft,
    (taskId, input) => {
      if (input) attempts.inputChanged(taskId);
      onInput(taskId, input);
    },
    (taskId, previous, next) => {
      const request = intents.get(taskId);
      if (request && matchesExactDraft(previous, request.editedDraft ?? request.draft))
        request.editedDraft = next;
    },
    (taskId, saved, stillEditing) => {
      if (!closed && stillEditing) onInputWrite(taskId, saved);
    },
  );
  const poll = createWeeklyTaskSave({ drafts, readSaveState, applyWeeklyTaskSave, writeDraft });
  let closed = false;

  function run(taskId: string, action: Action): Promise<void> {
    if (closed) return Promise.resolve();
    return attempts.run(taskId, (attempt) => execute(attempt, action), action.kind === 'new');
  }

  async function execute(attempt: Attempt, action: Action): Promise<void> {
    const { taskId, isCurrent, status } = attempt;
    try {
      const request = await writeDraft(taskId, () => loadIntent(attempt, action));
      if (!request || !isCurrent() || request.phase === 'changed') return;
      if (request.phase === 'waiting') {
        const selected = action.kind === 'new' ? action.target : undefined;
        const current = selected?.restoreToken || !currentPlan ? selected : currentPlan(taskId);
        const availability = !ownsInput(taskId, request)
          ? 'changed'
          : commandAvailability(request.intent, current);
        if (availability !== 'ready') {
          request.phase = availability;
          status({ state: availability });
          return;
        }
        if (!(await submit(request, attempt))) return;
        if (!request.ref) status({ state: 'unknown', checking: true });
      }

      if (!request.ref) {
        if (request.phase === 'coldUnknown') request.phase = 'cold';
        const reply = await deps.sendIntent({ mode: 'reconcile', intent: request.intent });
        if (!isCurrent()) return;
        if (reply.state === 'unknown') {
          const cold = request.phase === 'cold';
          if (cold) request.phase = 'coldUnknown';
          status(cold ? reply : retryOnly);
          return;
        }
        request.phase = 'sent';
        request.ref = reply.ref;
        status({ state: 'pending' });
      }
      onAccepted?.();
      await poll(request.ref, {
        ...attempt,
        draft: request.draft,
        ...(request.intent.kind === 'setPriority' && {
          readPriorityToken: async () => readPriorityToken?.(taskId),
        }),
        editedDraft: () => request.editedDraft,
        ownsInput: () => ownsInput(taskId, request),
        settled: () => {
          request.phase = 'settled';
        },
        rebaseInput: (before, after) => {
          inputs.rebase(taskId, before, after);
        },
        removalOutcome(outcome, retainsInput) {
          attempts.removalWarning(taskId, outcome === 'failed');
          if (outcome === 'removed' && !retainsInput) inputs.removed(taskId, request.draft);
          onRemoval?.(taskId, outcome === 'removed' && retainsInput ? 'retired' : outcome);
        },
      });
    } catch {
      status(retryOnly);
    }
  }

  async function loadIntent(attempt: Attempt, action: Action) {
    const { taskId, isCurrent, status } = attempt;
    const key = weeklyDraftKey(taskId);
    const { failed, value } = await drafts.read(key);
    let request = intents.get(taskId);
    if (!isCurrent() || (action.kind === 'resume' && request?.phase !== 'waiting')) return;
    if (failed) {
      status({ state: 'unknown', draftError: true });
      return;
    }
    const stored = value?.fields.intent;
    const matches = request && canonicalJson(stored) === canonicalJson(request.intent);
    if (action.kind === 'resume') {
      if (matches) return request;
      intents.delete(taskId);
      status(retryOnly);
      return;
    }
    if (!matches) {
      request = undefined;
      if (stored !== undefined) {
        if (!value || !isManualIntent(stored, taskId)) {
          status({ state: 'unknown', draftError: true });
          return;
        }
        // A persisted intent may already have reached the host.
        request = { intent: stored, draft: value, phase: 'cold' };
      }
    }

    if (action.kind === 'new' && (!request || canReplace(request, action))) {
      const draft = draftForAction(taskId, action, value);
      if (!draft || (action.input && !inputs.canClaim(taskId, action.input, value, action.draft))) {
        status({ state: 'unknown', draftError: true });
        return;
      }
      const claimed = await drafts.claimWeekly(key, draft, value);
      if (!isCurrent()) return;
      if (!claimed) {
        status({ state: 'unknown', draftError: true });
        return;
      }
      attempts.removalWarning(taskId, false);
      if (action.input) {
        inputs.committed(taskId, action.input, draft);
        onInputWrite(taskId, true);
      } else inputs.rebase(taskId, value, draft);
      request = { intent: draft.fields.intent, draft, phase: 'waiting' };
    }
    if (!request || request.phase === 'rejected' || request.phase === 'changed') {
      status({ state: 'changed' });
      return;
    }
    intents.set(taskId, request);
    return request;
  }

  function ownsInput(taskId: string, request: DraftIntent): boolean {
    const input = inputs.current(taskId);
    return (
      request.draft.fields.inputId === undefined ||
      !input ||
      sameWeeklyInput(input, weeklyReasonFromDraft(request.draft))
    );
  }

  async function submit(request: DraftIntent, { status, isCurrent }: Attempt) {
    request.phase = 'sent';
    try {
      const reply = await deps.sendIntent({ mode: 'submit', intent: request.intent });
      if (reply.state === 'accepted') request.ref = reply.ref;
    } catch (error) {
      if (error instanceof Error && rejectedCommands.has(error.message)) {
        request.phase = 'rejected';
        status({ state: 'rejected' });
        return false;
      }
    }
    return isCurrent();
  }

  function suspend(): void {
    for (const request of intents.values()) {
      if (request.phase === 'waiting' || request.phase === 'changed') request.phase = 'cold';
    }
    attempts.suspend();
  }

  async function overviewChanged(): Promise<void> {
    if (closed || !currentPlan) return;
    const resumed: Promise<void>[] = [];
    for (const [taskId, request] of intents) {
      if (request.phase !== 'waiting') continue;
      const availability = !ownsInput(taskId, request)
        ? 'changed'
        : commandAvailability(request.intent, currentPlan(taskId));
      if (availability === 'changed') {
        request.phase = 'changed';
        attempts.publish(taskId, { state: 'changed' });
      } else if (availability === 'ready') {
        resumed.push(run(taskId, { kind: 'resume' }));
      }
    }
    await Promise.all(resumed);
  }

  return {
    plan(row: WeeklyActionRow, week: WeeklyWeek): Promise<void> {
      return canAct(row, 'plan')
        ? run(row.taskId, { kind: 'new', command: 'plan', target: { row, week } })
        : Promise.resolve();
    },
    select(target: WeeklyTarget, kind: WeeklyDirectAction | WeeklyReasonAction, draft?: Draft) {
      const { row, restoreToken } = target;
      const restore = kind === 'reopen' && Boolean(restoreToken);
      if (closed || !(restore ? canRestoreArchive(row) : canAct(row, kind))) return;
      if (isReasonAction(kind)) {
        inputs.open(row.taskId, kind, row.lifecycleToken, draft);
        return;
      }
      return run(row.taskId, { kind: 'new', command: kind, target }).then(() => {
        if (restore && intents.get(row.taskId)?.phase === 'rejected') return 'rejected' as const;
      });
    },
    setPriority(target: WeeklyTarget, priority: WeeklyPriority, expectedPriorityToken: string) {
      if (!canAct(target.row, 'setPriority') || target.row.priorityToken !== expectedPriorityToken)
        return;
      return run(target.row.taskId, {
        kind: 'new',
        command: 'setPriority',
        target,
        priority,
        expectedPriorityToken,
      });
    },
    editReason(taskId: string, input: WeeklyReasonInput, reason: string, draft?: Draft) {
      if (!closed) return inputs.edit(taskId, input, reason, draft);
    },
    applyReason(target: WeeklyTarget, input: WeeklyReasonInput, draft?: Draft) {
      if (!canAct(target.row, input.kind) || weeklyReasonError(input.reason)) return;
      return run(target.row.taskId, { kind: 'new', command: input.kind, target, input, draft });
    },
    retry(taskId: string): Promise<void> {
      return run(taskId, { kind: 'retry' });
    },
    ...(currentPlan && { overviewChanged }),
    suspend,
    close(): void {
      closed = true;
      suspend();
      intents.clear();
    },
  };
}
