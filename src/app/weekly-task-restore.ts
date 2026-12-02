import type { WeeklyOverviewQuery, WeeklyRestoreParticipant } from '../platform/weekly-task-api';
import { canRestoreArchive, type WeeklyRestoreTarget } from './weekly-task-command';
import type { createWeeklyTaskDraft } from './weekly-task-draft';
import {
  weeklyOverviewRow,
  weeklyOverviewTarget,
  type WeeklyOverviewRead,
  type WeeklyTaskOverviewView,
} from './weekly-task-overview';

export interface WeeklyArchiveRestoreSelection {
  readonly target: WeeklyRestoreTarget;
  readonly participants: readonly (WeeklyRestoreParticipant & { readonly title: string })[];
}

async function readWeeklyArchiveRestore(
  taskId: string,
  readOverview: (query: WeeklyOverviewQuery) => Promise<WeeklyOverviewRead>,
  taskTitle: (taskId: string) => string | undefined,
): Promise<WeeklyArchiveRestoreSelection | undefined> {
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

  return {
    target: { row, week: overview.week, restoreToken: token },
    participants: participants.map((participant) => ({
      ...participant,
      title: taskTitle(participant.taskId) ?? participant.taskId,
    })),
  };
}

export function bindWeeklyArchiveRestore(
  draft: Pick<ReturnType<typeof createWeeklyTaskDraft>, 'select'>,
  readOverview: (query: WeeklyOverviewQuery) => Promise<WeeklyOverviewRead>,
  currentView: () => WeeklyTaskOverviewView | undefined,
  currentSelection: () => number,
  refresh: () => void,
) {
  const available = (id: string) => canRestoreArchive(weeklyOverviewTarget(currentView(), id)?.row);
  return {
    async readRestore(taskId: string) {
      const requested = currentSelection();
      if (!available(taskId)) return;
      const restore = await readWeeklyArchiveRestore(taskId, readOverview, (id) => {
        const row = weeklyOverviewRow(currentView(), id);
        if (!row?.taskUnavailable) return row?.title;
      });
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
