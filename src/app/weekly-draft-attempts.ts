type Status =
  | {
      readonly state: 'unknown';
      readonly draftError?: true;
      readonly checking?: true;
      readonly retryOnly?: true;
    }
  | {
      readonly state:
        | 'pending'
        | 'retry'
        | 'superseded'
        | 'changed'
        | 'waiting'
        | 'rejected'
        | 'settled';
    }
  | {
      readonly state: 'saved';
      readonly savedAt: number;
      readonly priorityToken?: string;
      readonly returnAssignmentId?: string;
    };

export type WeeklyDraftStatus = {
  readonly taskId: string;
  readonly removalFailed?: true;
  readonly removalRetryAvailable?: true;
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

export function offersWeeklyAction(status: Status | undefined, hasDraft: boolean): boolean {
  switch (status?.state) {
    case undefined:
      return !hasDraft;
    case 'waiting':
    case 'changed':
    case 'rejected':
    case 'saved':
    case 'superseded':
    case 'settled':
      return true;
    case 'unknown':
      return !status.checking && !status.draftError && !status.retryOnly;
    default:
      return false;
  }
}

export function createWeeklyDraftAttempts(onStatus: (status: WeeklyDraftStatus) => void) {
  const active = new Map<string, ActiveAttempt>();
  const failedRemovals = new Map<string, Status | undefined>();
  const saved = new Set<string>();

  function publish(taskId: string, status: Status): void {
    const attempt = active.get(taskId);
    if (attempt) attempt.status = status;
    if (status.state === 'saved') saved.add(taskId);
    else saved.delete(taskId);
    const removalFailed = failedRemovals.has(taskId);
    if (removalFailed) failedRemovals.set(taskId, status);
    onStatus({
      taskId,
      ...status,
      ...(removalFailed && {
        removalFailed: true,
        ...(!attempt && { removalRetryAvailable: true }),
      }),
    });
  }

  function removalWarning(taskId: string, failed: boolean): void {
    if (failed === failedRemovals.has(taskId)) return;
    const status = active.get(taskId)?.status ?? failedRemovals.get(taskId);
    if (failed) failedRemovals.set(taskId, status);
    else failedRemovals.delete(taskId);
    if (status) publish(taskId, status);
  }

  async function run(taskId: string, work: Work, explicitAction = false): Promise<void> {
    const previous = active.get(taskId);
    if (previous) {
      if (explicitAction && !previous.next && offersWeeklyAction(previous.status, false)) {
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
        else if (failedRemovals.has(taskId)) publish(taskId, attempt.status);
      }
    }
  }

  function suspend(): void {
    const suspended = [...active.values()];
    active.clear();
    failedRemovals.clear();
    saved.clear();
    for (const attempt of suspended) {
      attempt.next?.finish();
      attempt.controller.abort();
    }
  }

  return {
    publish,
    run,
    suspend,
    removalWarning,
    inputChanged(taskId: string) {
      if (saved.has(taskId)) publish(taskId, { state: 'settled' });
    },
  };
}
