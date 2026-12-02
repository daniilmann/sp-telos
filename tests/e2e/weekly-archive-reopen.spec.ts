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
const previewName = /восстанов|открыть снова|переоткры|состав задач/iu;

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

function previewPanel(page: Page) {
  return page
    .getByRole('dialog', { name: previewName })
    .or(page.getByRole('region', { name: previewName }));
}

function confirmButton(panel: Locator) {
  return panel.getByRole('button', { name: /открыть снова|восстановить|применить|подтвердить/iu });
}

async function expectVisibleMembers(
  panel: Locator,
  members: readonly { task: { title: string; id: string }; effect: RegExp }[],
) {
  await expect(panel).toBeVisible();
  const rows = panel
    .getByRole('listitem')
    .or(panel.getByRole('row').filter({ has: panel.page().getByRole('cell') }));
  await expect(rows).toHaveCount(members.length);
  for (const [index, { task, effect }] of members.entries()) {
    const row = rows.nth(index);
    await expect(
      row
        .getByText(task.title, { exact: true })
        .or(row.getByText(task.id, { exact: true }))
        .first(),
    ).toBeVisible();
    await expect(row).toContainText(effect);
  }
  await expect(confirmButton(panel)).toHaveCount(1);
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

const restoredEffect = /восстанов|переоткры|открыть|верн[её]т|бэклог/iu;
const keptEffect = /без измен|остав|сохран|уже актив/iu;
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

  const restoreToken = 'restore-archive-root';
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

test('shows every archive tree participant before confirmation and reconciles the active result after reload', async ({
  page,
}) => {
  let overview = await openArchive(page, true);
  await expect(
    taskRow(overview, 'Закрыты', child).getByText('Архив', { exact: true }),
  ).toBeVisible();
  for (const task of [kept, neighbor]) {
    const card = taskRow(overview, 'Бэклог', task).getByRole('button', {
      name: task.title,
      exact: true,
    });
    await expect(card).toBeEnabled();
  }
  expect((await snapshot(page)).previews).toEqual([]);
  await startReopen(overview);
  const panel = previewPanel(page);
  const treeToken = 'restore-archive-root.lifecycle-S.lifecycle-K';
  await expect
    .poll(async () => (await snapshot(page)).previews)
    .toEqual([
      {
        rootId: root.id,
        token: treeToken,
        participantIds: [root.id, child.id, kept.id],
        participants: [rootResult, childResult, keptResult],
      },
    ]);
  await expectVisibleMembers(panel, [
    { task: root, effect: restoredEffect },
    { task: child, effect: restoredEffect },
    { task: kept, effect: keptEffect },
  ]);
  expect((await snapshot(page)).requests).toEqual([]);
  await confirmButton(panel).click();
  const [submitted] = await expectSubmits(page, [rootToken], [treeToken]);

  const expectActiveTree = async () => {
    for (const task of [root, child, kept, neighbor]) {
      await expect(taskRow(overview, 'Бэклог', task)).toBeVisible();
    }
    await expect(
      taskRow(overview, 'Бэклог', root).getByText(returnFact.endDate, { exact: true }),
    ).toBeVisible();
  };
  await expectActiveTree();
  const beforeRefresh = (await snapshot(page)).reads.length;
  await page.getByRole('button', { name: 'Обновить', exact: true }).first().click();
  await expect.poll(async () => (await snapshot(page)).reads.length).toBeGreaterThan(beforeRefresh);
  await expect
    .poll(async () =>
      (await snapshot(page)).reads.at(-1)?.map(({ taskId, source }) => ({ taskId, source })),
    )
    .toEqual([root, child, kept, neighbor].map(({ id: taskId }) => ({ taskId, source: 'active' })));

  overview = await openArchive(page, true, await snapshot(page));
  await expectActiveTree();
  const returned = taskRow(overview, 'Бэклог', root);
  await returned.getByRole('button', { name: 'Повторить', exact: true }).click();
  await expect
    .poll(async () => (await snapshot(page)).requests)
    .toEqual([
      submitted,
      {
        messageId: expect.stringMatching(/\S/u),
        request: { mode: 'reconcile', intent: submitted!.request.intent },
        storedIntent: submitted!.request.intent,
        source: 'active',
      },
    ]);
  expect((await snapshot(page)).operations).toHaveLength(1);
  expect((await snapshot(page)).requests[1]?.messageId).not.toBe(submitted!.messageId);
  await page.evaluate(() => {
    window.weeklyArchive.offerReceipt();
    window.weeklyArchive.releaseReceipt();
  });
  await expect(returned.getByText(saved)).toBeVisible();
  await expect.poll(() => readReason(page, root.id)).toBeUndefined();

  await taskRow(overview, 'Бэклог', neighbor)
    .getByRole('button', { name: neighbor.title, exact: true })
    .click();
  await taskRow(overview, 'Бэклог', kept)
    .getByRole('button', { name: kept.title, exact: true })
    .click();
  expect(await page.evaluate(() => window.weeklyActionHost.opened)).toEqual([neighbor.id, kept.id]);

  await page.evaluate(() => {
    window.weeklyArchive.rearchiveWithoutKeptChild();
  });
  await page.getByRole('button', { name: 'Обновить', exact: true }).first().click();
  await startReopen(overview);
  const nextToken = 'restore-new-archive-R.new-archive-S';
  await expect
    .poll(async () => (await snapshot(page)).previews.at(-1))
    .toEqual({
      rootId: root.id,
      token: nextToken,
      participantIds: [root.id, child.id],
      participants: [rootResult, { ...childResult, old: 'keep' }],
    });
  await expectVisibleMembers(panel, [
    { task: root, effect: restoredEffect },
    { task: child, effect: restoredEffect },
  ]);
  expect((await snapshot(page)).operations).toHaveLength(1);
  expect((await snapshot(page)).requests).toHaveLength(2);
  await confirmButton(panel).click();
  const [, next] = await expectSubmits(page, [rootToken, 'new-archive-R'], [treeToken, nextToken]);
  expect(next!.request.intent.requestId).not.toBe(submitted!.request.intent.requestId);
  await expectActiveTree();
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
