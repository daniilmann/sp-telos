import type { Task } from '@super-productivity/plugin-api';
import type { PlanState } from '../core/plan';
import type { TaskMeta } from '../core/records';
import type { BaseReferences } from '../platform/base-references';
import type { Draft, DraftStore } from '../platform/draft-store';
import { editorRecordAt, recordAt } from './commands';

type TaskIdentity = Readonly<Pick<Task, 'id' | 'title'>>;
type WeeklyState = 'backlog' | 'planned' | 'closed' | 'cancelled';

const priorities = { low: 1, medium: 2, high: 3 } as const;
type PriorityName = keyof typeof priorities;
type Priority = (typeof priorities)[PriorityName];

interface ReturnFact {
  readonly assignmentId: string;
  readonly endDate: string;
  readonly reason?: string;
}

interface WeeklyTask extends TaskIdentity {
  readonly state: WeeklyState;
  readonly deadline?: string;
  readonly priority?: Priority | PriorityName | null;
  readonly lastReturn?: ReturnFact;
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
      readonly readOnlyReason?: string;
    }
  | {
      readonly kind: 'legacy';
      readonly active: readonly TaskIdentity[];
      readonly archived: readonly TaskIdentity[];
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
  readonly archived: boolean;
  readonly deadline?: string;
  readonly priority?: Priority;
  readonly lastReturn?: ReturnFact;
  readonly links?: TaskLinks;
  readonly draft?: Draft;
}

export interface WeeklyTaskOverviewView {
  readonly groups: Readonly<Record<WeeklyState, readonly OverviewRow[]>>;
  readonly legacyRows?: readonly OverviewRow[];
  readonly activeComplete?: boolean;
  readonly archiveComplete?: boolean;
  readonly readOnlyReason?: string;
  readonly readError?: string;
}

interface OverviewDependencies {
  readonly readOverview: () => Promise<WeeklyOverviewRead>;
  readonly readLinks: () => Promise<LinkInputs>;
  readonly drafts: Pick<DraftStore, 'read'>;
  readonly publish: (view: WeeklyTaskOverviewView) => void;
}

const legacyReason = 'Эта версия приложения не поддерживает недельные действия.';
const readError = 'Не удалось обновить недельный обзор.';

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

function projectOverview(
  read: WeeklyOverviewRead,
  links: LinkInputs,
  drafts?: ReadonlyMap<string, Draft | undefined>,
): WeeklyTaskOverviewView {
  const groups = emptyGroups();
  const metadata = taskMetadata(links.state);
  const baseRow = ({ id, title }: TaskIdentity, archived: boolean): OverviewRow => {
    const meta = metadata.get(`task:${id}`);
    const draft = drafts?.get(id);
    return {
      id,
      title,
      archived,
      ...(meta && { links: resolveTaskLinks(meta, links) }),
      ...(draft && { draft }),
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
    const { deadline, lastReturn, priority: rawPriority } = task;
    const priority = typeof rawPriority === 'string' ? priorities[rawPriority] : rawPriority;
    groups[task.state].push({
      ...baseRow(task, archived),
      ...(deadline !== undefined && { deadline }),
      ...(priority != null && { priority }),
      ...(lastReturn && { lastReturn }),
    });
  }
  return {
    groups,
    activeComplete: read.active.complete,
    archiveComplete: read.archive.complete,
    ...(read.readOnlyReason !== undefined && { readOnlyReason: read.readOnlyReason }),
  };
}

export function projectWeeklyTaskOverview(
  read: WeeklyOverviewRead,
  links: LinkInputs,
): WeeklyTaskOverviewView {
  return projectOverview(read, links);
}

function readDrafts(read: WeeklyOverviewRead, drafts: Pick<DraftStore, 'read'>) {
  const tasks =
    read.kind === 'weekly'
      ? uniqueTasks(read.active.tasks, read.archive.tasks)
      : uniqueTasks(read.active, read.archived);
  return Promise.all(
    Array.from(tasks, async ({ task: { id } }) => {
      const { value, failed } = await drafts.read(`weekly:${id}`);
      if (failed) throw new Error(readError);
      return [id, value] as const;
    }),
  );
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

  return {
    async refresh(): Promise<void> {
      if (closed) return;
      const started = ++generation;
      const isCurrent = () => !closed && generation === started;
      let next: WeeklyTaskOverviewView;
      try {
        const overview = await readOverview();
        if (!isCurrent()) return;
        const links = await readLinks();
        if (!isCurrent()) return;
        const storedDrafts = await readDrafts(overview, drafts);
        if (!isCurrent()) return;
        next = projectOverview(overview, links, new Map(storedDrafts));
      } catch {
        next = { ...(displayed ?? { groups: emptyGroups() }), readError };
      }
      if (!isCurrent()) return;
      displayed = next;
      publish(next);
    },
    close(): void {
      closed = true;
    },
  };
}
