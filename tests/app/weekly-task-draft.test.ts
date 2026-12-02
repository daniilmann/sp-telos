import { expect, it, vi } from 'vitest';
import { createWeeklyTaskDraft } from '../../src/app/weekly-task-draft';
import {
  createDraftStore,
  type WeeklyDraftProbe,
  type WeeklyDraftStore,
} from '../../src/platform/draft-store';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';
import { createDeferred } from '../fakes/fake-facade';

// The pinned API package predates the weekly writer. These are the fork DTO slices for plan.
type WeeklyWeek = {
  readonly startUtc: number;
  readonly endUtc: number;
  readonly endDate: string;
  readonly zone: string;
};
type PlanIntent = {
  readonly version: 1;
  readonly taskId: string;
  readonly requestId: string;
  readonly expectedToken: string;
  readonly kind: 'plan';
  readonly week: WeeklyWeek;
};
type AcceptedRef = {
  readonly state: 'accepted';
  readonly ref: { readonly opId: string; readonly resultId: string };
};
type WeeklySaveCandidate = {
  readonly state: 'saved';
  readonly sync: 'ok' | 'error' | 'offline';
  readonly savedAt: number;
  readonly resultId: string;
};
type WeeklyTaskSaveState =
  | WeeklySaveCandidate
  | Readonly<{
      sync: WeeklySaveCandidate['sync'];
      state: 'pending' | 'failed' | 'unknown' | 'superseded';
    }>;
type WeeklySaveAttempt = {
  signal: AbortSignal;
  isCurrent: () => boolean;
  prepare: (signal: AbortSignal) => Promise<WeeklyDraftProbe | null>;
  applySaved: (confirmed: WeeklySaveCandidate) => undefined;
};
type WeeklyDraftSaveMethod = {
  applyWeeklyTaskSave: (
    candidate: WeeklySaveCandidate,
    attempt: WeeklySaveAttempt,
  ) => Promise<
    | { state: 'saved'; draft: 'absent' | 'deleteQueued' }
    | { state: 'superseded' }
    | {
        state: 'unknown';
        reason:
          | 'proof'
          | 'inactive'
          | 'draftChanged'
          | 'storage'
          | 'timeout'
          | 'barrierUnavailable';
      }
  >;
};
type PlanRequest = { readonly mode: 'submit' | 'reconcile'; readonly intent: PlanIntent };
type PlanReply = AcceptedRef | { readonly state: 'unknown' };
type PlanRow = {
  readonly taskId: string;
  readonly source: 'active';
  readonly state: 'backlog';
  readonly lifecycleToken: string;
  readonly writeAvailability: { readonly available: true };
  readonly availableActions: readonly ['plan'];
};
type PlanDependencies = WeeklyDraftSaveMethod & {
  drafts: WeeklyDraftStore;
  sendIntent: (request: PlanRequest) => Promise<PlanReply>;
  readSaveState: (ref: AcceptedRef['ref']) => Promise<WeeklyTaskSaveState>;
  onStatus: (status: { readonly state: string }) => void;
};
type PlanModel = { plan: (row: PlanRow, week: WeeklyWeek) => Promise<void> };

const createDraft: (deps: PlanDependencies) => PlanModel = createWeeklyTaskDraft;

