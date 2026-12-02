import {
  isValidElement,
  toChildArray,
  type ComponentChildren,
  type FunctionComponent,
  type VNode,
} from 'preact';
import { expect, it, vi } from 'vitest';
import { createWeeklyTaskDraft, type WeeklyDraftStatus } from '../../src/app/weekly-task-draft';
import {
  createWeeklyTaskOverview,
  type OverviewWeek,
  type WeeklyOverviewRead,
  type WeeklyTaskOverviewView,
} from '../../src/app/weekly-task-overview';
import { EMPTY_STATE } from '../../src/core/plan';
import { createDraftStore } from '../../src/platform/draft-store';
import type {
  AcceptedRef,
  WeeklyActionRow,
  WeeklyDraftSaveMethod,
  WeeklyIntentReply,
  WeeklyIntentRequest,
  WeeklyPlanIntent,
  WeeklySaveCandidate,
  WeeklyTaskSaveState,
} from '../../src/platform/weekly-task-api';
import { WeeklyTaskOverview } from '../../src/ui/weekly/WeeklyTaskOverview';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';
import { createDeferred } from '../fakes/fake-facade';

const row = {
  taskId: 'agenda',
  source: 'active',
  state: 'backlog',
  lifecycleToken: 'lifecycle',
  writeAvailability: { available: true },
  availableActions: ['plan'],
} as const;
const week = {
  startUtc: Date.parse('2026-11-29T21:00:00Z'),
  endUtc: Date.parse('2026-12-06T21:00:00Z'),
  endDate: '2026-12-06',
  zone: 'Europe/Moscow',
};
const confirmedWeek = { ...week, timeStatus: 'confirmed' } as const;
const nextWeek = {
  ...confirmedWeek,
  startUtc: week.endUtc,
  endUtc: Date.parse('2026-12-13T21:00:00Z'),
  endDate: '2026-12-13',
};
const returnedRow = { ...row, lifecycleToken: 'returned-to-backlog' };
const key = `weekly:${row.taskId}`;
const accepted = { state: 'accepted', ref: { opId: 'op', resultId: 'result' } } as const;
const candidate: WeeklySaveCandidate = {
  state: 'saved',
  resultId: accepted.ref.resultId,
  savedAt: week.startUtc + 60_000,
  sync: 'ok',
};

type SendIntent = (request: WeeklyIntentRequest<WeeklyPlanIntent>) => Promise<WeeklyIntentReply>;
type DraftModel = ReturnType<typeof createWeeklyTaskDraft> & {
  overviewChanged?: () => Promise<void>;
};

const planLabel = 'В план на эту неделю';
const retryLabel = 'Повторить';
const unknown = { state: 'unknown' } as const;
const offline = { state: 'pending', sync: 'offline' } as const;

interface ElementProps {
  readonly children?: ComponentChildren;
  readonly onClick?: () => void;
}

function* elements(tree: ComponentChildren): Generator<VNode<ElementProps>> {
  for (const child of toChildArray(tree)) {
    if (!isValidElement(child)) continue;
    const node = child as VNode<ElementProps>;
    if (typeof node.type === 'function') {
      yield* elements((node.type as FunctionComponent<ElementProps>)(node.props));
    } else {
      yield node;
      yield* elements(node.props.children);
    }
  }
}

const applyCandidate: WeeklyDraftSaveMethod['applyWeeklyTaskSave'] = async (polled, attempt) => {
  expect(polled).toEqual(candidate);
  const guard = new AbortController();
  const probe = await attempt.prepare(guard.signal);
  return new Promise((resolve, reject) => {
    probe!(
      guard.signal,
      (draft) => {
        if (draft.kind !== 'matched' || !draft.enqueueDelete()) {
          reject(new Error('Expected the original draft and its queued removal.'));
        } else {
          attempt.applySaved(polled);
          guard.abort();
          resolve({ state: 'saved', draft: 'deleteQueued' });
        }
        return undefined;
      },
      () => {
        reject(new Error('Draft inspection failed.'));
        return undefined;
      },
    );
  });
};

