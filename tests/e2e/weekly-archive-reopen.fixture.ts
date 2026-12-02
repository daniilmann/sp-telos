import type { Page } from '@playwright/test';
import type { Task } from '@super-productivity/plugin-api';
import type { WeeklyActionRow } from '../../src/platform/weekly-task-api';
import { installArchiveHost, type Entry, type Host } from './weekly-archive-reopen.host';
import {
  cutoff,
  oldEndDate,
  openOverview,
  returnDate,
  returnReason,
  weekMs,
  zone,
} from './weekly-task-overview.fixture';

export const root = { id: 'R', title: 'Закрыть поставку' };
export const child = { id: 'S', title: 'Сверить накладную' };
export const kept = { id: 'K', title: 'Обновить адрес' };
export const neighbor = { id: 'N', title: 'Согласовать счёт' };
export const rootToken = 'archive-root';
export const returnFact = {
  assignmentId: 'original-assignment',
  endDate: returnDate,
  endUtc: cutoff - weekMs,
  zone,
  certainty: 'confirmed',
  reason: returnReason,
} as const;

function entry(
  identity: Pick<Task, 'id' | 'title'>,
  source: WeeklyActionRow['source'],
  parentId?: string,
): Entry {
  const archived = source === 'archive';
  return {
    task: {
      ...identity,
      ...(parentId && { parentId }),
      projectId: null,
      isDone: archived,
      tagIds: [],
      subTaskIds: [],
      timeEstimate: 0,
      timeSpent: 0,
      created: cutoff - 3 * weekMs,
    },
    row: {
      taskId: identity.id,
      source,
      state: archived ? 'closed' : 'backlog',
      lifecycleToken: identity.id === root.id ? rootToken : `lifecycle-${identity.id}`,
      priorityToken: `priority-${identity.id}`,
      writeAvailability: { available: true },
      availableActions: archived ? ['reopen'] : ['plan', 'close', 'cancel'],
    },
    young: archived,
    old: identity.id === child.id,
    lastReturn: identity.id === root.id ? returnFact : null,
  };
}

function initialHost(tree: boolean): Host {
  const entries = [entry(root, 'archive')];
  if (tree) {
    entries[0]!.task.subTaskIds = [child.id, kept.id];
    entries.push(entry(child, 'archive', root.id), entry(kept, 'active', root.id));
    entries.push(entry(neighbor, 'active'));
  }
  return { entries, operations: [], requests: [], rejections: [], previews: [], reads: [] };
}

export function openAssignedArchive(page: Page, at: number) {
  const host = initialHost(false);
  const [parent] = host.entries;
  parent!.task.isDone = false;
  parent!.lastReturn = null;
  parent!.assignment = { ...returnFact, endDate: oldEndDate, endUtc: cutoff };
  return openArchive(page, false, host, false, at);
}

export function openCancelledArchive(page: Page) {
  const host = initialHost(false);
  host.entries[0]!.row = { ...host.entries[0]!.row, state: 'cancelled' };
  return openArchive(page, false, host);
}

export function openArchive(
  page: Page,
  tree = false,
  snapshot = initialHost(tree),
  legacy = false,
  at?: number,
) {
  return openOverview(
    page,
    'confirmed',
    'fresh',
    { state: 'closed', token: rootToken, ...(legacy && { priorityMode: 'legacy' }) },
    (browser) =>
      installArchiveHost(browser, snapshot, legacy, {
        rootId: root.id,
        childId: child.id,
        keptId: kept.id,
      }),
    at,
  );
}
