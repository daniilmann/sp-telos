import { expect, it, vi } from 'vitest';
import { createWeeklyTaskDraft } from '../../src/app/weekly-task-draft';
import type { WeeklyOverviewRead } from '../../src/app/weekly-task-overview';
import { weeklyDraftKey } from '../../src/app/weekly-task-input';
import { createDraftStore } from '../../src/platform/draft-store';
import { bindWeeklyTaskReader } from '../../src/platform/weekly-tasks';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';
import { accepted, week } from '../fakes/weekly-plan-overview-fixture';

const taskId = 'archived-review';
const lifecycleToken = 'archived-review-lifecycle';
const restoreToken = 'published-restore-token';
const writeAvailability = { available: true } as const;

it('reads the published restore preview together with the queried archive row', async () => {
  const restorePreview = {
    ok: true,
    value: {
      rootId: taskId,
      token: restoreToken,
      participantIds: [taskId],
      participants: [
        {
          taskId,
          parentId: null,
          state: 'backlog',
          lastReturn: null,
          active: 'set',
          young: 'remove',
          old: 'keep',
        },
      ],
    },
  };
  const hostRow = {
    taskId,
    source: 'archive',
    state: 'closed',
    lifecycleToken,
    priorityToken: 'priority',
    writeAvailability,
    availableActions: ['reopen'],
    deadlineDay: null,
    deadlineWithTime: null,
    priority: null,
    cancellation: null,
    lastReturn: null,
    lastAdjustment: null,
  };
  const getWeeklyTaskOverview = vi.fn((query?: { restoreTaskId: string }) =>
    Promise.resolve({
      version: 1,
      week,
      timeStatus: 'confirmed',
      completeness: { active: true, young: true, old: true },
      writeAvailability,
      rows: [hostRow],
      ...(query?.restoreTaskId === taskId && { restorePreview }),
    }),
  );
  const host = {
    getWeeklyTaskOverview,
    getTasks: () => Promise.resolve([]),
    getArchivedTasks: () => Promise.resolve([]),
  };
  const read: (query?: { restoreTaskId: string }) => Promise<WeeklyOverviewRead> =
    bindWeeklyTaskReader(host, true);

  const queried = await read({ restoreTaskId: taskId });

  expect(getWeeklyTaskOverview).toHaveBeenCalledExactlyOnceWith({ restoreTaskId: taskId });
  expect(queried).toMatchObject({
    kind: 'weekly',
    archive: { tasks: [{ id: taskId, actionRow: hostRow }] },
    restorePreview,
  });
});

it('cold retry reconciles the persisted archive intent once with both original tokens', async () => {
  const db = createFakeDraftDatabase();
  const key = weeklyDraftKey(taskId);
  const intent = {
    version: 1,
    taskId,
    kind: 'reopen',
    requestId: 'original-restore',
    expectedToken: lifecycleToken,
    restoreToken,
  } as const;
  const draft = { fields: { intent }, at: week.startUtc, baseVer: lifecycleToken };
  const write = createDraftStore(db.factory).claimWeekly(key, draft, undefined);
  await vi.waitFor(() => {
    expect(db.mutations[0]?.pendingKeys).toEqual([key]);
  });
  db.mutations[0]!.succeedRequest();
  db.mutations[0]!.complete();
  expect(await write).toBe(true);
  db.restart();

  const drafts = createDraftStore(db.factory);
  const sendIntent = vi.fn(() => Promise.resolve(accepted));
  const readSaveState = vi.fn(() =>
    Promise.resolve({ state: 'pending', sync: 'offline' } as const),
  );
  const model = createWeeklyTaskDraft({
    drafts,
    sendIntent,
    readSaveState,
    applyWeeklyTaskSave: () => Promise.resolve({ state: 'unknown', reason: 'proof' }),
    onStatus: () => undefined,
  });

  await model.retry(taskId);

  expect(sendIntent).toHaveBeenCalledExactlyOnceWith({ mode: 'reconcile', intent });
  expect(readSaveState).toHaveBeenCalledExactlyOnceWith(accepted.ref);
  expect((await drafts.read(key)).value).toEqual(draft);
});
