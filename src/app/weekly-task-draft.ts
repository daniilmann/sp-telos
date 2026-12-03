import { canonicalJson } from '../core/records';
import {
  matchesExactDraft,
  type Draft,
  type WeeklyDraftStore,
  type WeeklyRemovalOutcome,
} from '../platform/draft-store';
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
import { draftForAction, reconcileDraftIntent, type NewCommand } from './weekly-draft-command';
import {
  canAct,
  canRestoreArchive,
  canSetReturnReason,
  commandAvailability,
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
  parkedReturnReasons,
  sameWeeklyInput,
  weeklyDraftKey,
  weeklyReasonFromDraft,
  type WeeklyReasonInput,
  type ReturnReasonInput,
} from './weekly-task-input';
import { createWeeklyTaskSave, retryOnly } from './weekly-task-save';

export { offersWeeklyAction, type WeeklyDraftStatus } from './weekly-draft-attempts';
export { weeklyDraftKey } from './weekly-task-input';

interface Dependencies extends WeeklyDraftSaveMethod {
  readonly drafts: WeeklyDraftStore;
  sendIntent(request: WeeklyIntentRequest): Promise<WeeklyIntentReply>;
  readonly readSaveState: (ref: AcceptedRef['ref']) => Promise<WeeklyTaskSaveState>;
  readonly onStatus: (status: WeeklyDraftStatus) => void;
  readonly onAccepted?: () => void;
  readonly onRemoval?: (taskId: string, outcome: WeeklyRemovalOutcome | 'retired') => void;
  readonly currentPlan?: (taskId: string) => WeeklyTarget | undefined;
  readonly readPriorityToken?: (taskId: string) => Promise<string | undefined>;
  readonly onInput?: (
    taskId: string,
    input: WeeklyReasonInput | undefined,
    parked: readonly ReturnReasonInput[],
  ) => void;
  readonly onInputWrite?: (taskId: string, saved: boolean) => void;
  readonly onReturnReasonRejected?: () => void;
}

interface DraftIntent {
  readonly intent: WeeklyManualIntent;
  readonly draft: Draft;
  editedDraft?: Draft;
  phase: 'waiting' | 'changed' | 'sent' | 'cold' | 'unconfirmed' | 'rejected' | 'settled';
  ref?: AcceptedRef['ref'];
}

type Action = NewCommand | { readonly kind: 'resume' | 'retry' };

function canReplace(request: DraftIntent, action: NewCommand): boolean {
  const { phase, intent } = request;
  const { target, command, input } = action;
  return (
    phase === 'changed' ||
    phase === 'unconfirmed' ||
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
    (taskId, input, parked) => {
      if (input) attempts.inputChanged(taskId);
      onInput(taskId, input, parked);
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
        const reply = await reconcileDraftIntent(deps, request.intent);
        if (!isCurrent()) return;
        if (reply.state === 'rejected') {
          request.phase = 'rejected';
          status(reply);
          return;
        }
        if (reply.state === 'unknown') {
          request.phase = 'unconfirmed';
          status(reply);
          return;
        }
        request.phase = 'sent';
        request.ref = reply.ref;
        status({ state: 'pending' });
      }
      onAccepted?.();
      await poll(request.ref, {
        ...attempt,
        status(value) {
          if (value.state === 'unknown' && !value.retryOnly) request.phase = 'unconfirmed';
          status(value);
        },
        draft: request.draft,
        keepSupersededDraft: request.intent.kind === 'setPriority',
        ...(request.intent.kind === 'setPriority' && {
          readPriorityToken: async () => readPriorityToken?.(taskId),
        }),
        ...(request.intent.kind === 'setReturnReason' && {
          returnAssignmentId: request.intent.assignmentId,
        }),
        editedDraft: () => request.editedDraft,
        ownsInput: () => ownsInput(taskId, request),
        settled: () => {
          request.phase = 'settled';
        },
        rebaseInput: (before, after) => {
          inputs.rebase(taskId, before, after);
        },
        removalOutcome(outcome, retainsInput, retainsDraft) {
          attempts.removalWarning(taskId, outcome === 'failed');
          if (outcome === 'removed' && !retainsInput) inputs.removed(taskId, request.draft);
          onRemoval?.(taskId, outcome === 'removed' && retainsDraft ? 'retired' : outcome);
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
      const draft = draftForAction(
        taskId,
        action,
        value,
        (action.input && inputs.parked(taskId)) ?? parkedReturnReasons(value),
      );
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
        if (request.intent.kind === 'setReturnReason') deps.onReturnReasonRejected?.();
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

  function selectReturnReason(target: WeeklyTarget, assignmentId: string): Promise<boolean> {
    const { row, lastReturn } = target;
    if (closed || lastReturn?.assignmentId !== assignmentId || !canSetReturnReason(row, lastReturn))
      return Promise.resolve(false);
    const { taskId, lifecycleToken } = row;
    return writeDraft(taskId, async () => {
      // The selected row can read its own draft while the overview lists drafts.
      const key = weeklyDraftKey(taskId);
      await drafts.waitForWeeklyRemoval(key);
      const { failed, value } = await drafts
        .read(key)
        .catch(() => ({ failed: true, value: undefined }));
      const current = currentPlan ? currentPlan(taskId) : target;
      const fact = current?.lastReturn;
      if (
        closed ||
        failed ||
        current?.row.lifecycleToken !== lifecycleToken ||
        fact?.assignmentId !== assignmentId ||
        !canSetReturnReason(current.row, fact)
      )
        return false;
      inputs.open(taskId, 'setReturnReason', lifecycleToken, value, fact);
      return true;
    });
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
    selectReturnReason,
    applyReason(target: WeeklyTarget, input: WeeklyReasonInput, draft?: Draft) {
      const { row, lastReturn } = target;
      const matches =
        input.kind === 'setReturnReason'
          ? canSetReturnReason(row, lastReturn) &&
            input.assignmentId === lastReturn?.assignmentId &&
            input.expectedToken === row.lifecycleToken
          : canAct(row, input.kind);
      if (!matches || weeklyReasonError(input.reason)) return;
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
