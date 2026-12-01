import { expect, it, vi } from 'vitest';
import {
  createWeeklyTaskOverview,
  type WeeklyOverviewRead,
  type WeeklyTaskOverviewView,
} from '../../src/app/weekly-task-overview';
import { EMPTY_STATE } from '../../src/core/plan';
import { createDraftStore, type Draft } from '../../src/platform/draft-store';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';
import { baseTask, createDeferred } from '../fakes/fake-facade';

type WeeklyRead = Extract<WeeklyOverviewRead, { kind: 'weekly' }>;
type Row = WeeklyTaskOverviewView['groups']['backlog'][number] & { stale?: boolean };
type View = WeeklyTaskOverviewView & {
  groups: Readonly<Record<keyof WeeklyTaskOverviewView['groups'], readonly Row[]>>;
  draftError?: string;
};

const draftWarning = 'Не удалось прочитать локальные черновики.';
const endDate = '2026-11-30';
const previousReturn = { assignmentId: 'return-X', endDate };
const currentReturn = { assignmentId: 'return-Y', endDate };
const previousX = {
  id: 'X',
  title: 'Прежний X',
  state: 'backlog',
  lastReturn: previousReturn,
} as const;
const currentX = {
  id: 'X',
  title: 'Свежий X',
  state: 'planned',
  lastReturn: currentReturn,
} as const;
const archivedZ = {
  id: 'Z',
  title: 'Архивная Z',
  state: 'closed',
  priority: 1,
  lastReturn: { assignmentId: 'original-return-Z', endDate },
} as const;
const draftX: Draft = {
  fields: {
    action: 'setReturnReason',
    assignmentId: previousReturn.assignmentId,
    reason: 'Исходная причина',
  },
  baseVer: 'version-X',
  at: 100,
};
const draftZ: Draft = {
  fields: {
    action: 'setReturnReason',
    assignmentId: archivedZ.lastReturn.assignmentId,
    reason: 'Нужна повторная проверка',
  },
  baseVer: 'version-Z',
  at: 200,
};

function weekly(
  active: WeeklyRead['active']['tasks'],
  archive: WeeklyRead['archive']['tasks'] = [],
  archiveComplete = true,
): WeeklyRead {
  return {
    kind: 'weekly',
    active: { complete: true, tasks: active },
    archive: { complete: archiveComplete, tasks: archive },
  };
}

function fixture(initial: WeeklyOverviewRead) {
  const db = createFakeDraftDatabase();
  const store = createDraftStore(db.factory);
  const list = vi.spyOn(store, 'list');
  const read = vi.spyOn(store, 'read');
  const write = vi.spyOn(store, 'write');
  const mutations = [
    write,
    vi.spyOn(store, 'remove'),
    vi.spyOn(store, 'claim'),
    vi.spyOn(store, 'markObserved'),
    vi.spyOn(store, 'removeConfirmed'),
    vi.spyOn(store, 'prepareWeeklyRemoval'),
  ];
  const submit = vi.fn<() => Promise<never>>();
  const reconcile = vi.fn<() => Promise<never>>();
  const readOverview = vi.fn<() => Promise<WeeklyOverviewRead>>().mockResolvedValue(initial);
  const publish = vi.fn<(view: View) => void>();
  const deps = {
    readOverview,
    readLinks: () => Promise.resolve({ state: EMPTY_STATE, references: {} }),
    drafts: store,
    publish,
    submit,
    reconcile,
  };
  const overview = createWeeklyTaskOverview(deps);

  async function seed(entries: readonly (readonly [string, Draft])[]) {
    const firstMutation = db.mutations.length;
    for (const [key, draft] of entries) store.write(key, draft);
    const flushed = store.flush();
    for (const [index, [key]] of entries.entries()) {
      const position = firstMutation + index;
      await vi.waitFor(() => {
        expect(db.mutations[position]?.pendingKeys).toEqual([key]);
      });
      db.mutations[position]!.succeedRequest();
      db.mutations[position]!.complete();
    }
    await expect(flushed).resolves.toEqual({ ok: true });
    write.mockClear();
  }

  function expectNoWrites(transactions = 0) {
    expect(db.mutations).toHaveLength(transactions);
    for (const mutation of [...mutations, submit, reconcile])
      expect(mutation).not.toHaveBeenCalled();
  }

  return {
    db,
    store,
    list,
    read,
    readOverview,
    publish,
    overview,
    seed,
    expectNoWrites,
    view: () => publish.mock.lastCall?.[0],
  };
}

function expectFreshRows(view: View | undefined, tasks: WeeklyRead['active']['tasks']) {
  expect(view).toBeDefined();
  expect(view?.readError).toBeUndefined();
  const rows = Object.values(view?.groups ?? {}).flat();
  expect(rows).toHaveLength(tasks.length);
  expect(rows).toEqual(
    expect.arrayContaining(
      tasks.map(({ id, title }) => expect.objectContaining({ id, title, archived: false })),
    ),
  );
}

