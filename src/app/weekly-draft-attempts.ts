type Status =
  | {
      readonly state: 'unknown';
      readonly draftError?: true;
      readonly checking?: true;
      readonly retryOnly?: true;
    }
  | { readonly state: 'pending' | 'retry' | 'superseded' | 'changed' | 'waiting' | 'rejected' }
  | { readonly state: 'saved'; readonly savedAt: number };

export type WeeklyDraftStatus = {
  readonly taskId: string;
  readonly removalFailed?: true;
} & Status;

export interface Attempt {
  readonly taskId: string;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly status: (value: Status) => void;
}

type Work = (attempt: Attempt) => Promise<void>;

interface ActiveAttempt {
  readonly controller: AbortController;
  status: Status;
  next?: {
    readonly work: Work;
    readonly finish: (result?: Promise<void>) => void;
  };
}

export function offersPlan(status: Status | undefined, hasDraft: boolean): boolean {
  switch (status?.state) {
    case undefined:
      return !hasDraft;
    case 'waiting':
    case 'changed':
    case 'rejected':
    case 'saved':
    case 'superseded':
      return true;
    case 'unknown':
      return !status.checking && !status.draftError && !status.retryOnly;
    default:
      return false;
  }
}

export function createWeeklyDraftAttempts(onStatus: (status: WeeklyDraftStatus) => void) {
  const active = new Map<string, ActiveAttempt>();
  const failedRemovals = new Set<string>();

  function publish(taskId: string, status: Status): void {
    const attempt = active.get(taskId);
    if (attempt) attempt.status = status;
    onStatus({ taskId, ...status, ...(failedRemovals.has(taskId) && { removalFailed: true }) });
  }

  function removalWarning(taskId: string, failed: boolean): void {
    const changed = failed ? !failedRemovals.has(taskId) : failedRemovals.delete(taskId);
    if (failed) failedRemovals.add(taskId);
    const attempt = active.get(taskId);
    if (changed && attempt) publish(taskId, attempt.status);
  }

  async function run(taskId: string, work: Work, explicitPlan = false): Promise<void> {
    const previous = active.get(taskId);
    if (previous) {
      if (explicitPlan && !previous.next && offersPlan(previous.status, false)) {
        await new Promise<void>((finish) => {
          previous.next = { work, finish };
        });
      }
      return;
    }

    const controller = new AbortController();
    const attempt: ActiveAttempt = { controller, status: { state: 'pending' } };
    active.set(taskId, attempt);
    const isCurrent = () => active.get(taskId) === attempt;
    const status = (value: Status) => {
      if (isCurrent()) publish(taskId, value);
    };

    try {
      status(attempt.status);
      await work({ taskId, signal: controller.signal, isCurrent, status });
    } finally {
      controller.abort();
      if (isCurrent()) {
        active.delete(taskId);
        // Start after the outgoing attempt has delivered its own removal outcome.
        if (attempt.next) attempt.next.finish(run(taskId, attempt.next.work));
      }
    }
  }

  function suspend(): void {
    const suspended = [...active.values()];
    active.clear();
    for (const attempt of suspended) {
      attempt.next?.finish();
      attempt.controller.abort();
    }
  }

  return { publish, run, suspend, removalWarning };
}
