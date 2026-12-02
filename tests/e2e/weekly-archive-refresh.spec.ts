import { expect, test, type Locator, type Page } from '@playwright/test';
import type { WeeklyRestorePreviewResult } from '../../src/platform/weekly-task-api';
import { readReason } from './weekly-reason-storage';
import {
  child,
  kept,
  neighbor,
  openArchive,
  openAssignedArchive,
  openCancelledArchive,
  returnFact,
  root,
} from './weekly-archive-reopen.fixture';
import { buildOverview, cutoff, oldEndDate, zone } from './weekly-task-overview.fixture';

test.use({ timezoneId: process.env.TZ ?? zone });
test.beforeAll(buildOverview);

const reopen = 'Открыть снова';
const archiveChanged = 'Данные восстановления изменились. Проверьте текущий состав задач.';
const renamed = 'Сверить накладную по новой поставке';
const rejected = 'Запрос отклонён. Проверьте текущий недельный обзор.';

function row(overview: Locator, group: string, title: string) {
  return overview
    .getByRole('region', { name: group, exact: true })
    .getByRole('listitem')
    .filter({ hasText: title });
}

function snapshot(page: Page) {
  return page.evaluate(() => window.weeklyArchive.snapshot());
}

async function startTree(overview: Locator) {
  const parent = row(overview, 'Закрыты', root.title);
  await parent.getByRole('button', { name: reopen, exact: true }).click();
  const panel = parent.getByRole('region', { name: 'Состав задач для восстановления' });
  for (const { title } of [root, child, kept]) {
    await expect(panel.getByText(title, { exact: true })).toBeVisible();
  }
  return { parent, panel, apply: panel.getByRole('button', { name: 'Применить', exact: true }) };
}

async function openNeighbor(page: Page, overview: Locator) {
  await row(overview, 'Бэклог', neighbor.title)
    .getByRole('button', { name: neighbor.title, exact: true })
    .click();
  expect(await page.evaluate(() => window.weeklyActionHost.opened)).toContain(neighbor.id);
}

async function expectRecentSubmit(page: Page, count: number) {
  await expect.poll(async () => (await snapshot(page)).requests.length).toBe(count);
  const { requests, reads, previews } = await snapshot(page);
  const wire = requests.at(-1)!;
  const shown = previews.at(-1)!;
  const published = reads.flat().find(({ taskId }) => taskId === root.id)!;
  expect(wire.request).toEqual({
    mode: 'submit',
    intent: {
      version: 1,
      kind: 'reopen',
      taskId: root.id,
      requestId: expect.stringMatching(/\S/u),
      expectedToken: published.lifecycleToken,
      restoreToken: shown.token,
    },
  });
  expect(wire.storedIntent).toEqual(wire.request.intent);
  expect(wire.source).toBe('archive');
  return wire.request.intent;
}

for (const { at, state, group, lastReturn } of [
  { at: cutoff - 1, state: 'planned', group: 'Запланированы', lastReturn: null },
  {
    at: cutoff,
    state: 'backlog',
    group: 'Бэклог',
    lastReturn: { ...returnFact, endDate: oldEndDate, endUtc: cutoff },
  },
] as const) {
  test(`one click reopens an open archive row shown as ${state}`, async ({ page }) => {
    const overview = await openAssignedArchive(page, at);
    const archived = row(overview, group, root.title);
    await expect(archived.getByText('Архив', { exact: true })).toBeVisible();
    await expect(archived.locator('time')).toHaveText(lastReturn ? [lastReturn.endDate] : []);

    const published = await page.evaluate(async (id) => {
      const host = PluginAPI as typeof PluginAPI & {
        getWeeklyTaskOverview(query: { restoreTaskId: string }): Promise<{
          rows: unknown[];
          restorePreview: WeeklyRestorePreviewResult;
        }>;
      };
      return host.getWeeklyTaskOverview({ restoreTaskId: id });
    }, root.id);
    expect(published.rows).toEqual([
      expect.objectContaining({
        taskId: root.id,
        source: 'archive',
        state,
        lastReturn,
        writeAvailability: { available: true },
        availableActions: ['reopen'],
      }),
    ]);
    expect(published.restorePreview).toEqual({
      ok: true,
      value: {
        rootId: root.id,
        token: expect.stringMatching(/\S/u),
        participantIds: [root.id],
        participants: [
          {
            taskId: root.id,
            parentId: null,
            state: 'backlog',
            lastReturn,
            active: 'set',
            young: 'remove',
            old: 'keep',
          },
        ],
      },
    });
    expect((await snapshot(page)).requests).toEqual([]);

    const action = archived.getByRole('button', { name: reopen, exact: true });
    await expect(action).toBeEnabled({ timeout: 1_500 });
    await action.click();
    await expectRecentSubmit(page, 1);
    expect((await snapshot(page)).previews).toHaveLength(2);
    const active = row(overview, 'Бэклог', root.title);
    await expect(active.getByText('Архив', { exact: true })).toHaveCount(0);
    await expect(active.locator('time')).toHaveText(lastReturn ? [lastReturn.endDate] : []);
    await active.getByRole('button', { name: root.title, exact: true }).click();
    expect(await page.evaluate(() => window.weeklyActionHost.opened)).toEqual([root.id]);
    expect((await snapshot(page)).operations).toHaveLength(1);
    expect((await snapshot(page)).requests).toHaveLength(1);
  });
}

