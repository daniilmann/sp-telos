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
const renamed = 'Сверить накладную по новой поставке';

function row(overview: Locator, group: string, title: string) {
  return overview
    .getByRole('region', { name: group, exact: true })
    .getByRole('listitem')
    .filter({ hasText: title });
}

function snapshot(page: Page) {
  return page.evaluate(() => window.weeklyArchive.snapshot());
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

test('checks the tree again after the archive copies agree and directs restoration to History', async ({
  page,
}) => {
  const overview = await openArchive(page, true);
  const parent = row(overview, 'Закрыты', root.title);
  const action = parent.getByRole('button', { name: reopen, exact: true });
  await page.evaluate((title) => {
    window.weeklyArchive.renameArchiveChild(title, 'young');
  }, renamed);

  await action.click();
  await expect(parent.getByRole('status')).toHaveText(
    'Актуальные данные восстановления недоступны.',
  );
  expect(await snapshot(page)).toMatchObject({ previews: [], requests: [], operations: [] });
  await openNeighbor(page, overview);

  const entries = await page.evaluate((title) => {
    window.weeklyArchive.renameArchiveChild(title, 'both');
    return window.weeklyArchive.snapshot().entries;
  }, renamed);
  await page.getByRole('button', { name: 'Обновить', exact: true }).click();
  await expect(row(overview, 'Закрыты', renamed).getByText('Архив', { exact: true })).toBeVisible();
  await action.click();
  await expect(parent.getByRole('status')).toHaveText(
    'Восстановите дерево задач в Истории приложения.',
  );
  expect(await snapshot(page)).toMatchObject({
    entries,
    previews: [
      {
        rootId: root.id,
        token: 'restore.archive-root.lifecycle-S-edited-edited.lifecycle-K',
        participantIds: [root.id, child.id, kept.id],
      },
    ],
    requests: [],
    operations: [],
  });
  expect(await readReason(page, root.id)).toBeUndefined();
});