function openOverview(db = createFakeDraftDatabase()) {
  const drafts = createDraftStore(db.factory);
  const claim = vi.spyOn(drafts, 'claimWeekly');
  const sendIntent = vi.fn<SendIntent>().mockResolvedValue(accepted);
  const readSaveState = vi
    .fn<(ref: AcceptedRef['ref']) => Promise<WeeklyTaskSaveState>>()
    .mockResolvedValue(offline);
  const weeklyStatuses = new Map<string, { status: WeeklyDraftStatus }>();
  let view: WeeklyTaskOverviewView | undefined;
  let action: Promise<void> | undefined;
  const notifications: Promise<void>[] = [];

  function currentPlan(taskId: string) {
    if (!view?.week || view.readError || view.readOnlyReason) return;
    const current = view.groups.backlog.find(({ id, stale }) => id === taskId && !stale);
    if (current?.actionRow) return { row: current.actionRow, week: view.week };
  }

  const onStatus = vi.fn((status: WeeklyDraftStatus) => {
    weeklyStatuses.set(status.taskId, { status });
  });
  const model: DraftModel = createWeeklyTaskDraft({
    drafts,
    currentPlan,
    sendIntent,
    onStatus,
    readSaveState,
    applyWeeklyTaskSave: applyCandidate,
  });
  const readOverview = vi.fn<() => Promise<WeeklyOverviewRead>>();
  const overview = createWeeklyTaskOverview({
    drafts,
    readOverview,
    readLinks: () => Promise.resolve({ state: EMPTY_STATE, references: {} }),
    publish(fresh) {
      view = fresh;
      // The absent notification leaves the real sender untouched on the RED baseline.
      const notification = model.overviewChanged?.();
      if (notification) notifications.push(notification);
    },
  });

  function publish(target: WeeklyActionRow = row, timestamp: OverviewWeek = confirmedWeek) {
    const confirmed = timestamp.timeStatus === 'confirmed';
    readOverview.mockResolvedValue({
      kind: 'weekly',
      week: timestamp,
      active: {
        complete: true,
        tasks: [
          {
            id: target.taskId,
            title: 'Повестка',
            state: target.state,
            ...(confirmed && { actionRow: target }),
            ...(target === returnedRow && {
              lastReturn: { assignmentId: 'original-assignment', endDate: week.endDate },
            }),
          },
        ],
      },
      archive: { complete: true, tasks: [] },
      ...(!confirmed && { readOnlyReason: 'Ожидается подтверждение недели.' }),
    });
    return overview.refresh();
  }

  function button(label: string) {
    const tree = WeeklyTaskOverview({
      view,
      weeklyStatuses,
      openTask: vi.fn(),
      openSource: vi.fn(),
      planWeekly(taskId) {
        const target = currentPlan(taskId);
        if (target) action = model.plan(target.row, target.week);
      },
      retryWeekly(taskId) {
        action = model.retry(taskId);
      },
    });
    return [...elements(tree)].find(
      ({ type, props }) => type === 'button' && props.children === label,
    )?.props.onClick;
  }

  function press(handler: () => void) {
    action = undefined;
    handler();
    expect(action).toBeInstanceOf(Promise);
    return action!;
  }

  async function mutation(index: number) {
    await vi.waitFor(() => {
      expect(db.mutations[index]?.pendingKeys).toEqual([key]);
    });
    return db.mutations[index]!;
  }

  async function commit(index: number) {
    const transaction = await mutation(index);
    transaction.succeedRequest();
    transaction.complete();
  }

  return {
    db,
    drafts,
    model,
    claim,
    sendIntent,
    readSaveState,
    onStatus,
    publish,
    button,
    press,
    mutation,
    commit,
    view: () => view,
    settle: () => Promise.all(notifications.splice(0)),
  };
}