function legacyRead(): WeeklyOverviewRead {
  return { kind: 'legacy', active: [baseTask('X', 'Доступная задача')], archived: [] };
}

it('shows a legacy read-only row when IndexedDB cannot open', async () => {
  const f = fixture(legacyRead());
  f.db.failNextOpen();

  await f.overview.refresh();

  expect(f.view()).toMatchObject({
    legacyRows: [{ id: 'X', title: 'Доступная задача', archived: false }],
    readOnlyReason: expect.stringMatching(/\S/),
  });
  expect(f.view()?.readError).toBeUndefined();
  expect(f.view()?.draftError).toBeUndefined();
  expect(f.db.openNames).toEqual([]);
  expect(f.list).not.toHaveBeenCalled();
  expect(f.read).not.toHaveBeenCalled();
  f.expectNoWrites();
});

it('publishes the legacy row while a known weekly draft read would still be pending', async () => {
  const f = fixture(legacyRead());
  await f.seed([['weekly:X', draftX]]);
  const release = createDeferred();
  const read = f.read.getMockImplementation()!;
  f.read.mockImplementationOnce(async (key) => {
    await release.promise;
    return read(key);
  });

  const refresh = f.overview.refresh();
  await new Promise<void>((done) => setImmediate(done));
  const visible = f.view();
  release.resolve();
  await refresh;

  expect(visible?.legacyRows).toMatchObject([{ id: 'X', title: 'Доступная задача' }]);
  expect(f.list).not.toHaveBeenCalled();
  expect(f.read).not.toHaveBeenCalled();
  f.expectNoWrites(1);
});

it('lists draft keys once and performs no per-task reads for 250 rows without drafts', async () => {
  const tasks = Array.from({ length: 250 }, (_, index) => ({
    id: `task-${String(index)}`,
    title: `Задача ${String(index)}`,
    state: 'backlog' as const,
  }));
  const f = fixture(weekly(tasks));

  await f.overview.refresh();

  expectFreshRows(f.view(), tasks);
  expect(f.view()?.draftError).toBeUndefined();
  expect.soft(f.list).toHaveBeenCalledTimes(1);
  expect(f.read).toHaveBeenCalledTimes(0);
  f.expectNoWrites();
});

it('publishes weekly rows during draft I/O and ignores the draft result from a superseded refresh', async () => {
  const y = { id: 'Y', title: 'Независимая задача', state: 'planned' } as const;
  const f = fixture(weekly([previousX, y]));
  await f.seed([
    ['weekly:X', draftX],
    ['task:Y', draftZ],
  ]);
  const started = createDeferred();
  const release = createDeferred();
  const read = f.read.getMockImplementation()!;
  f.read.mockImplementationOnce(async (key) => {
    started.resolve();
    await release.promise;
    return read(key);
  });

  const first = f.overview.refresh();
  await Promise.race([started.promise, first]);
  await new Promise<void>((done) => setImmediate(done));
  const whilePending = f.view();
  f.readOverview.mockResolvedValueOnce(weekly([currentX, y]));
  const second = f.overview.refresh();
  const findX = () => f.view()?.groups.planned.find(({ id }) => id === 'X');
  let published = 0;
  try {
    await vi.waitFor(() => {
      expect(findX()).toMatchObject({ title: currentX.title, draft: draftX });
    });
    await second;
    published = f.publish.mock.calls.length;
  } finally {
    release.resolve();
    await Promise.all([first, second]);
    await new Promise<void>((done) => setImmediate(done));
  }

  expect.soft(whilePending?.groups.backlog).toMatchObject([{ id: 'X', title: previousX.title }]);
  expect.soft(whilePending?.groups.planned).toMatchObject([{ id: 'Y', title: y.title }]);
  expect(f.publish).toHaveBeenCalledTimes(published);
  expectFreshRows(f.view(), [currentX, y]);
  expect(f.view()?.draftError).toBeUndefined();
  expect(findX()).toMatchObject({ lastReturn: currentReturn, draft: draftX });
  expect(findX()?.lastReturn?.reason).toBeUndefined();
  expect.soft(f.list).toHaveBeenCalledTimes(2);
  expect.soft(f.read.mock.calls).toEqual([['weekly:X'], ['weekly:X']]);
  f.expectNoWrites(2);
});

it('keeps fresh weekly rows and reports a fixed warning when listing drafts fails', async () => {
  const y = { id: 'Y', title: 'Ещё одна задача', state: 'planned' } as const;
  const f = fixture(weekly([currentX, y]));
  f.db.failNextOpen();

  await f.overview.refresh();

  expect.soft(f.view()?.draftError).toBe(draftWarning);
  expect.soft(f.list).toHaveBeenCalledTimes(1);
  expect.soft(f.read).not.toHaveBeenCalled();
  expectFreshRows(f.view(), [currentX, y]);
  f.expectNoWrites();
});