test('one click still reopens a cancelled archive row', async ({ page }) => {
  const overview = await openCancelledArchive(page);
  const archived = row(overview, 'Отменены', root.title);
  await expect(archived.getByText('Архив', { exact: true })).toBeVisible();
  await archived.getByRole('button', { name: reopen, exact: true }).click();
  await expectRecentSubmit(page, 1);
  const active = row(overview, 'Бэклог', root.title);
  await expect(active.getByText(returnFact.endDate, { exact: true })).toBeVisible();
  await active.getByRole('button', { name: root.title, exact: true }).click();
  expect(await page.evaluate(() => window.weeklyActionHost.opened)).toEqual([root.id]);
});

test('first confirmation after a rename shows the fresh child label before sending', async ({
  page,
}) => {
  const overview = await openArchive(page, true);
  const { parent, panel, apply } = await startTree(overview);
  const {
    previews: [shown],
  } = await snapshot(page);
  await page.evaluate((title) => {
    window.weeklyArchive.renameArchiveChild(title, 'both');
  }, renamed);

  await apply.click();
  await expect(parent.getByText(archiveChanged, { exact: true })).toBeVisible();
  const refreshed = await snapshot(page);
  expect(refreshed.previews.at(-1)?.participantIds).toEqual([root.id, child.id, kept.id]);
  expect(refreshed.previews.at(-1)?.token).not.toBe(shown!.token);
  expect(refreshed.requests).toEqual([]);
  expect(refreshed.operations).toEqual([]);
  await openNeighbor(page, overview);
  await expect(panel.getByText(renamed, { exact: true })).toBeVisible({ timeout: 1_500 });
  await expect(panel.getByText(child.title, { exact: true })).toHaveCount(0);

  await apply.click();
  const intent = await expectRecentSubmit(page, 1);
  expect(intent).toMatchObject({ restoreToken: refreshed.previews.at(-1)!.token });
  await expect(
    row(overview, 'Бэклог', root.title).getByRole('button', { name: root.title, exact: true }),
  ).toBeVisible();
  expect((await snapshot(page)).requests).toHaveLength(1);
});

for (const error of ['ambiguousRestore', 'staleTask'] as const) {
  test(`a fresh explicit confirmation replaces the ${error} archive request`, async ({ page }) => {
    const overview = await openArchive(page, true);
    const { parent, panel, apply } = await startTree(overview);
    await page.evaluate(() => {
      window.weeklyArchive.holdNextSubmit();
    });
    await apply.click();
    const previous = await expectRecentSubmit(page, 1);
    const changedEntries = await page.evaluate(
      ({ title, copies }) => {
        window.weeklyArchive.renameArchiveChild(title, copies);
        const { entries } = window.weeklyArchive.snapshot();
        window.weeklyArchive.releaseSubmit();
        return entries;
      },
      { title: renamed, copies: error === 'ambiguousRestore' ? 'young' : 'both' } as const,
    );

    await expect.poll(async () => (await snapshot(page)).rejections).toEqual([error]);
    expect(await snapshot(page)).toMatchObject({ entries: changedEntries, operations: [] });
    expect(await readReason(page, root.id)).toMatchObject({ fields: { intent: previous } });
    await openNeighbor(page, overview);
    await expect.soft(parent.getByText(rejected, { exact: true })).toBeVisible({ timeout: 1_500 });

    if (error === 'ambiguousRestore') {
      await page.evaluate((title) => {
        window.weeklyArchive.renameArchiveChild(title, 'both');
      }, renamed);
      await page.getByRole('button', { name: 'Обновить', exact: true }).click();
      await expect(
        row(overview, 'Закрыты', renamed).getByText(renamed, { exact: true }).first(),
      ).toBeVisible();
      expect
        .soft((await snapshot(page)).requests.map(({ request }) => request.mode))
        .toEqual(['submit']);
      await expect(apply).toBeEnabled({ timeout: 1_500 });
      if (!(await panel.getByText(renamed, { exact: true }).isVisible())) {
        await apply.click();
        await expect(panel.getByText(renamed, { exact: true })).toBeVisible();
      }
    } else {
      await expect(parent.getByText(archiveChanged, { exact: true })).toBeVisible();
    }
    const refreshed = await snapshot(page);
    const shown = refreshed.previews.at(-1)!;
    expect(shown.participantIds).toEqual([root.id, child.id, kept.id]);
    expect(previous).not.toMatchObject({ restoreToken: shown.token });
    expect(refreshed.requests.map(({ request }) => request.mode)).toEqual(['submit']);
    expect(await readReason(page, root.id)).toMatchObject({ fields: { intent: previous } });

    await apply.click();
    const current = await expectRecentSubmit(page, 2);
    expect(current).toMatchObject({ restoreToken: shown.token });
    expect(current.requestId).not.toBe(previous.requestId);
    await expect(
      row(overview, 'Бэклог', root.title).getByRole('button', { name: root.title, exact: true }),
    ).toBeVisible();
    const finished = await snapshot(page);
    expect(finished.operations.map(({ intent }) => intent)).toEqual([current]);
    expect(finished.requests.map(({ request }) => request.mode)).toEqual(['submit', 'submit']);
  });
}
