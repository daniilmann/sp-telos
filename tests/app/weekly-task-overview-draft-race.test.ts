import { expect, it, vi } from 'vitest';
import {
  createWeeklyTaskOverview,
  type WeeklyOverviewRead,
  type WeeklyTaskOverviewView,
} from '../../src/app/weekly-task-overview';
import { EMPTY_STATE } from '../../src/core/plan';
import { createDraftStore, type Draft } from '../../src/platform/draft-store';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';
import { createDeferred } from '../fakes/fake-facade';

const databaseName = 'sp-telos-drafts';
const draftKey = 'weekly:Z';
const endDate = '2026-11-30';
const previousX = {
  id: 'X',
  title: 'Прежний X',
  state: 'backlog',
  lastReturn: { assignmentId: 'return-X', endDate },
} as const;
const currentX = {
  id: 'X',
  title: 'Свежий X',
  state: 'planned',
  lastReturn: { assignmentId: 'return-Y', endDate: '2026-12-07', reason: 'Причина Y' },
} as const;
const archivedZ = {
  id: 'Z',
  title: 'Архивная Z',
  state: 'closed',
  lastReturn: { assignmentId: 'original-return-Z', endDate },
} as const;
const draftZ: Draft = {
  fields: {
    action: 'setReturnReason',
    assignmentId: archivedZ.lastReturn.assignmentId,
    reason: 'Причина исходного возврата Z',
  },
  baseVer: 'version-Z',
  at: 200,
};
const input = {
  id: 'existing',
  revision: 'newer',
  kind: 'cancel',
  expectedToken: 'version-Z',
  reason: 'Локальная причина для Z',
};
const reasonDraft = { ...draftZ, fields: { input } };

async function fixture(savedDraft: Draft | undefined) {
  const db = createFakeDraftDatabase();
  if (savedDraft) {
    const seedStore = createDraftStore(db.factory);
    seedStore.write(draftKey, savedDraft);
    const flush = seedStore.flush();
    // Let the fake dispatch the prerequisite reads before committing the seed write.
    await new Promise<void>((done) => setImmediate(done));
    const [transaction] = db.mutations;
    expect(transaction?.pendingKeys).toEqual([draftKey]);
    transaction!.succeedRequest();
    transaction!.complete();
    expect(await flush).toEqual({ ok: true });
  }
  const committed = db.committedRows(databaseName);
  expect(committed.get(draftKey)).toEqual(savedDraft);
  const seedTransactions = db.mutations.length;
  const drafts = createDraftStore(db.factory);
  const listDrafts = drafts.list.bind(drafts);
  const readDraft = drafts.read.bind(drafts);
  const list = vi.spyOn(drafts, 'list');
  const read = vi.spyOn(drafts, 'read');
  const writes = [
    vi.spyOn(drafts, 'write'),
    vi.spyOn(drafts, 'remove'),
    vi.spyOn(drafts, 'claim'),
    vi.spyOn(drafts, 'markObserved'),
    vi.spyOn(drafts, 'removeConfirmed'),
    vi.spyOn(drafts, 'prepareWeeklyRemoval'),
    vi.spyOn(drafts, 'writeWipeVersion'),
  ];
  const publish = vi.fn<(view: WeeklyTaskOverviewView) => void>();
  const readOverview = vi.fn<() => Promise<WeeklyOverviewRead>>().mockResolvedValueOnce({
    kind: 'weekly',
    active: { complete: true, tasks: [previousX] },
    archive: { complete: true, tasks: [archivedZ] },
  });
  const overview = createWeeklyTaskOverview({
    readOverview,
    readLinks: () => Promise.resolve({ state: EMPTY_STATE, references: {} }),
    drafts,
    publish,
  });

  return {
    list,
    listDrafts,
    read,
    readDraft,
    publish,
    overview,
    view: () => publish.mock.lastCall?.[0],
    async refreshWithEmptyArchive(complete: boolean) {
      readOverview.mockResolvedValueOnce({
        kind: 'weekly',
        active: { complete: true, tasks: [currentX] },
        archive: { complete, tasks: [] },
      });
      const readStart = read.mock.calls.length;
      const listStart = list.mock.calls.length;
      await overview.refresh();
      expect(list).toHaveBeenCalledTimes(listStart + 1);
      expect(await list.mock.results[listStart]?.value).toEqual({
        keys: savedDraft ? [draftKey] : [],
        failed: false,
      });
      return read.mock.calls.slice(readStart).map(([key]) => key);
    },
    expectNoWrites() {
      expect(db.mutations).toHaveLength(seedTransactions);
      expect(db.committedRows(databaseName)).toEqual(committed);
      for (const write of writes) expect(write).not.toHaveBeenCalled();
    },
  };
}

