import type { Task } from '@super-productivity/plugin-api';
import type {
  OverviewTaskProperties,
  OverviewWeek,
  WeeklyOverviewRead,
} from '../app/weekly-task-overview';
import type {
  WeeklyActionRow,
  WeeklyIntentMethods,
  WeeklyOverviewQuery,
  WeeklyRestorePreviewResult,
  WeeklyReturnFact,
  WeeklyWriteAvailability,
} from './weekly-task-api';

type TaskReader = Pick<typeof PluginAPI, 'getTasks' | 'getArchivedTasks'>;

// Read fields from packages/plugin-api/src/weekly-task-types.ts in the fork.
// The pinned API package predates these methods.
interface WeeklyTaskOverview {
  readonly version: number;
  readonly week: Omit<OverviewWeek, 'timeStatus'>;
  readonly timeStatus: OverviewWeek['timeStatus'];
  readonly completeness: Readonly<Record<'active' | 'young' | 'old', boolean>>;
  readonly writeAvailability: WeeklyWriteAvailability;
  readonly restorePreview?: WeeklyRestorePreviewResult;
  readonly rows: readonly (WeeklyActionRow & {
    readonly deadlineDay: string | null;
    readonly deadlineWithTime: number | null;
    readonly priority: 1 | 2 | 3 | null;
    readonly cancellation: { readonly transitionId: string; readonly reason: string } | null;
    readonly lastReturn: WeeklyReturnFact | null;
    readonly lastAdjustment: { readonly transitionId: string; readonly reason: string } | null;
  })[];
}

const readOnlyReason = 'Недельный обзор доступен только для чтения.';

type WeeklyOverviewMethod = {
  getWeeklyTaskOverview(query?: WeeklyOverviewQuery): Promise<WeeklyTaskOverview>;
};

export function bindWeeklyIntentMethods(api: TaskReader): WeeklyIntentMethods | undefined {
  const methods: TaskReader & Partial<WeeklyIntentMethods & WeeklyOverviewMethod> = api;
  const {
    getWeeklyTaskOverview,
    getWeeklyTaskSaveState,
    sendWeeklyTaskIntent,
    applyWeeklyTaskSave,
  } = methods;
  if (
    typeof getWeeklyTaskOverview !== 'function' ||
    typeof getWeeklyTaskSaveState !== 'function' ||
    typeof sendWeeklyTaskIntent !== 'function' ||
    typeof applyWeeklyTaskSave !== 'function'
  )
    return undefined;
  return {
    getWeeklyTaskSaveState: getWeeklyTaskSaveState.bind(api),
    sendWeeklyTaskIntent: sendWeeklyTaskIntent.bind(api),
    applyWeeklyTaskSave: applyWeeklyTaskSave.bind(api),
  };
}

function nativeProperties(task: Task): OverviewTaskProperties {
  const deadline = 'deadlineDay' in task ? task.deadlineDay : undefined;
  const deadlineAt = 'deadlineWithTime' in task ? task.deadlineWithTime : undefined;
  const priority = 'priority' in task ? task.priority : undefined;
  return {
    id: task.id,
    title: task.title,
    ...(typeof deadline === 'string' && { deadline }),
    ...(typeof deadlineAt === 'number' && { deadlineAt }),
    ...((priority === 1 ||
      priority === 2 ||
      priority === 3 ||
      priority === 'low' ||
      priority === 'medium' ||
      priority === 'high') && { priority }),
  };
}

function weeklyTask(row: WeeklyTaskOverview['rows'][number], writable: boolean) {
  return {
    id: row.taskId,
    state: row.state,
    priority: row.priority,
    ...(writable && { actionRow: row }),
    ...(row.deadlineDay !== null && { deadline: row.deadlineDay }),
    ...(row.deadlineWithTime !== null && { deadlineAt: row.deadlineWithTime }),
    ...(row.cancellation && { cancellation: row.cancellation }),
    ...(row.lastReturn && { lastReturn: row.lastReturn }),
    ...(row.lastAdjustment && { lastAdjustment: row.lastAdjustment }),
  };
}

function adaptOverview(overview: WeeklyTaskOverview, canWrite: boolean): WeeklyOverviewRead {
  if (overview.version !== 1) throw new Error('Unsupported weekly task overview');
  const { active, young, old } = overview.completeness;
  const writable = canWrite && overview.writeAvailability.available;
  return {
    kind: 'weekly',
    week: { ...overview.week, timeStatus: overview.timeStatus },
    active: {
      complete: active,
      tasks: overview.rows
        .filter(({ source }) => source === 'active')
        .map((row) => weeklyTask(row, writable)),
    },
    archive: {
      complete: young && old,
      tasks: overview.rows
        .filter(({ source }) => source === 'archive')
        .map((row) => weeklyTask(row, writable)),
    },
    ...(!writable && { readOnlyReason }),
    ...(overview.restorePreview && { restorePreview: overview.restorePreview }),
  };
}

export function bindWeeklyTaskReader(
  api: TaskReader,
  canWrite = false,
): (query?: WeeklyOverviewQuery) => Promise<WeeklyOverviewRead> {
  if ('getWeeklyTaskOverview' in api && typeof api.getWeeklyTaskOverview === 'function') {
    const read = (api.getWeeklyTaskOverview as WeeklyOverviewMethod['getWeeklyTaskOverview']).bind(
      api,
    );
    return async (query) => adaptOverview(await (query ? read(query) : read()), canWrite);
  }

  return async () => {
    const [active, archived] = await Promise.allSettled([api.getTasks(), api.getArchivedTasks()]);
    return {
      kind: 'legacy',
      active: active.status === 'fulfilled' ? active.value.map(nativeProperties) : [],
      archived: archived.status === 'fulfilled' ? archived.value.map(nativeProperties) : [],
    };
  };
}
