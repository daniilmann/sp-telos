import type { Task } from '@super-productivity/plugin-api';
import type { PlanState } from '../core/plan';
import type { TaskMeta } from '../core/records';
import type { BaseReferences } from '../platform/base-references';
import type { Draft, DraftStore } from '../platform/draft-store';
import type {
  WeeklyActionRow,
  WeeklyState,
  WeeklyTimeStatus,
  WeeklyWeek,
} from '../platform/weekly-task-api';
import { editorRecordAt, recordAt } from './commands';
import { weeklyDraftKey, weeklyDraftPrefix, weeklyReasonFromDraft } from './weekly-task-input';

type TaskIdentity = Readonly<Pick<Task, 'id'> & Partial<Pick<Task, 'title'>>>;
const weeklyStates = [
  'backlog',
  'planned',
  'closed',
  'cancelled',
] as const satisfies readonly WeeklyState[];

const priorities = { low: 1, medium: 2, high: 3 } as const;
type PriorityName = keyof typeof priorities;
type Priority = (typeof priorities)[PriorityName];

interface ReturnFact {
  readonly assignmentId: string;
  readonly endDate: string;
  readonly certainty?: 'confirmed' | 'provisional';
  readonly reason?: string;
}

interface TransitionReason {
  readonly transitionId: string;
  readonly reason: string;
}

export interface OverviewTaskProperties extends TaskIdentity {
  readonly deadline?: string;
  readonly deadlineAt?: number;
  readonly priority?: Priority | PriorityName | null;
}

interface WeeklyTask extends OverviewTaskProperties {
  readonly state: WeeklyState;
  readonly actionRow?: WeeklyActionRow;
  readonly lastReturn?: ReturnFact;
  readonly cancellation?: TransitionReason;
  readonly lastAdjustment?: TransitionReason;
}

export interface OverviewWeek extends WeeklyWeek {
  readonly timeStatus: WeeklyTimeStatus;
}

interface WeeklyTaskSet {
  readonly complete: boolean;
  readonly tasks: readonly WeeklyTask[];
}

export type WeeklyOverviewRead =
  | {
      readonly kind: 'weekly';
      readonly active: WeeklyTaskSet;
      readonly archive: WeeklyTaskSet;
      readonly week?: OverviewWeek;
      readonly readOnlyReason?: string;
    }
  | {
      readonly kind: 'legacy';
      readonly active: readonly OverviewTaskProperties[];
      readonly archived: readonly OverviewTaskProperties[];
    };

interface LinkInputs {
  readonly state: PlanState;
  readonly references: BaseReferences;
}

interface TaskReference {
  readonly key: string;
  readonly title: string;
}

interface TaskLinks {
  readonly sphere?: TaskReference;
  readonly initiative?: TaskReference;
  readonly directKrs?: readonly TaskReference[];
}

interface OverviewRow extends TaskIdentity {
  readonly title: string;
  readonly taskUnavailable?: true;
  readonly archived: boolean;
  readonly deadline?: string;
  readonly deadlineAt?: number;
  readonly priority?: Priority;
  readonly lastReturn?: ReturnFact;
  readonly cancellation?: TransitionReason;
  readonly cancellationUnknown?: true;
  readonly lastAdjustment?: TransitionReason;
  readonly links?: TaskLinks;
  readonly draft?: Draft;
  readonly stale?: true;
  readonly actionRow?: WeeklyActionRow;
}

export interface WeeklyTaskOverviewView {
  readonly groups: Readonly<Record<WeeklyState, readonly OverviewRow[]>>;
  readonly legacyRows?: readonly OverviewRow[];
  readonly week?: OverviewWeek;
  readonly activeComplete?: boolean;
  readonly archiveComplete?: boolean;
  readonly readOnlyReason?: string;
  readonly readError?: string;
  readonly draftError?: string;
  readonly draftsPending?: true;
  readonly detachedReasons?: readonly {
    readonly taskId: string;
    readonly input: NonNullable<ReturnType<typeof weeklyReasonFromDraft>>;
  }[];
}

export function weeklyOverviewRow(view: WeeklyTaskOverviewView | undefined, taskId: string) {
  return (
    view &&
    Object.values(view.groups)
      .flat()
      .find(({ id }) => id === taskId)
  );
}

export function weeklyOverviewTarget(
  view: WeeklyTaskOverviewView | undefined,
  taskId: string,
  shownToken?: string,
) {
  if (!view?.week || view.readError || view.readOnlyReason) return;
  const current = weeklyOverviewRow(view, taskId);
  if (
    current?.actionRow &&
    !current.stale &&
    (shownToken === undefined || current.actionRow.lifecycleToken === shownToken)
  )
    return { row: current.actionRow, week: view.week, draft: current.draft };
}

type OverviewDrafts = Pick<DraftStore, 'list' | 'read'>;

