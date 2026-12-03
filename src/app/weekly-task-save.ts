import { now } from '../platform/facade';
import type {
  Draft,
  WeeklyDraftProbe,
  WeeklyDraftStore,
  WeeklyRemovalOutcome,
} from '../platform/draft-store';
import type {
  AcceptedRef,
  WeeklyDraftSaveMethod,
  WeeklySaveCandidate,
  WeeklyTaskSaveState,
} from '../platform/weekly-task-api';
import type { Attempt } from './weekly-draft-attempts';
import {
  type createWeeklyDraftWrites,
  weeklyDraftKey,
  weeklyReasonFromDraft,
} from './weekly-task-input';

export const retryOnly = { state: 'unknown', retryOnly: true } as const;

type SaveAttempt = Attempt & {
  readonly draft: Draft;
  readonly keepSupersededDraft: boolean;
  readonly readPriorityToken?: () => Promise<string | undefined>;
  readonly returnAssignmentId?: string;
  readonly editedDraft: () => Draft | undefined;
  readonly ownsInput: () => boolean;
  readonly settled: () => void;
  readonly rebaseInput: (before: Draft, after?: Draft) => void;
  readonly removalOutcome: (
    outcome: WeeklyRemovalOutcome,
    retainsInput: boolean,
    retainsDraft: boolean,
  ) => void;
};

interface Dependencies extends WeeklyDraftSaveMethod {
  readonly drafts: WeeklyDraftStore;
  readonly readSaveState: (ref: AcceptedRef['ref']) => Promise<WeeklyTaskSaveState>;
  readonly writeDraft: ReturnType<typeof createWeeklyDraftWrites>;
}

interface RetainedDraft {
  readonly before: Draft;
  readonly after: Draft;
  readonly keepsInput: boolean;
}

