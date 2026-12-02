import type { Task } from '@super-productivity/plugin-api';
import type {
  OverviewTaskProperties,
  OverviewWeek,
  WeeklyOverviewRead,
} from '../app/weekly-task-overview';

type TaskReader = Pick<typeof PluginAPI, 'getTasks' | 'getArchivedTasks'>;

// Read fields from packages/plugin-api/src/weekly-task-types.ts in the fork.
// The pinned API package predates this method. Tokens and write capabilities stay at the host.
interface WeeklyTaskOverview {
  readonly version: number;
  readonly week: Omit<OverviewWeek, 'timeStatus'>;
  readonly timeStatus: OverviewWeek['timeStatus'];
  readonly completeness: Readonly<Record<'active' | 'young' | 'old', boolean>>;
  readonly rows: readonly {
    readonly taskId: string;
    readonly source: 'active' | 'archive';
    readonly state: 'backlog' | 'planned' | 'closed' | 'cancelled';
    readonly deadlineDay: string | null;
    readonly deadlineWithTime: number | null;
    readonly priority: 1 | 2 | 3 | null;
    readonly cancellation: { readonly transitionId: string; readonly reason: string } | null;
    readonly lastReturn: {
      readonly assignmentId: string;
      readonly endDate: string;
      readonly certainty: 'confirmed' | 'provisional';
      readonly reason?: string;
    } | null;
    readonly lastAdjustment: { readonly transitionId: string; readonly reason: string } | null;
  }[];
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

function weeklyTask(row: WeeklyTaskOverview['rows'][number]) {
  return {
    id: row.taskId,
    state: row.state,
    priority: row.priority,
    ...(row.deadlineDay !== null && { deadline: row.deadlineDay }),
    ...(row.deadlineWithTime !== null && { deadlineAt: row.deadlineWithTime }),
    ...(row.cancellation && { cancellation: row.cancellation }),
    ...(row.lastReturn && { lastReturn: row.lastReturn }),
    ...(row.lastAdjustment && { lastAdjustment: row.lastAdjustment }),
  };
}

function adaptOverview(overview: WeeklyTaskOverview): WeeklyOverviewRead {
  if (overview.version !== 1) throw new Error('Unsupported weekly task overview');
  const { active, young, old } = overview.completeness;
  return {
    kind: 'weekly',
    week: { ...overview.week, timeStatus: overview.timeStatus },
    active: {
      complete: active,
      tasks: overview.rows.filter(({ source }) => source === 'active').map(weeklyTask),
    },
    archive: {
      complete: young && old,
      tasks: overview.rows.filter(({ source }) => source === 'archive').map(weeklyTask),
    },
    readOnlyReason: 'Недельный обзор доступен только для чтения.',
  };
}

export function bindWeeklyTaskReader(api: TaskReader): () => Promise<WeeklyOverviewRead> {
  if ('getWeeklyTaskOverview' in api && typeof api.getWeeklyTaskOverview === 'function') {
    const read = (api.getWeeklyTaskOverview as () => Promise<WeeklyTaskOverview>).bind(api);
    return async () => adaptOverview(await read());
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