interface OverviewDependencies {
  readonly readOverview: () => Promise<WeeklyOverviewRead>;
  readonly readLinks: () => Promise<LinkInputs>;
  readonly drafts: OverviewDrafts;
  readonly publish: (view: WeeklyTaskOverviewView) => void;
}

const legacyReason = 'Только чтение. Эта версия приложения не поддерживает недельные действия.';
const readError = 'Не удалось обновить недельный обзор.';
const draftError = 'Не удалось прочитать локальные черновики.';

function emptyGroups(): Record<WeeklyState, OverviewRow[]> {
  return { backlog: [], planned: [], closed: [], cancelled: [] };
}

function* uniqueTasks<T extends TaskIdentity>(active: readonly T[], archive: readonly T[]) {
  const seen = new Set<string>();
  for (const [tasks, archived] of [
    [active, false],
    [archive, true],
  ] as const) {
    for (const task of tasks) {
      if (seen.has(task.id)) continue;
      seen.add(task.id);
      yield { task, archived };
    }
  }
}

function taskMetadata(state: PlanState): ReadonlyMap<string, TaskMeta> {
  const byTask = new Map<string, TaskMeta>();
  for (const key of Object.keys(state.entries)) {
    if (!key.startsWith('task-meta:')) continue;
    const meta = editorRecordAt(state, key, 'task-meta');
    if (meta) byTask.set(meta.taskKey, meta);
  }
  return byTask;
}

function reference(key: string, title: string | undefined): TaskReference {
  return { key, title: title ?? 'Недоступно' };
}

function resolveTaskLinks(
  { sphereTagKey, initiativeKey, directKrKeys }: TaskMeta,
  { state, references }: LinkInputs,
): TaskLinks {
  const initiative = initiativeKey && editorRecordAt(state, initiativeKey, 'initiative');
  const initiativeTitle = initiative
    ? references.projects?.[initiative.projectKey]?.title
    : undefined;
  return {
    ...(sphereTagKey !== undefined && {
      sphere: reference(sphereTagKey, references.tags?.[sphereTagKey]?.title),
    }),
    ...(initiativeKey !== undefined && { initiative: reference(initiativeKey, initiativeTitle) }),
    ...(directKrKeys !== undefined && {
      directKrs: directKrKeys.map((key) => {
        const kr = recordAt(state, key);
        return reference(key, kr && 'kind' in kr && kr.kind === 'kr' ? kr.statement : undefined);
      }),
    }),
  };
}

export function projectWeeklyTaskOverview(
  read: WeeklyOverviewRead,
  links: LinkInputs,
): WeeklyTaskOverviewView {
  const groups = emptyGroups();
  const metadata = taskMetadata(links.state);
  const baseRow = (task: OverviewTaskProperties, archived: boolean): OverviewRow => {
    const { id, deadline, deadlineAt, priority: rawPriority } = task;
    const source = `task:${id}`;
    const title = links.references.tasks?.[source]?.title ?? task.title;
    const meta = metadata.get(source);
    const priority = typeof rawPriority === 'string' ? priorities[rawPriority] : rawPriority;
    return {
      id,
      title: title || 'Недоступно',
      ...(!title && { taskUnavailable: true }),
      archived,
      ...(deadline !== undefined && { deadline }),
      ...(deadlineAt !== undefined && { deadlineAt }),
      ...(priority != null && { priority }),
      ...(meta && { links: resolveTaskLinks(meta, links) }),
    };
  };

  if (read.kind === 'legacy') {
    return {
      groups,
      legacyRows: Array.from(uniqueTasks(read.active, read.archived), ({ task, archived }) =>
        baseRow(task, archived),
      ),
      readOnlyReason: legacyReason,
    };
  }

  for (const { task, archived } of uniqueTasks(read.active.tasks, read.archive.tasks)) {
    const { lastReturn, cancellation, lastAdjustment, actionRow } = task;
    groups[task.state].push({
      ...baseRow(task, archived),
      ...(lastReturn && { lastReturn }),
      ...(task.state === 'cancelled' && cancellation && { cancellation }),
      ...(task.state === 'cancelled' && !cancellation && { cancellationUnknown: true }),
      ...(lastAdjustment && { lastAdjustment }),
      ...(actionRow && { actionRow }),
    });
  }
  return {
    groups,
    ...(read.week && { week: read.week }),
    activeComplete: read.active.complete,
    archiveComplete: read.archive.complete,
    ...(read.readOnlyReason !== undefined && { readOnlyReason: read.readOnlyReason }),
  };
}

