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
import { weeklyDraftKey } from './weekly-task-input';

export const retryOnly = { state: 'unknown', retryOnly: true } as const;

type SaveAttempt = Attempt & {
  readonly draft: Draft;
  readonly ownsInput: () => boolean;
  readonly settled: () => void;
  readonly removalOutcome: (outcome: WeeklyRemovalOutcome) => void;
};

interface Dependencies extends WeeklyDraftSaveMethod {
  readonly drafts: WeeklyDraftStore;
  readonly readSaveState: (ref: AcceptedRef['ref']) => Promise<WeeklyTaskSaveState>;
}

export function createWeeklyTaskSave({ drafts, readSaveState, applyWeeklyTaskSave }: Dependencies) {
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

  async function applyCandidate(candidate: WeeklySaveCandidate, attempt: SaveAttempt) {
    const { taskId, draft, signal, isCurrent, status, ownsInput, settled, removalOutcome } =
      attempt;
    const current = () => isCurrent() && ownsInput();
    const application: { applied: boolean; probe?: WeeklyDraftProbe } = { applied: false };
    try {
      const result = await applyWeeklyTaskSave(candidate, {
        signal,
        isCurrent: () => current() && !application.applied,
        async prepare(guard) {
          if (
            !current() ||
            guard.aborted ||
            application.applied ||
            draft.fields.input !== undefined
          ) {
            return null;
          }
          application.probe = await drafts.prepareWeeklyRemoval(
            weeklyDraftKey(taskId),
            draft,
            current,
            guard,
          );
          return application.probe;
        },
        applySaved(confirmed) {
          if (current() && !application.applied && confirmed.resultId === candidate.resultId) {
            application.applied = true;
            settled();
            status({ state: 'saved', savedAt: confirmed.savedAt });
          }
          return undefined;
        },
      });
      if (!application.applied) {
        if (result.state === 'superseded') markSuperseded(attempt);
        else {
          const draftError = result.state === 'unknown' && result.reason === 'storage';
          status({ ...retryOnly, ...(draftError && { draftError }) });
        }
      } else if (
        isCurrent() &&
        result.state === 'saved' &&
        result.draft === 'absent' &&
        draft.fields.input === undefined
      ) {
        removalOutcome('removed');
      }
    } catch {
      if (!application.applied) status(retryOnly);
    }
    return { removal: application.probe?.queuedRemoval() };
  }

  return async function poll(ref: AcceptedRef['ref'], attempt: SaveAttempt): Promise<void> {
    const { signal, isCurrent, status, ownsInput, removalOutcome } = attempt;
    const started = now();
    while (isCurrent()) {
      const result = await withCandidate(async () => {
        if (!isCurrent()) return;
        const reply = await readSaveState(ref);
        if (!isCurrent()) return;
        if (reply.state !== 'saved') return { reply };
        if (
          reply.resultId !== ref.resultId ||
          !Number.isFinite(reply.savedAt) ||
          Math.abs(reply.savedAt) > 8.64e15 ||
          !ownsInput()
        ) {
          status(retryOnly);
          return;
        }
        // Wrap the removal promise so the next row may poll before oncomplete.
        return applyCandidate(reply, attempt);
      });
      if (!result || !isCurrent()) return;
      if ('removal' in result) {
        if (result.removal) {
          const outcome = await result.removal;
          if (isCurrent()) removalOutcome(outcome);
        }
        return;
      }
      const { reply } = result;
      if (reply.state === 'superseded') {
        markSuperseded(attempt);
        return;
      }
      if (reply.state === 'unknown') {
        status(retryOnly);
        return;
      }
      if (reply.state === 'failed' || reply.sync !== 'ok' || now() - started >= 20_000) {
        status({ state: 'retry' });
        return;
      }
      await waitForPoll(signal);
    }
  };
}

function markSuperseded({ isCurrent, settled, status }: SaveAttempt) {
  if (!isCurrent()) return;
  settled();
  status({ state: 'superseded' });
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