async function beginUncertainPlan(f: ReturnType<typeof openOverview>) {
  await f.publish();
  const planning = f.press(f.button(planLabel)!);
  const write = await f.mutation(0);
  await f.publish(row, { ...confirmedWeek, timeStatus: 'crossesWeekBoundary' });
  write.succeedRequest();
  expect(f.sendIntent).not.toHaveBeenCalled();
  return { planning, write };
}

async function waitWithDraft(f: ReturnType<typeof openOverview>) {
  const { planning, write } = await beginUncertainPlan(f);
  write.complete();
  await planning;
  await f.settle();
  expect(f.sendIntent).not.toHaveBeenCalled();
  expect(f.onStatus).toHaveBeenLastCalledWith({ taskId: row.taskId, state: 'waiting' });
  const stored = (await f.drafts.read(key)).value;
  expect(stored?.fields.intent).toMatchObject({
    kind: 'plan',
    taskId: row.taskId,
    week,
    expectedToken: row.lifecycleToken,
  });
  return stored!;
}

it('offers a new plan from the open Backlog after saved and superseded outcomes', async () => {
  for (const outcome of [candidate, { state: 'superseded', sync: 'ok' }] as const) {
    const f = openOverview();
    f.readSaveState.mockResolvedValueOnce(outcome);
    await f.publish();
    const initial = f.press(f.button(planLabel)!);
    await f.commit(0);
    await f.publish({ ...row, state: 'planned', availableActions: [] });
    expect(f.view()?.groups.planned).toMatchObject([{ id: row.taskId }]);
    const outcomeStatus = {
      taskId: row.taskId,
      state: outcome.state,
      ...(outcome.state === 'saved' && { savedAt: outcome.savedAt }),
    };
    if (outcome.state === 'saved') await f.commit(1);
    await initial;
    expect(f.onStatus).toHaveBeenLastCalledWith(outcomeStatus);
    expect(f.readSaveState).toHaveBeenCalledExactlyOnceWith(accepted.ref);
    const original = f.sendIntent.mock.calls[0]![0].intent;

    await f.publish(returnedRow, nextWeek);
    await f.settle();
    expect(f.view()?.groups.backlog).toMatchObject([
      { id: row.taskId, actionRow: returnedRow, lastReturn: { endDate: week.endDate } },
    ]);
    expect(f.sendIntent).toHaveBeenCalledTimes(1);
    const freshPlan = f.button(planLabel);
    expect.soft(freshPlan, `available Backlog plan after ${outcome.state}`).toBeTypeOf('function');
    if (!freshPlan) continue;

    const nextAccepted = {
      state: 'accepted',
      ref: { opId: 'next-op', resultId: 'next-result' },
    } as const;
    f.sendIntent.mockResolvedValueOnce(nextAccepted);
    const next = f.press(freshPlan);
    await f.commit(outcome.state === 'saved' ? 2 : 1);
    await next;
    const newIntent = f.sendIntent.mock.calls[1]![0].intent;
    expect(newIntent.requestId).toMatch(/\S/);
    expect(newIntent.requestId).not.toBe(original.requestId);
    expect(newIntent.expectedToken).toBe(returnedRow.lifecycleToken);
    expect(newIntent.week.startUtc).toBe(nextWeek.startUtc);
    expect(f.sendIntent.mock.calls).toEqual([
      [{ mode: 'submit', intent: original }],
      [{ mode: 'submit', intent: newIntent }],
    ]);
    expect(f.readSaveState.mock.calls).toEqual([[accepted.ref], [nextAccepted.ref]]);
    expect(f.onStatus.mock.calls.filter(([status]) => status.state === outcome.state)).toEqual([
      [outcomeStatus],
    ]);
    expect(f.onStatus).toHaveBeenLastCalledWith({ taskId: row.taskId, state: 'retry' });
  }
});