it('plans the shown week from one click and applies the saved status inside the host callback', async () => {
  const row: PlanRow = {
    taskId: 'task-prepare-agenda',
    source: 'active',
    state: 'backlog',
    lifecycleToken: 'agenda-lifecycle',
    writeAvailability: { available: true },
    availableActions: ['plan'],
  };
  const week: WeeklyWeek = {
    startUtc: Date.parse('2026-11-29T21:00:00Z'),
    endUtc: Date.parse('2026-12-06T21:00:00Z'),
    endDate: '2026-12-06',
    zone: 'Europe/Moscow',
  };
  const accepted: AcceptedRef = {
    state: 'accepted',
    ref: { opId: 'agenda-op', resultId: 'agenda-result' },
  };
  const candidate: WeeklySaveCandidate = {
    state: 'saved',
    sync: 'ok',
    resultId: accepted.ref.resultId,
    savedAt: week.startUtc + 60_000,
  };
  const key = `weekly:${row.taskId}`;
  const db = createFakeDraftDatabase();
  const drafts = createDraftStore(db.factory);
  const prepareWeeklyRemoval = vi.spyOn(drafts, 'prepareWeeklyRemoval');
  const firstReply = createDeferred();
  let submitted: PlanIntent | undefined;
  const sendIntent = vi.fn<PlanDependencies['sendIntent']>(async ({ mode, intent }) => {
    if (mode === 'submit') {
      submitted = structuredClone(intent);
      await firstReply.promise;
      return { state: 'unknown' };
    }
    expect(intent).toEqual(submitted);
    return accepted;
  });
  const readSaveState = vi.fn<PlanDependencies['readSaveState']>().mockResolvedValue(candidate);
  const hostReply = createDeferred();
  const applyWeeklyTaskSave = vi.fn<WeeklyDraftSaveMethod['applyWeeklyTaskSave']>(async () => {
    await hostReply.promise;
    return { state: 'saved', draft: 'deleteQueued' };
  });
  const onStatus = vi.fn<PlanDependencies['onStatus']>();
  const savedStatuses = () => onStatus.mock.calls.filter(([status]) => status.state === 'saved');
  const model = createDraft({ drafts, sendIntent, readSaveState, applyWeeklyTaskSave, onStatus });

  const planning = model.plan(row, week);

  await vi.waitFor(() => {
    expect(db.mutations[0]?.pendingKeys).toEqual([key]);
  });
  expect(sendIntent).not.toHaveBeenCalled();
  db.mutations[0]!.succeedRequest();
  db.mutations[0]!.complete();
  await vi.waitFor(() => {
    expect(sendIntent).toHaveBeenCalledTimes(1);
  });
  const { intent } = structuredClone(sendIntent.mock.calls[0]![0]);
  expect(intent).toEqual({
    version: 1,
    kind: 'plan',
    taskId: row.taskId,
    expectedToken: row.lifecycleToken,
    requestId: expect.any(String),
    week,
  });
  expect(intent.requestId).not.toHaveLength(0);
  const { value: ownedDraft, failed } = await drafts.read(key);
  expect(failed).toBe(false);
  expect(ownedDraft?.fields.intent).toEqual(intent);

  firstReply.resolve();
  await vi.waitFor(() => {
    expect(applyWeeklyTaskSave).toHaveBeenCalledTimes(1);
  });
  expect(sendIntent.mock.calls).toEqual([
    [{ mode: 'submit', intent }],
    [{ mode: 'reconcile', intent }],
  ]);
  expect(readSaveState).toHaveBeenCalledExactlyOnceWith(accepted.ref);
  await expect(drafts.read(key)).resolves.toEqual({ value: ownedDraft, failed: false });
  const [presentedCandidate, attempt] = applyWeeklyTaskSave.mock.calls[0]!;
  expect(presentedCandidate).toEqual(candidate);
  expect(savedStatuses()).toEqual([]);

  const guard = new AbortController();
  expect(attempt.signal.aborted).toBe(false);
  expect(attempt.isCurrent()).toBe(true);
  const probe = await attempt.prepare(guard.signal);
  expect(prepareWeeklyRemoval).toHaveBeenCalledExactlyOnceWith(
    key,
    ownedDraft,
    expect.any(Function),
    guard.signal,
  );
  expect(probe).not.toBeNull();
  expect(savedStatuses()).toEqual([]);

  const applied = await new Promise<boolean>((resolve, reject) => {
    probe!(
      guard.signal,
      (draft) => {
        try {
          expect(draft.kind).toBe('matched');
          if (draft.kind === 'matched' && draft.enqueueDelete()) {
            attempt.applySaved(presentedCandidate);
            guard.abort();
            resolve(savedStatuses().length === 1);
          } else reject(new Error('The owned weekly draft was not queued for deletion'));
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      },
      () => {
        reject(new Error('The weekly draft probe failed'));
      },
    );
  });
  expect(applied).toBe(true);
  expect(savedStatuses()).toEqual([
    [expect.objectContaining({ state: 'saved', savedAt: candidate.savedAt })],
  ]);
  await expect(drafts.read(key)).resolves.toEqual({ value: ownedDraft, failed: false });

  hostReply.resolve();
  expect(db.mutations[1]?.pendingKeys).toEqual([key]);
  db.mutations[1]!.succeedRequest();
  db.mutations[1]!.complete();
  await planning;
  expect(savedStatuses()).toHaveLength(1);
  await expect(drafts.read(key)).resolves.toEqual({ value: undefined, failed: false });
});
