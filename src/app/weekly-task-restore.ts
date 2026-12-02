import type { BaseReferences } from '../platform/base-references';
import type { WeeklyOverviewQuery, WeeklyRestoreParticipant } from '../platform/weekly-task-api';
import { canRestoreArchive, type WeeklyRestoreTarget } from './weekly-task-command';
import type { createWeeklyTaskDraft } from './weekly-task-draft';
import {
  weeklyOverviewTarget,
  type WeeklyOverviewRead,
  type WeeklyTaskOverviewView,
} from './weekly-task-overview';

export interface WeeklyArchiveRestoreSelection {
  readonly target: WeeklyRestoreTarget;
  readonly participants: readonly (WeeklyRestoreParticipant & { readonly title?: string })[];
}

type ReadTaskReferences = () => Promise<Pick<BaseReferences, 'tasks'>>;

async function readWeeklyArchiveRestore(
  taskId: string,
  readOverview: (query: WeeklyOverviewQuery) => Promise<WeeklyOverviewRead>,
  readTaskReferences: ReadTaskReferences,
): Promise<WeeklyArchiveRestoreSelection | undefined> {
  const before = await readTaskReferences();
  const overview = await readOverview({ restoreTaskId: taskId });
  if (
    overview.kind !== 'weekly' ||
    !overview.week ||
    overview.readOnlyReason ||
    !overview.active.complete ||
    !overview.archive.complete ||
    !overview.restorePreview?.ok
  )
    return;

  const row = overview.archive.tasks.find(({ id }) => id === taskId)?.actionRow;
  const { rootId, token, participantIds, participants } = overview.restorePreview.value;
  const memberIds = new Set(participants.map(({ taskId }) => taskId));
  if (
    !canRestoreArchive(row) ||
    rootId !== taskId ||
    !token ||
    !memberIds.has(rootId) ||
    memberIds.size !== participants.length ||
    participantIds.length !== memberIds.size ||
    new Set(participantIds).size !== memberIds.size ||
    participantIds.some((id) => !memberIds.has(id))
  )
    return;

  // Use names observed on both sides of the host preview. A concurrent edit can
  // leave the name read and the preview on different revisions.
  const after = await readTaskReferences();
  return {
    target: { row, week: overview.week, restoreToken: token },
    participants: participants.map((participant) => {
      const { taskId } = participant;
      const key = `task:${taskId}`;
      const title = after.tasks?.[key]?.title;
      return {
        ...participant,
        ...(title && title === before.tasks?.[key]?.title && { title }),
      };
    }),
  };
}

export function bindWeeklyArchiveRestore(
  draft: Pick<ReturnType<typeof createWeeklyTaskDraft>, 'select'>,
  readOverview: (query: WeeklyOverviewQuery) => Promise<WeeklyOverviewRead>,
  readTaskReferences: ReadTaskReferences,
  currentView: () => WeeklyTaskOverviewView | undefined,
  currentSelection: () => number,
  refresh: () => void,
) {
  const available = (id: string) => canRestoreArchive(weeklyOverviewTarget(currentView(), id)?.row);
  return {
    async readRestore(taskId: string) {
      const requested = currentSelection();
      if (!available(taskId)) return;
      const restore = await readWeeklyArchiveRestore(taskId, readOverview, readTaskReferences);
      if (requested === currentSelection() && available(taskId)) return restore;
    },
    async applyRestore(target: WeeklyRestoreTarget) {
      if (!available(target.row.taskId)) return;
      const result = await draft.select(target, 'reopen');
      if (result === 'rejected') refresh();
      return result;
    },
  };
}