it('offers a separate fresh plan after cold reconciliation returns unknown', async () => {
  const initial = openOverview();
  const stored = await waitWithDraft(initial);
  initial.model.close();
  initial.db.restart();
  const f = openOverview(initial.db);
  await f.publish();
  await f.settle();
  expect(f.sendIntent).not.toHaveBeenCalled();
  expect(f.button(planLabel)).toBeUndefined();

  const reply = createDeferred();
  f.sendIntent.mockImplementationOnce(async () => {
    await reply.promise;
    return unknown;
  });
  const reconcile = f.press(f.button(retryLabel)!);
  try {
    await vi.waitFor(() => {
      expect(f.sendIntent).toHaveBeenCalledExactlyOnceWith({
        mode: 'reconcile',
        intent: stored.fields.intent,
      });
    });
    expect(f.button(planLabel)).toBeUndefined();
  } finally {
    reply.resolve();
    await reconcile;
  }
  await f.publish(row, { ...confirmedWeek, timeStatus: 'crossesWeekBoundary' });
  await f.settle();
  expect(f.button(planLabel)).toBeUndefined();
  await f.publish();
  await f.settle();
  expect(f.onStatus).toHaveBeenLastCalledWith({ taskId: row.taskId, state: 'unknown' });
  expect(f.sendIntent).toHaveBeenCalledTimes(1);
  expect(f.claim).not.toHaveBeenCalled();
  expect(f.db.mutations).toHaveLength(1);
  expect((await f.drafts.read(key)).value).toEqual(stored);
  expect(f.button(retryLabel)).toBeTypeOf('function');

  const freshPlan = f.button(planLabel);
  expect(freshPlan, 'fresh plan alongside retry of the old request').toBeTypeOf('function');
  const planning = f.press(freshPlan!);
  const write = await f.mutation(1);
  write.succeedRequest();
  expect(f.sendIntent).toHaveBeenCalledTimes(1);
  write.complete();
  await planning;
  const newIntent = f.sendIntent.mock.calls[1]![0].intent;
  const replacement = (await f.drafts.read(key)).value;
  expect(newIntent).toMatchObject({ taskId: row.taskId, expectedToken: row.lifecycleToken, week });
  expect(newIntent.requestId).toMatch(/\S/);
  expect(stored.fields.intent).not.toMatchObject({ requestId: newIntent.requestId });
  expect(replacement?.fields.intent).toEqual(newIntent);
  expect(f.claim).toHaveBeenCalledExactlyOnceWith(key, replacement, stored);
  expect(f.sendIntent.mock.calls).toEqual([
    [{ mode: 'reconcile', intent: stored.fields.intent }],
    [{ mode: 'submit', intent: newIntent }],
  ]);
});

it('retries the delivered request after reopening without a fresh choice', async () => {
  const initial = openOverview();
  initial.sendIntent.mockResolvedValue(unknown);
  await initial.publish();
  const planning = initial.press(initial.button(planLabel)!);
  await initial.commit(0);
  await planning;
  const original = initial.sendIntent.mock.calls[0]![0].intent;
  const stored = (await initial.drafts.read(key)).value;
  expect(initial.sendIntent.mock.calls).toEqual([
    [{ mode: 'submit', intent: original }],
    [{ mode: 'reconcile', intent: original }],
  ]);
  initial.model.close();
  initial.db.restart();

  const f = openOverview(initial.db);
  f.sendIntent.mockResolvedValue(unknown);
  await f.publish();
  await f.settle();
  expect(f.sendIntent).not.toHaveBeenCalled();
  await f.press(f.button(retryLabel)!);
  await f.publish();
  await f.settle();
  await f.press(f.button(retryLabel)!);

  expect(f.sendIntent.mock.calls).toEqual([
    [{ mode: 'reconcile', intent: original }],
    [{ mode: 'reconcile', intent: original }],
  ]);
  expect(f.claim).not.toHaveBeenCalled();
  expect(f.db.mutations).toHaveLength(1);
  expect((await f.drafts.read(key)).value).toEqual(stored);
});
