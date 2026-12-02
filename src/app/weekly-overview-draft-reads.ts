import type { Draft, DraftStore } from '../platform/draft-store';
import { weeklyDraftKey, weeklyDraftPrefix } from './weekly-task-input';

export type OverviewDrafts = Pick<DraftStore, 'list' | 'read'>;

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

export async function readWeeklyOverviewDrafts({
  candidateIds,
  includeDetached,
  drafts,
  observed,
  isCurrent,
  priorityRows,
  onPriorityReads,
}: {
  readonly candidateIds: readonly string[];
  readonly includeDetached: boolean;
  readonly drafts: OverviewDrafts;
  readonly observed: Map<string, Draft>;
  readonly isCurrent: () => boolean;
  readonly priorityRows: ReadonlySet<string>;
  readonly onPriorityReads: (ids: ReadonlySet<string>) => void;
}): Promise<boolean> {
  let list: Awaited<ReturnType<OverviewDrafts['list']>>;
  try {
    list = await drafts.list();
  } catch {
    if (priorityRows.size === 0) return true;
    list = { keys: [], failed: true };
  }
  if (!isCurrent()) return false;

  const keys = new Set(list.keys);
  if (!list.failed) {
    for (const id of observed.keys()) {
      if (!keys.has(weeklyDraftKey(id))) observed.delete(id);
    }
  }
  const ids = new Set(candidateIds.filter((id) => keys.has(weeklyDraftKey(id))));
  // If listing failed, still try each writable priority row's own draft key.
  if (list.failed) {
    for (const id of priorityRows) ids.add(id);
  }
  if (includeDetached) {
    for (const key of keys) {
      if (!key.startsWith(weeklyDraftPrefix) || key.length === weeklyDraftPrefix.length) continue;
      ids.add(key.slice(weeklyDraftPrefix.length));
    }
  }
  const pending = new Set([...priorityRows].filter((id) => ids.has(id)));
  if (pending.size !== priorityRows.size) onPriorityReads(new Set(pending));
  const failures = await Promise.all(
    [...ids].map((id) => {
      const read = observeDraft(id, drafts, observed, isCurrent);
      if (!pending.has(id)) return read;
      return read.then((failed) => {
        pending.delete(id);
        if (isCurrent()) onPriorityReads(new Set(pending));
        return failed;
      });
    }),
  );
  return list.failed || failures.includes(true);
}