function expectFreshX(view: WeeklyTaskOverviewView | undefined, archiveComplete: boolean) {
  expect(view).toMatchObject({
    activeComplete: true,
    archiveComplete,
    groups: {
      backlog: [],
      planned: [
        {
          id: currentX.id,
          title: currentX.title,
          archived: false,
          lastReturn: currentX.lastReturn,
        },
      ],
      cancelled: [],
    },
  });
  expect(view?.groups.planned[0]?.draft).toBeUndefined();
  expect(view?.groups.planned[0]?.stale).toBeUndefined();
  expect(view?.readError).toBeUndefined();
  expect(view?.draftError).toBeUndefined();
}

it.each([
  { delayed: 'list', draft: draftZ, scenario: 'saved draft' },
  { delayed: 'read', draft: draftZ, scenario: 'saved draft' },
  { delayed: 'list', draft: undefined, scenario: 'no draft' },
  { delayed: 'read', draft: reasonDraft, scenario: 'saved cancellation reason' },
])('refreshes a partial archive with $scenario while R1 waits for $delayed', async (testCase) => {
  const f = await fixture(testCase.draft);
  const entered = createDeferred();
  const release = createDeferred();
  async function pauseResult<T>(result: Promise<T>): Promise<T> {
    const value = await result;
    entered.resolve();
    await release.promise;
    return value;
  }

  if (testCase.delayed === 'list') {
    f.list.mockImplementationOnce(() => pauseResult(f.listDrafts()));
  } else {
    f.read.mockImplementationOnce((key) => pauseResult(f.readDraft(key)));
  }

  const first = f.overview.refresh();
  let second;
  try {
    expect(await Promise.race([entered.promise.then(() => true), first.then(() => false)])).toBe(
      true,
    );
    expect(f.publish.mock.invocationCallOrder[0]).toBeLessThan(f.list.mock.invocationCallOrder[0]!);
    expect(f.view()).toMatchObject({
      archiveComplete: true,
      groups: {
        backlog: [{ id: previousX.id, lastReturn: previousX.lastReturn }],
        closed: [{ id: archivedZ.id, archived: true, lastReturn: archivedZ.lastReturn }],
      },
    });
    expect(f.view()?.groups.closed[0]?.draft).toBeUndefined();
    expect(f.list).toHaveBeenCalledTimes(1);
    expect(f.read.mock.calls).toEqual(testCase.delayed === 'read' ? [[draftKey]] : []);

    const reads = await f.refreshWithEmptyArchive(false);
    const view = structuredClone(f.view());
    expectFreshX(view, false);
    expect(view?.detachedReasons).toBeUndefined();
    second = {
      reads,
      view,
      publications: f.publish.mock.calls.length,
      readCount: f.read.mock.calls.length,
    };
  } finally {
    release.resolve();
    await first;
  }
  expect(f.publish).toHaveBeenCalledTimes(second.publications);
  expect(f.view()).toEqual(second.view);
  expect(f.read).toHaveBeenCalledTimes(second.readCount);
  f.expectNoWrites();

  const nextReads = await f.refreshWithEmptyArchive(false);
  const nextView = structuredClone(f.view());
  expectFreshX(nextView, false);

  expect(await f.refreshWithEmptyArchive(true)).toEqual(testCase.draft ? [draftKey] : []);
  expectFreshX(f.view(), true);
  expect(f.view()?.groups.closed).toEqual([]);
  expect(f.view()?.detachedReasons).toEqual(
    testCase.draft === reasonDraft ? [{ taskId: 'Z', input }] : undefined,
  );
  f.expectNoWrites();

  const partial = {
    reads: testCase.draft ? [draftKey] : [],
    closed: testCase.draft
      ? [
          {
            id: archivedZ.id,
            title: archivedZ.title,
            archived: true,
            lastReturn: archivedZ.lastReturn,
            stale: true,
            draft: testCase.draft,
          },
        ]
      : [],
  };
  expect({
    second: { reads: second.reads, closed: second.view?.groups.closed },
    next: { reads: nextReads, closed: nextView?.groups.closed },
  }).toEqual({
    second: partial,
    next: partial,
  });
});
