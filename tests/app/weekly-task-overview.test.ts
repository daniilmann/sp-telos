/// <reference types="vite/client" />
import type { Task } from '@super-productivity/plugin-api';
import { expect, it, vi } from 'vitest';
import { applyPlan, buildPlan, EMPTY_STATE, type PlanState } from '../../src/core/plan';
import type { BaseReferences } from '../../src/platform/base-references';
import {
  createDraftStore,
  type Draft,
  type WeeklyDraftStore,
} from '../../src/platform/draft-store';
import { linkedRecordKey } from '../../src/platform/linked-record-keys';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';
import { baseTask, createDeferred } from '../fakes/fake-facade';

type State = 'backlog' | 'planned' | 'closed' | 'cancelled';
type Priority = 1 | 2 | 3;
type ReturnFact = { assignmentId: string; endDate: string; reason?: string };

// App-facing subset of the host read DTO. The app receives the effective state and return fact.
type WeeklyRow = Pick<Task, 'id' | 'title'> & {
  state: State;
  deadline?: string;
  priority?: Priority | 'low' | 'medium' | 'high' | null;
  lastReturn?: ReturnFact;
};
type WeeklyRead = {
  kind: 'weekly';
  active: { complete: boolean; tasks: readonly WeeklyRow[] };
  archive: { complete: boolean; tasks: readonly WeeklyRow[] };
  readOnlyReason: string;
};
type OverviewRead =
  | WeeklyRead
  | { kind: 'legacy'; active: readonly Task[]; archived: readonly Task[] };
type LinkInputs = { state: PlanState; references: BaseReferences };
type Row = Pick<Task, 'id' | 'title'> & {
  archived: boolean;
  deadline?: string;
  priority?: Priority | null;
  lastReturn?: ReturnFact;
  draft?: Draft;
  links?: { sphere?: { key: string; title: string } };
};
type Overview = {
  groups: Readonly<Record<State, readonly Row[]>>;
  legacyRows?: readonly Row[];
  archiveComplete?: boolean;
  readOnlyReason?: string;
  readError?: string;
};

type OverviewApi = {
  projectWeeklyTaskOverview(read: OverviewRead, links: LinkInputs): Overview;
  createWeeklyTaskOverview(deps: {
    readOverview: () => Promise<OverviewRead>;
    readLinks: () => Promise<LinkInputs>;
    publish: (view: Overview) => void;
    drafts: Pick<
      WeeklyDraftStore,
      | 'list'
      | 'read'
      | 'write'
      | 'markObserved'
      | 'remove'
      | 'removeConfirmed'
      | 'prepareWeeklyRemoval'
    >;
    submit: () => Promise<never>;
    reconcile: () => Promise<never>;
  }): { refresh(): Promise<void>; close(): void };
};

const overviewPath = '../../src/app/weekly-task-overview.ts';
const modules = import.meta.glob<Partial<OverviewApi>>('../../src/app/weekly-task-overview.ts', {
  eager: true,
});

function requireExport<Name extends keyof OverviewApi>(name: Name): OverviewApi[Name] {
  const implementation = modules[overviewPath]?.[name];
  expect(implementation, `Missing export ${name} in src/app/weekly-task-overview.ts`).toBeTypeOf(
    'function',
  );
  return implementation!;
}

const draftKey = 'weekly:X';
const endDate = '2026-11-30';
const originalReturn: ReturnFact = { assignmentId: 'return-X', endDate };
const replacementReturn: ReturnFact = { assignmentId: 'return-Y', endDate };
const oldTitle = 'Прежний заголовок';
const newTitle = 'Обновлённый заголовок';

function weeklyRead(active: readonly WeeklyRow[], archive: readonly WeeklyRow[] = []): WeeklyRead {
  return {
    kind: 'weekly',
    active: { complete: true, tasks: active },
    archive: { complete: true, tasks: archive },
    readOnlyReason: 'Недельная запись недоступна',
  };
}

async function taskLinks(): Promise<LinkInputs> {
  const x = await linkedRecordKey('task:X');
  const y = await linkedRecordKey('task:Y');
  const plan = buildPlan(
    'manual',
    [
      {
        key: x,
        base: 'absent',
        record: { kind: 'task-meta', taskKey: 'task:X', sphereTagKey: 'tag:current' },
      },
      {
        key: y,
        base: 'absent',
        record: { kind: 'task-meta', taskKey: 'task:Y', sphereTagKey: 'tag:missing' },
      },
    ],
    { at: 1, newId: () => crypto.randomUUID() },
  );
  return {
    state: applyPlan(EMPTY_STATE, plan),
    references: {
      tags: {
        'tag:today': { id: 'today', title: 'Сегодня' },
        'tag:current': { id: 'current', title: 'Актуальная сфера' },
        'tag:decoy': { id: 'decoy', title: 'Прежняя сфера' },
      },
    },
  };
}

