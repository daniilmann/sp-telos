import { expect, it, vi } from 'vitest';
import { createWeeklyTaskDraft } from '../../src/app/weekly-task-draft';
import { weeklyDraftKey } from '../../src/app/weekly-task-input';
import type { WeeklyRestoreTarget } from '../../src/app/weekly-task-command';
import { createDraftStore } from '../../src/platform/draft-store';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';
import { accepted, week } from '../fakes/weekly-plan-overview-fixture';

const archived = {
  row: {
    taskId: 'archived-review',
    source: 'archive',
    state: 'closed',
    lifecycleToken: 'archive-revision',
    writeAvailability: { available: true },
    availableActions: ['reopen'],
  },
  week,
  restoreToken: 'restore.archive-revision.child-revision',
} as const satisfies WeeklyRestoreTarget;

function setup() {
  const db = createFakeDraftDatabase();
  const drafts = createDraftStore(db.factory);
  const key = weeklyDraftKey(archived.row.taskId);
  type Dependencies = Parameters<typeof createWeeklyTaskDraft>[0];
  const sendIntent = vi.fn<Dependencies['sendIntent']>().mockResolvedValue(accepted);
  const onStatus = vi.fn<Dependencies['onStatus']>();
  const model = createWeeklyTaskDraft({
    drafts,
    sendIntent,
    onStatus,
    readSaveState: () => Promise.resolve({ state: 'pending', sync: 'offline' }),
    applyWeeklyTaskSave: () => Promise.resolve({ state: 'unknown', reason: 'proof' }),
  });

  async function commit(index: number) {
    await vi.waitFor(() => {
      expect(db.mutations[index]?.pendingKeys).toEqual([key]);
    });
    db.mutations[index]!.succeedRequest();
    db.mutations[index]!.complete();
  }

  return { model, sendIntent, onStatus, commit, read: () => drafts.read(key) };
}

it.each(['planned', 'backlog'] as const)(
  'submits the published reopen command for an open %s archive row',
  async (state) => {
    const { model, commit, sendIntent, read } = setup();
    const applying = model.select({ ...archived, row: { ...archived.row, state } }, 'reopen');
    // A row that ignores the published action can return without touching storage.
    expect(applying, 'the open archive row starts a restore').toBeInstanceOf(Promise);
    await commit(0);
    await applying;

    const intent = {
      version: 1,
      kind: 'reopen',
      taskId: archived.row.taskId,
      requestId: expect.stringMatching(/\S/u),
      expectedToken: archived.row.lifecycleToken,
      restoreToken: archived.restoreToken,
    };
    expect(sendIntent).toHaveBeenCalledExactlyOnceWith({ mode: 'submit', intent });
    expect((await read()).value?.fields.intent).toEqual(intent);
  },
);

it.each(['ambiguousRestore', 'staleTask'] as const)(
  'keeps the draft after %s and submits only the explicitly selected new preview',
  async (error) => {
    const { model, commit, sendIntent, onStatus, read } = setup();
    sendIntent.mockImplementation(({ mode, intent }) => {
      if (mode === 'reconcile') return Promise.resolve({ state: 'unknown' });
      if (intent.kind === 'reopen' && intent.restoreToken === archived.restoreToken) {
        return Promise.reject(new Error(error));
      }
      return Promise.resolve(accepted);
    });

    const applying = model.select(archived, 'reopen');
    await commit(0);
    const outcome = await applying;
    const previous = sendIntent.mock.calls[0]![0];
    const draft = (await read()).value;
    expect(draft?.fields.intent).toEqual(previous.intent);
    expect.soft(sendIntent).toHaveBeenCalledExactlyOnceWith({
      mode: 'submit',
      intent: previous.intent,
    });
    expect(onStatus).toHaveBeenLastCalledWith({
      taskId: archived.row.taskId,
      state: 'rejected',
    });
    expect(outcome).toBe('rejected');

    const current = { ...archived, restoreToken: 'restore.archive-revision.renamed-child' };
    const reapplying = model.select(current, 'reopen');
    await commit(1);
    await reapplying;

    const request = sendIntent.mock.calls[1]![0];
    expect(sendIntent).toHaveBeenCalledTimes(2);
    expect(request).toEqual({
      mode: 'submit',
      intent: {
        ...previous.intent,
        requestId: expect.stringMatching(/\S/u),
        restoreToken: current.restoreToken,
      },
    });
    expect(request.intent.requestId).not.toBe(previous.intent.requestId);
    expect((await read()).value?.fields.intent).toEqual(request.intent);
  },
);