it('preserves a readable in-memory draft after a single key fails, with the other rows still fresh', async () => {
  const y = { id: 'Y', title: 'Другой читаемый черновик', state: 'planned' } as const;
  const z = { id: 'Z', title: 'Строка без черновика', state: 'planned' } as const;
  const f = fixture(weekly([currentX, y, z]));
  await f.seed([['weekly:Y', draftZ]]);
  f.store.write('weekly:X', draftX);
  await vi.waitFor(() => {
    expect(f.db.mutations[1]?.pendingKeys).toEqual(['weekly:X']);
  });
  f.db.mutations[1]!.exceedQuota();
  await vi.waitFor(async () => {
    await expect(f.store.read('weekly:X')).resolves.toEqual({ value: draftX, failed: true });
  });
  f.read.mockClear();
  vi.mocked(f.store.write).mockClear();

  await f.overview.refresh();

  expect.soft(f.view()?.draftError).toBe(draftWarning);
  expect.soft(f.list).toHaveBeenCalledTimes(1);
  const keysRead = f.read.mock.calls.map(([key]) => key);
  expect.soft(keysRead).toHaveLength(2);
  expect.soft(keysRead).toEqual(expect.arrayContaining(['weekly:X', 'weekly:Y']));
  expectFreshRows(f.view(), [currentX, y, z]);
  expect(Object.fromEntries(f.view()!.groups.planned.map(({ id, draft }) => [id, draft]))).toEqual({
    X: draftX,
    Y: draftZ,
    Z: undefined,
  });
  f.expectNoWrites(2);
});

it('retains the last confirmed draft on a failed empty read and clears it on a successful empty read', async () => {
  const f = fixture(weekly([previousX]));
  await f.seed([['weekly:X', draftX]]);
  await f.overview.refresh();
  expect(f.view()?.groups.backlog[0]?.draft).toEqual(draftX);

  f.readOverview.mockResolvedValue(weekly([currentX]));
  f.read.mockResolvedValueOnce({ value: undefined, failed: true });
  await f.overview.refresh();
  expect.soft(f.view()?.draftError).toBe(draftWarning);
  expect.soft(f.view()?.readError).toBeUndefined();
  expect
    .soft(f.view()?.groups.planned)
    .toMatchObject([{ id: 'X', title: currentX.title, lastReturn: currentReturn, draft: draftX }]);

  // The key may disappear after listing and before the individual read finishes.
  f.read.mockResolvedValueOnce({ value: undefined, failed: false });
  await f.overview.refresh();
  expectFreshRows(f.view(), [currentX]);
  expect(f.view()?.groups.planned[0]?.draft).toBeUndefined();
  expect(f.view()?.draftError).toBeUndefined();
  f.expectNoWrites(1);
});

it.each(['complete empty archive', 'active Z'] as const)(
  'retains archived Z with a draft during a partial read and handles %s',
  async (next) => {
    const f = fixture(weekly([previousX], [archivedZ]));
    await f.seed([['weekly:Z', draftZ]]);
    await f.overview.refresh();
    expect(f.view()?.groups.closed).toMatchObject([{ id: 'Z', archived: true, draft: draftZ }]);

    f.readOverview.mockResolvedValueOnce(weekly([currentX], [], false));
    await f.overview.refresh();
    expect.soft(f.view()).toMatchObject({
      archiveComplete: false,
      groups: {
        planned: [{ id: 'X', title: currentX.title }],
        closed: [{ id: 'Z', title: archivedZ.title, archived: true, stale: true, draft: draftZ }],
      },
    });

    const activeZ = {
      id: 'Z',
      title: 'Снова активная Z',
      state: 'planned',
      deadline: '2026-12-04',
      priority: 3,
      lastReturn: { assignmentId: 'return-Z', endDate },
    } as const;
    const active = next === 'active Z';
    f.readOverview.mockResolvedValueOnce(
      active ? weekly([activeZ], [archivedZ], false) : weekly([currentX]),
    );
    await f.overview.refresh();
    expectFreshRows(f.view(), [active ? activeZ : currentX]);
    expect(f.view()?.groups.closed).toEqual([]);
    if (active) {
      const row = f.view()?.groups.planned[0];
      expect(row).toMatchObject({
        deadline: activeZ.deadline,
        priority: activeZ.priority,
        lastReturn: activeZ.lastReturn,
        draft: draftZ,
      });
      expect(row?.stale ?? false).toBe(false);
    } else {
      expect(f.view()?.archiveComplete).toBe(true);
    }
    await expect(f.store.read('weekly:Z')).resolves.toEqual({ value: draftZ, failed: false });
    f.expectNoWrites(1);
  },
);

it('drops an omitted archived row with no draft when a partial archive arrives', async () => {
  const f = fixture(weekly([previousX], [archivedZ]));
  await f.overview.refresh();
  expect(f.view()?.groups.closed).toMatchObject([{ id: 'Z', archived: true }]);

  f.readOverview.mockResolvedValueOnce(weekly([currentX], [], false));
  await f.overview.refresh();

  expectFreshRows(f.view(), [currentX]);
  expect(f.view()?.groups.closed).toEqual([]);
  expect(f.view()?.archiveComplete).toBe(false);
  f.expectNoWrites();
});