it('projects four weekly groups by task ID and shows partial archive and legacy read-only rows', async () => {
  const project = requireExport('projectWeeklyTaskOverview');
  const x = { ...baseTask('X', 'Одинаковый заголовок'), dueDay: '2026-12-02', tagIds: ['today'] };
  const y = baseTask('Y', x.title);
  const z = { ...baseTask('Z', 'Закрытая задача'), isDone: true, doneOn: 10 };
  const w = { ...baseTask('W', 'Отменённая задача'), isDone: true };
  const deadline = '2026-12-04';
  const backlog = { ...x, state: 'backlog', deadline, lastReturn: originalReturn } as const;
  const planned = { ...y, state: 'planned' } as const;
  const closed = { ...z, state: 'closed' } as const;
  const cancelled = { ...w, state: 'cancelled' } as const;
  const staleX = { ...x, state: 'closed', isDone: true, title: 'Архивный дубль' } as const;
  const links = await taskLinks();

  for (const [low, medium, high, unset] of [
    [1, 2, 3, null],
    ['low', 'medium', 'high', undefined],
  ] as const) {
    const read = weeklyRead(
      [
        { ...backlog, priority: low },
        { ...planned, priority: medium },
        { ...cancelled, ...(unset === null && { priority: unset }) },
      ],
      [{ ...closed, priority: high }, staleX],
    );
    const view = project(read, links);
    expect(view.groups).toMatchObject({
      backlog: [
        {
          id: 'X',
          title: x.title,
          archived: false,
          priority: 1,
          deadline,
          lastReturn: { assignmentId: 'return-X', endDate: '2026-11-30' },
          links: { sphere: { key: 'tag:current', title: 'Актуальная сфера' } },
        },
      ],
      planned: [
        {
          id: 'Y',
          title: x.title,
          archived: false,
          priority: 2,
          links: { sphere: { key: 'tag:missing', title: 'Недоступно' } },
        },
      ],
      closed: [{ id: 'Z', title: z.title, archived: true, priority: 3 }],
      cancelled: [{ id: 'W', title: w.title, archived: false }],
    });
    expect(view.groups.cancelled[0]?.priority ?? null).toBeNull();
    expect(view.archiveComplete).toBe(true);
  }

  const empty = weeklyRead([backlog]);
  expect(project(empty, links)).toMatchObject({ archiveComplete: true, groups: { closed: [] } });
  const partial = { ...empty, archive: { complete: false, tasks: [closed] } };
  expect(project(partial, links)).toMatchObject({
    archiveComplete: false,
    readOnlyReason: expect.stringMatching(/\S/),
    groups: { backlog: [{ id: 'X' }], closed: [{ id: 'Z', archived: true }] },
  });

  const legacy = project({ kind: 'legacy', active: [x, w], archived: [] }, links);
  expect(legacy.readOnlyReason).toMatch(/\S/);
  expect(legacy.archiveComplete).toBeUndefined();
  expect(Object.values(legacy.groups).flat()).toEqual([]);
  expect(legacy.legacyRows).toMatchObject([
    { id: 'X', title: x.title, archived: false },
    { id: 'W', title: w.title, archived: false },
  ]);
  expect(legacy.legacyRows?.map(({ lastReturn, deadline }) => [lastReturn, deadline])).toEqual([
    [undefined, undefined],
    [undefined, undefined],
  ]);
});

