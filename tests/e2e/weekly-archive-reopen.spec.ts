import { expect, test, type Locator, type Page } from '@playwright/test';
import { readReason } from './weekly-reason-storage';
import {
  child,
  kept,
  neighbor,
  openArchive,
  returnFact,
  root,
  rootToken,
} from './weekly-archive-reopen.fixture';
import { buildOverview, zone } from './weekly-task-overview.fixture';

test.use({ timezoneId: process.env.TZ ?? zone });
test.beforeAll(buildOverview);

const reopen = 'Открыть снова';
const saved = /^Сохранено в /u;

function taskRow(overview: Locator, group: string, task: { title: string }) {
  return overview
    .getByRole('region', { name: group, exact: true })
    .getByRole('listitem')
    .filter({ hasText: task.title });
}

function snapshot(page: Page) {
  return page.evaluate(() => window.weeklyArchive.snapshot());
}

async function startReopen(overview: Locator) {
  const row = taskRow(overview, 'Закрыты', root);
  await expect(row.getByText('Архив', { exact: true })).toBeVisible();
  await expect(row.getByText(returnFact.endDate, { exact: true })).toBeVisible();
  const action = row.getByRole('button', { name: reopen, exact: true });
  await expect(action, 'the closed archive row offers the published reopen action').toBeEnabled({
    timeout: 1_500,
  });
  await action.click();
}

async function expectSubmits(
  page: Page,
  expectedTokens: readonly string[],
  restoreTokens: readonly string[],
) {
  const submits = async () =>
    (await snapshot(page)).requests.filter(({ request }) => request.mode === 'submit');
  await expect.poll(submits).toHaveLength(expectedTokens.length);
  const observed = await submits();
  for (const [index, wire] of observed.entries()) {
    expect(wire).toEqual({
      request: {
        mode: 'submit',
        intent: {
          version: 1,
          taskId: root.id,
          kind: 'reopen',
          requestId: expect.stringMatching(/\S/u),
          expectedToken: expectedTokens[index],
          restoreToken: restoreTokens[index],
        },
      },
      messageId: expect.stringMatching(/\S/u),
      storedIntent: wire.request.intent,
      source: 'archive',
    });
  }
  return observed;
}

const rootResult = {
  taskId: root.id,
  parentId: null,
  state: 'backlog',
  lastReturn: returnFact,
  active: 'set',
  young: 'remove',
  old: 'keep',
};
const childResult = {
  taskId: child.id,
  parentId: root.id,
  state: 'backlog',
  lastReturn: null,
  active: 'set',
  young: 'remove',
  old: 'remove',
};
const keptResult = {
  taskId: kept.id,
  parentId: root.id,
  state: 'backlog',
  lastReturn: null,
  active: 'keep',
  young: 'keep',
  old: 'keep',
};

test('one click reopens a closed archive row with the published preview and waits for exact confirmation', async ({
  page,
}) => {
  const overview = await openArchive(page);
  expect((await snapshot(page)).previews).toEqual([]);
  await startReopen(overview);

  const restoreToken = 'restore.archive-root';
  await expect
    .poll(async () => (await snapshot(page)).previews)
    .toEqual([
      {
        rootId: root.id,
        token: restoreToken,
        participantIds: [root.id],
        participants: [rootResult],
      },
    ]);
  const [submitted] = await expectSubmits(page, [rootToken], [restoreToken]);
  const returned = taskRow(overview, 'Бэклог', root);
  await expect(returned.getByText(returnFact.endDate, { exact: true })).toBeVisible();
  await expect(taskRow(overview, 'Закрыты', root)).toHaveCount(0);
  await returned.getByRole('button', { name: root.title, exact: true }).click();
  expect(await page.evaluate(() => window.weeklyActionHost.opened)).toEqual([root.id]);

  await page.evaluate(() => {
    window.weeklyArchive.offerReceipt();
  });
  await expect.poll(() => page.evaluate(() => window.weeklyArchive.applications)).toBe(1);
  await expect(returned.getByText(saved)).toHaveCount(0);
  expect(await readReason(page, root.id)).toMatchObject({
    fields: { intent: submitted!.request.intent },
  });

  await page.evaluate(() => {
    window.weeklyArchive.releaseReceipt();
  });
  await expect(returned.getByText(saved)).toBeVisible();
  await expect.poll(() => readReason(page, root.id)).toBeUndefined();
  expect((await snapshot(page)).requests).toEqual([submitted]);
});

test('points an archive tree to History without restoring any participant', async ({ page }) => {
  const overview = await openArchive(page, true);
  const { entries, previews } = await snapshot(page);
  expect(previews).toEqual([]);
  await startReopen(overview);

  const parent = taskRow(overview, 'Закрыты', root);
  await expect(parent.getByRole('status')).toHaveText(
    'Восстановите дерево задач в Истории приложения.',
  );
  await expect(
    overview.getByRole('region', { name: 'Состав задач для восстановления' }),
  ).toHaveCount(0);
  await expect(parent.getByRole('button', { name: 'Применить', exact: true })).toHaveCount(0);

  for (const task of [root, child]) {
    await expect(
      taskRow(overview, 'Закрыты', task).getByText('Архив', { exact: true }),
    ).toBeVisible();
    await expect(taskRow(overview, 'Бэклог', task)).toHaveCount(0);
  }
  await expect(parent.getByText(returnFact.endDate, { exact: true })).toBeVisible();
  for (const task of [neighbor, kept]) {
    await taskRow(overview, 'Бэклог', task)
      .getByRole('button', { name: task.title, exact: true })
      .click();
  }
  expect(await page.evaluate(() => window.weeklyActionHost.opened)).toEqual([neighbor.id, kept.id]);
  expect(await snapshot(page)).toMatchObject({
    entries,
    previews: [
      {
        rootId: root.id,
        token: 'restore.archive-root.lifecycle-S.lifecycle-K',
        participantIds: [root.id, child.id, kept.id],
        participants: [rootResult, childResult, keptResult],
      },
    ],
    requests: [],
    operations: [],
  });
  for (const { id } of [root, child, kept]) expect(await readReason(page, id)).toBeUndefined();
});

test('the same archive row remains readable in the legacy .6 overview without a reopen action', async ({
  page,
}) => {
  const overview = await openArchive(page, false, undefined, true);
  const row = overview.getByRole('listitem').filter({ hasText: root.title });
  await expect(row.getByText(root.title, { exact: true })).toBeVisible();
  await expect(row.getByText('Архив', { exact: true })).toBeVisible();
  await expect(row.getByRole('button', { name: reopen, exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => window.weeklyActionHost.sent)).toEqual([]);
});