function draftCandidates(
  view: WeeklyTaskOverviewView,
  previous: WeeklyTaskOverviewView['groups'],
): WeeklyTaskOverviewView['groups'] {
  if (view.activeComplete && view.archiveComplete) return view.groups;

  const groups = emptyGroups();
  const freshIds = new Set(
    Object.values(view.groups)
      .flat()
      .map(({ id }) => id),
  );
  for (const state of weeklyStates) {
    groups[state] = [...view.groups[state]];
    for (const row of previous[state]) {
      const complete = row.archived ? view.archiveComplete : view.activeComplete;
      if (!complete && !freshIds.has(row.id)) {
        groups[state].push({ ...row, stale: true });
      }
    }
  }
  return groups;
}

function withWeeklyDrafts(
  view: WeeklyTaskOverviewView,
  candidates: WeeklyTaskOverviewView['groups'],
  observed: ReadonlyMap<string, Draft>,
): WeeklyTaskOverviewView {
  const groups = emptyGroups();
  const visible = new Set<string>();
  for (const state of weeklyStates) {
    groups[state] = candidates[state].flatMap((row) => {
      const draft = observed.get(row.id);
      visible.add(row.id);
      if (draft) return [{ ...row, draft }];
      return row.stale ? [] : [row];
    });
  }
  const detachedReasons =
    view.activeComplete && view.archiveComplete
      ? [...observed].flatMap(([taskId, draft]) => {
          const input = visible.has(taskId) ? undefined : weeklyReasonFromDraft(draft);
          return input ? [{ taskId, input }] : [];
        })
      : [];
  return { ...view, groups, ...(detachedReasons.length > 0 && { detachedReasons }) };
}

async function observeDraft(
  id: string,
  drafts: OverviewDrafts,
  observed: Map<string, Draft>,
  isCurrent: () => boolean,
): Promise<boolean> {
  if (!isCurrent()) return false;
  try {
    const { value, failed } = await drafts.read(weeklyDraftKey(id));
    if (!isCurrent()) return false;
    if (value) observed.set(id, value);
    else if (!failed) observed.delete(id);
    return failed;
  } catch {
    return true;
  }
}

async function readDrafts(
  view: WeeklyTaskOverviewView,
  candidates: WeeklyTaskOverviewView['groups'],
  drafts: OverviewDrafts,
  observed: Map<string, Draft>,
  isCurrent: () => boolean,
): Promise<boolean> {
  let list: Awaited<ReturnType<OverviewDrafts['list']>>;
  try {
    list = await drafts.list();
  } catch {
    return true;
  }
  if (!isCurrent()) return false;

  const keys = new Set(list.keys);
  if (!list.failed) {
    for (const id of observed.keys()) {
      if (!keys.has(weeklyDraftKey(id))) observed.delete(id);
    }
  }
  const ids = new Set(
    Object.values(candidates)
      .flat()
      .map(({ id }) => id)
      .filter((id) => keys.has(weeklyDraftKey(id))),
  );
  if (view.activeComplete && view.archiveComplete) {
    for (const key of keys) {
      if (!key.startsWith(weeklyDraftPrefix) || key.length === weeklyDraftPrefix.length) continue;
      ids.add(key.slice(weeklyDraftPrefix.length));
    }
  }
  const failures = await Promise.all(
    [...ids].map((id) => observeDraft(id, drafts, observed, isCurrent)),
  );
  return list.failed || failures.includes(true);
}

export function createWeeklyTaskOverview({
  readOverview,
  readLinks,
  drafts,
  publish,
}: OverviewDependencies) {
  let generation = 0;
  let closed = false;
  let displayed: WeeklyTaskOverviewView | undefined;
  let candidates: WeeklyTaskOverviewView['groups'] = emptyGroups();
  let observed = new Map<string, Draft>();

  return {
    async refresh(): Promise<void> {
      if (closed) return;
      const started = ++generation;
      const isCurrent = () => !closed && generation === started;
      const show = (view: WeeklyTaskOverviewView) => {
        if (!isCurrent()) return;
        displayed = view;
        publish(view);
      };
      let hostView: WeeklyTaskOverviewView;
      try {
        const overview = await readOverview();
        if (!isCurrent()) return;
        const links = await readLinks();
        if (!isCurrent()) return;
        hostView = projectWeeklyTaskOverview(overview, links);
      } catch {
        show({ ...(displayed ?? { groups: emptyGroups() }), readError });
        return;
      }

      if (hostView.legacyRows) {
        candidates = emptyGroups();
        show(hostView);
        return;
      }

      // Remember host rows even when their draft reads are still pending.
      candidates = draftCandidates(hostView, candidates);
      show({ ...withWeeklyDrafts(hostView, candidates, observed), draftsPending: true });
      if (!isCurrent()) return;
      const refreshedDrafts = new Map(observed);
      const failed = await readDrafts(hostView, candidates, drafts, refreshedDrafts, isCurrent);
      if (!isCurrent()) return;
      observed = refreshedDrafts;
      show({
        ...withWeeklyDrafts(hostView, candidates, observed),
        ...(failed && { draftError, draftsPending: true }),
      });
    },
    close(): void {
      closed = true;
    },
  };
}