export function createWeeklyTaskSave({
  drafts,
  readSaveState,
  applyWeeklyTaskSave,
  writeDraft,
}: Dependencies) {
  // The host exposes one candidate slot per document. Hold it only through application.
  let tail = Promise.resolve();
  function withCandidate<T>(work: () => Promise<T>): Promise<T> {
    const next = tail.then(work);
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function retainedDraft(
    attempt: SaveAttempt,
    superseded = false,
  ): Promise<RetainedDraft | undefined> {
    const { taskId, draft } = attempt;
    return writeDraft(taskId, () => {
      // The removal transaction compares this snapshot with the full record on disk.
      const before = attempt.editedDraft() ?? draft;
      const input =
        before.fields.input ??
        (superseded && attempt.returnAssignmentId ? weeklyReasonFromDraft(draft) : undefined);
      if (input === undefined && before.fields.parkedReturnReasons === undefined)
        return Promise.resolve(undefined);
      const fields = { ...before.fields };
      delete fields.intent;
      delete fields.inputId;
      delete fields.inputRevision;
      delete fields.inputEndDate;
      if (input !== undefined) fields.input = input;
      return Promise.resolve({
        before,
        after: { ...before, fields },
        keepsInput: input !== undefined,
      });
    });
  }

  async function prepareRemoval(
    attempt: SaveAttempt,
    guard: AbortSignal,
    retention?: RetainedDraft,
  ) {
    const before = retention?.before ?? attempt.draft;
    const after = retention?.after;
    const args = [weeklyDraftKey(attempt.taskId), before, attempt.isCurrent, guard] as const;
    const probe = after
      ? await drafts.prepareWeeklyRemoval(...args, { value: after, signal: attempt.signal })
      : await drafts.prepareWeeklyRemoval(...args);
    probe.onCommit(() => {
      // An admitted delete can commit after the attempt leaves the overview.
      attempt.rebaseInput(before, after);
    });
    return probe;
  }

  async function applyCandidate(candidate: WeeklySaveCandidate, attempt: SaveAttempt) {
    const { draft, signal, isCurrent, status, ownsInput, settled, removalOutcome } = attempt;
    const application: {
      applied: boolean;
      probe?: WeeklyDraftProbe;
      retention?: RetainedDraft;
    } = {
      applied: false,
    };
    const reportRemoval = (outcome: WeeklyRemovalOutcome) => {
      removalOutcome(
        outcome,
        application.retention?.keepsInput ?? false,
        Boolean(application.retention),
      );
    };
    try {
      // Take the revision before the host rechecks the exact candidate against the live task.
      const priorityToken = attempt.readPriorityToken
        ? await attempt.readPriorityToken().catch(() => undefined)
        : undefined;
      if (!isCurrent()) return;
      if (attempt.readPriorityToken && !priorityToken) {
        status(retryOnly);
        return;
      }
      const result = await applyWeeklyTaskSave(candidate, {
        signal,
        isCurrent: () => isCurrent() && !application.applied,
        async prepare(guard) {
          const active = () => isCurrent() && !guard.aborted && !application.applied;
          if (!active()) return null;
          const retention = await retainedDraft(attempt);
          if (!active()) return null;
          if (retention) application.retention = retention;
          application.probe = await prepareRemoval(attempt, guard, retention);
          return application.probe;
        },
        applySaved(confirmed) {
          if (isCurrent() && !application.applied && confirmed.resultId === candidate.resultId) {
            application.applied = true;
            settled();
            status(
              draft.fields.input !== undefined || application.retention?.keepsInput || !ownsInput()
                ? { state: 'settled' }
                : {
                    state: 'saved',
                    savedAt: confirmed.savedAt,
                    ...(priorityToken && { priorityToken }),
                    ...(attempt.returnAssignmentId && {
                      returnAssignmentId: attempt.returnAssignmentId,
                    }),
                  },
            );
          }
          return undefined;
        },
      });
      if (!application.applied) {
        if (result.state === 'superseded') return { superseded: true } as const;
        const draftError = result.state === 'unknown' && result.reason === 'storage';
        status({ ...retryOnly, ...(draftError && { draftError }) });
      } else if (isCurrent() && result.state === 'saved' && result.draft === 'absent') {
        reportRemoval('removed');
      }
    } catch {
      if (!application.applied) status(retryOnly);
    }
    const removal = application.probe?.queuedRemoval();
    return {
      removal: removal?.then((outcome) => {
        if (isCurrent()) reportRemoval(outcome);
      }),
    };
  }

  async function finishSuperseded(attempt: SaveAttempt) {
    const { signal, isCurrent, settled, status } = attempt;
    if (!isCurrent()) return;
    settled();
    status({ state: 'superseded' });
    if (attempt.keepSupersededDraft) return;
    try {
      const retention = await retainedDraft(attempt, true);
      if (!retention || !isCurrent()) return;
      const probe = await prepareRemoval(attempt, signal, retention);
      if (!isCurrent()) return;
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            resolve();
          },
          { once: true },
        );
        probe(
          signal,
          (inspection) => {
            if (inspection.kind === 'matched') inspection.enqueueDelete();
            resolve();
            return undefined;
          },
          () => {
            resolve();
            return undefined;
          },
        );
      });
      const outcome = await probe.queuedRemoval();
      if (outcome && isCurrent()) attempt.removalOutcome(outcome, retention.keepsInput, true);
    } catch {
      // The command is terminal even if local cleanup cannot be queued.
    }
  }

  return async function poll(ref: AcceptedRef['ref'], attempt: SaveAttempt): Promise<void> {
    const { signal, isCurrent, status } = attempt;
    const started = now();
    while (isCurrent()) {
      const result = await withCandidate(async () => {
        if (!isCurrent()) return;
        const reply = await readSaveState(ref).catch(() => undefined);
        if (!isCurrent()) return;
        if (!reply) {
          status({ state: 'unknown' });
          return;
        }
        if (reply.state !== 'saved') return { reply };
        if (
          reply.resultId !== ref.resultId ||
          !Number.isFinite(reply.savedAt) ||
          Math.abs(reply.savedAt) > 8.64e15
        ) {
          status(retryOnly);
          return;
        }
        // Wrap the removal promise so the next row may poll before oncomplete.
        return applyCandidate(reply, attempt);
      });
      if (!result || !isCurrent()) return;
      if ('removal' in result) {
        await result.removal;
        return;
      }
      if ('superseded' in result || result.reply.state === 'superseded') {
        await finishSuperseded(attempt);
        return;
      }
      const { reply } = result;
      if (reply.state === 'unknown' || reply.sync !== 'ok' || now() - started >= 20_000) {
        status({ state: 'unknown' });
        return;
      }
      if (reply.state === 'failed') {
        status({ state: 'retry' });
        return;
      }
      await waitForPoll(signal);
    }
  };
}

function waitForPoll(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(finish, 1000);
    signal.addEventListener('abort', finish, { once: true });
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
  });
}
