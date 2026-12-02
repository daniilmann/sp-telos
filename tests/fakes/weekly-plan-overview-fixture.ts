import {
  isValidElement,
  toChildArray,
  type ComponentChildren,
  type FunctionComponent,
  type VNode,
} from 'preact';
import { expect, vi } from 'vitest';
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
import { createFakeDraftDatabase } from './fake-draft-database';

export const row = {
  taskId: 'agenda',
  source: 'active',
  state: 'backlog',
  lifecycleToken: 'lifecycle',
  writeAvailability: { available: true },
  availableActions: ['plan'],
} as const;
export const week = {
  startUtc: Date.parse('2026-11-29T21:00:00Z'),
  endUtc: Date.parse('2026-12-06T21:00:00Z'),
  endDate: '2026-12-06',
  zone: 'Europe/Moscow',
};
export const confirmedWeek = { ...week, timeStatus: 'confirmed' } as const;
export const nextWeek = {
  ...confirmedWeek,
  startUtc: week.endUtc,
  endUtc: Date.parse('2026-12-13T21:00:00Z'),
  endDate: '2026-12-13',
};
export const returnedRow = { ...row, lifecycleToken: 'returned-to-backlog' };
export const key = `weekly:${row.taskId}`;
export const accepted = { state: 'accepted', ref: { opId: 'op', resultId: 'result' } } as const;
export const candidate: WeeklySaveCandidate = {
  state: 'saved',
  resultId: accepted.ref.resultId,
  savedAt: week.startUtc + 60_000,
  sync: 'ok',
};

type SendIntent = (request: WeeklyIntentRequest<WeeklyPlanIntent>) => Promise<WeeklyIntentReply>;
type DraftModel = ReturnType<typeof createWeeklyTaskDraft> & {
  overviewChanged?: () => Promise<void>;
};

export const planLabel = 'В план на эту неделю';
export const retryLabel = 'Повторить';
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

export function openOverview(db = createFakeDraftDatabase()) {
  const drafts = createDraftStore(db.factory);
  const onRemoval = vi.fn();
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
    onRemoval,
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
    onRemoval,
    publish,
    button,
    press,
    mutation,
    commit,
    view: () => view,
    settle: () => Promise.all(notifications.splice(0)),
  };
}