async function refreshFixture(createOverview: OverviewApi['createWeeklyTaskOverview']) {
  const old = weeklyRead([
    { ...baseTask('X', oldTitle), state: 'backlog', lastReturn: originalReturn },
  ]);
  const fresh = weeklyRead([
    { ...baseTask('X', newTitle), state: 'planned', lastReturn: replacementReturn },
  ]);
  const draft: Draft = {
    fields: {
      action: 'setReturnReason',
      assignmentId: 'return-X',
      reason: 'Исходная причина остаётся в черновике',
    },
    baseVer: 'task-X-before-refresh',
    at: 100,
  };
  const db = createFakeDraftDatabase();
  const drafts = createDraftStore(db.factory);
  drafts.write(draftKey, draft);
  const flush = drafts.flush();
  await vi.waitFor(() => {
    expect(db.mutations[0]?.pendingKeys).toEqual([draftKey]);
  });
  db.mutations[0]!.succeedRequest();
  db.mutations[0]!.complete();
  await expect(flush).resolves.toEqual({ ok: true });

  const write = vi.spyOn(drafts, 'write');
  const markObserved = vi.spyOn(drafts, 'markObserved');
  const remove = vi.spyOn(drafts, 'remove');
  const removeConfirmed = vi.spyOn(drafts, 'removeConfirmed');
  const prepareWeeklyRemoval = vi.spyOn(drafts, 'prepareWeeklyRemoval');
  const submit = vi.fn<() => Promise<never>>();
  const reconcile = vi.fn<() => Promise<never>>();
  const readOverview = vi.fn<() => Promise<OverviewRead>>().mockResolvedValue(fresh);
  const links = await taskLinks();
  const readLinks = vi.fn<() => Promise<LinkInputs>>().mockResolvedValue(links);
  const publish = vi.fn<(view: Overview) => void>();
  const overview = createOverview({ readOverview, readLinks, publish, drafts, submit, reconcile });

  async function expectDraftUntouched() {
    expect(await drafts.read(draftKey)).toEqual({ value: draft, failed: false });
    expect(db.mutations).toHaveLength(1);
    for (const mutation of [write, markObserved, remove, removeConfirmed, prepareWeeklyRemoval]) {
      expect(mutation).not.toHaveBeenCalled();
    }
    expect(submit).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
  }

  function expectFreshView() {
    const view = publish.mock.lastCall?.[0];
    expect(view?.readError).toBeUndefined();
    expect(Object.values(view?.groups ?? {}).flat()).toMatchObject([
      {
        id: 'X',
        title: newTitle,
        lastReturn: { assignmentId: 'return-Y', endDate },
        links: { sphere: { key: 'tag:current', title: 'Актуальная сфера' } },
        draft,
      },
    ]);
    expect(view?.groups.planned).toHaveLength(1);
    expect(view?.groups.planned[0]?.lastReturn?.reason).toBeUndefined();
  }

  return {
    overview,
    old,
    fresh,
    links,
    publish,
    readOverview,
    readLinks,
    expectFreshView,
    expectDraftUntouched,
  };
}

it('refresh keeps the newest row and the original return draft after late reads, errors and links', async () => {
  const createOverview = requireExport('createWeeklyTaskOverview');

  for (const outcome of ['old response', 'late error', 'slow links', 'closed view'] as const) {
    const fixture = await refreshFixture(createOverview);
    const { overview, old, fresh, links, publish, readOverview, readLinks } = fixture;
    if (outcome === 'closed view') {
      await overview.refresh();
      fixture.expectFreshView();
    }

    const started = createDeferred();
    const release = createDeferred();
    const readFailure = new Error('Overview read failed');

    if (outcome === 'slow links') {
      readOverview.mockResolvedValueOnce(old);
      readLinks.mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        return { state: links.state, references: {} };
      });
    } else {
      readOverview.mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        if (outcome === 'late error') throw readFailure;
        return old;
      });
    }

    const first = overview.refresh();
    await started.promise;
    if (outcome === 'closed view') {
      overview.close();
    } else {
      // R2 has its own pending host read and finishes before R1 is released.
      const secondStarted = createDeferred();
      const releaseSecond = createDeferred();
      readOverview.mockImplementationOnce(async () => {
        secondStarted.resolve();
        await releaseSecond.promise;
        return fresh;
      });
      const second = overview.refresh();
      await secondStarted.promise;
      releaseSecond.resolve();
      await second;
      fixture.expectFreshView();
    }

    const published = publish.mock.calls.length;
    release.resolve();
    await first;
    expect(readOverview).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(published);
    fixture.expectFreshView();

    // A current error is observable and retains the previously displayed row.
    if (outcome === 'late error') {
      readOverview.mockRejectedValueOnce(readFailure);
      await overview.refresh();
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({
          readError: expect.stringMatching(/\S/),
          groups: expect.objectContaining({
            planned: [expect.objectContaining({ id: 'X', title: newTitle })],
          }),
        }),
      );
    }
    await fixture.expectDraftUntouched();
    if (outcome !== 'closed view') overview.close();
  }
});
