import { expect, test, type Locator, type Page } from '@playwright/test';
import type { WeeklyIntentRequest, WeeklyPriority } from '../../src/platform/weekly-task-api';
import {
  initialLifecycle,
  neighborLifecycle,
  neighborPriorityToken,
  openPriorityFollowup,
  storedPriorityIntent,
} from './weekly-priority-followup.fixture';
import {
  buildOverview,
  cutoff,
  firstPriorityToken,
  neighborId,
  neighborTitle,
  taskId,
  taskTitle,
  zone,
} from './weekly-task-overview.fixture';

const timezoneId = process.env.TZ ?? zone;
test.use({ timezoneId });
test.beforeAll(buildOverview);

const firstRef = { opId: 'priority-op-1', resultId: 'priority-result-1' };
const savedAt = cutoff - 17 * 60_000;
const current = {
  priority: 1,
  lifecycleToken: 'current-lifecycle',
  priorityToken: 'current-priority',
} as const;
const pendingMessage = 'Сохраняется…';
const supersededMessage = 'Изменение заменено';
const sent = (page: Page) =>
  page.evaluate(() => window.weeklyActionHost.sent.map(({ request }) => request));
const observedSaves = (page: Page) => page.evaluate(() => window.priorityFollowup.saves);
const snapshot = (page: Page) => page.evaluate(() => window.priorityFollowup.snapshot());
const choice = (row: Locator) => row.getByRole('combobox', { name: 'Приоритет', exact: true });
const receipt = (row: Locator) => row.getByRole('status').filter({ hasText: /^Сохранено в /u });
const retry = (row: Locator) => row.getByRole('button', { name: 'Повторить', exact: true });
const applyCurrent = (row: Locator) =>
  row.getByRole('button', { name: 'Применить текущий приоритет', exact: true });

function rowFor(overview: Locator, title = taskTitle) {
  return overview
    .getByRole('listitem')
    .filter({ has: overview.page().getByRole('button', { name: title, exact: true }) });
}

function submit(
  priority: WeeklyPriority,
  id = taskId,
  lifecycle = initialLifecycle,
  token = firstPriorityToken,
) {
  return {
    mode: 'submit',
    intent: {
      version: 1,
      kind: 'setPriority',
      taskId: id,
      priority,
      requestId: expect.stringMatching(/\S/u),
      expectedToken: lifecycle,
      expectedPriorityToken: token,
    },
  };
}

async function firstSubmission(page: Page, row: Locator, value: 1 | 2) {
  await choice(row).selectOption(String(value));
  await expect.poll(() => sent(page)).toEqual([submit(value)]);
  const [request] = await sent(page);
  if (!request) throw new Error('Expected the original priority submission');
  await expect.poll(() => storedPriorityIntent(page)).toEqual(request.intent);
  return request;
}

async function expectPending(page: Page, row: Locator) {
  await expect
    .poll(() => observedSaves(page))
    .toContainEqual({ ref: firstRef, state: { state: 'pending', sync: 'ok' } });
  await expect(row.getByRole('status').filter({ hasText: pendingMessage })).toBeVisible();
  await expect(receipt(row)).toHaveCount(0);
}

function savedMessage() {
  const time = new Intl.DateTimeFormat('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: timezoneId,
  }).format(savedAt);
  return `Сохранено в ${time}`;
}

async function interruptAfterCandidate(page: Page, row: Locator, replace = false) {
  await expectPending(page, row);
  await page.evaluate(
    ({ opId, time, replaceRevision }) => {
      const host = window.priorityFollowup;
      host.interruptTokenRead(
        replaceRevision
          ? { priority: 2, lifecycleToken: 'active-lifecycle', priorityToken: 'outside-priority' }
          : undefined,
      );
      host.confirm(opId, time);
    },
    { opId: firstRef.opId, time: savedAt, replaceRevision: replace },
  );
  await expect.poll(() => page.evaluate(() => window.priorityFollowup.interruptedReads)).toBe(1);
  expect(await observedSaves(page)).toContainEqual({
    ref: firstRef,
    state: { state: 'saved', sync: 'ok', resultId: firstRef.resultId, savedAt },
  });
}

async function refreshOverview(page: Page) {
  const reads = await page.evaluate(() => window.weeklyOverviewReads.length);
  await page.getByRole('button', { name: 'Обновить', exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.weeklyOverviewReads.length))
    .toBeGreaterThan(reads);
}

test('a temporary token read failure leaves the exact priority receipt recoverable', async ({
  page,
}) => {
  const row = rowFor(await openPriorityFollowup(page));
  const original = await firstSubmission(page, row, 2);
  await interruptAfterCandidate(page, row);
  await refreshOverview(page);
  await expect(choice(row)).toHaveValue('2');
  expect(await sent(page)).toEqual([original]);
  const recovery = retry(row);
  await expect(
    receipt(row).or(recovery).first(),
    'the same revision can still be confirmed after the token read recovers',
  ).toBeVisible({ timeout: 4_000 });
  if (await recovery.isVisible()) await recovery.click();
  await expect(receipt(row)).toHaveText(savedMessage());
  await expect.poll(() => storedPriorityIntent(page)).toBeUndefined();
  expect(await sent(page)).toEqual([original]);
});

test('a same-value foreign revision cannot receive a receipt after the token read fails', async ({
  page,
}) => {
  const row = rowFor(await openPriorityFollowup(page));
  const original = await firstSubmission(page, row, 2);
  await interruptAfterCandidate(page, row, true);
  await refreshOverview(page);
  const terminal = row.getByRole('status').filter({ hasText: supersededMessage });
  await expect(terminal.or(retry(row)).first()).toBeVisible();
  if (await retry(row).isVisible()) await retry(row).click();
  await expect(terminal).toBeVisible();
  await expect(choice(row)).toHaveValue('2');
  expect((await snapshot(page)).rows[taskId]?.priorityToken).toBe('outside-priority');
  await expect(receipt(row)).toHaveCount(0);
  expect(await sent(page)).toEqual([original]);
});

async function confirmFreshSubmit(page: Page, row: Locator, original: WeeklyIntentRequest) {
  const previous = { mode: 'reconcile', intent: original.intent };
  await expect(
    applyCurrent(row),
    'the displayed priority has one explicit apply action',
  ).toHaveCount(1, { timeout: 2_500 });
  await expect(choice(row)).toHaveValue(String(current.priority));
  await applyCurrent(row).click();
  await expect
    .poll(() => sent(page))
    .toEqual([
      previous,
      submit(current.priority, taskId, current.lifecycleToken, current.priorityToken),
    ]);
  const requests = await sent(page);
  const next = requests[1]?.intent;
  expect(next?.requestId).not.toBe(original.intent.requestId);
  await expect.poll(() => storedPriorityIntent(page)).toEqual(next);
  const ref = (await snapshot(page)).operations.find(
    ({ intent }) => intent.requestId === next?.requestId,
  )?.ref;
  if (!ref) throw new Error('Expected host acceptance of the new request');
  await page.evaluate(
    ({ ref, savedAt }) => {
      window.priorityFollowup.confirm(ref.opId, savedAt);
    },
    { ref, savedAt },
  );
  await expect(receipt(row)).toHaveText(savedMessage());
  await expect.poll(() => storedPriorityIntent(page)).toBeUndefined();
  expect(await sent(page)).toEqual(requests);
}

async function coldReconcile(page: Page, row: Locator, original: WeeklyIntentRequest) {
  const previous = { mode: 'reconcile', intent: original.intent };
  await expect.poll(() => storedPriorityIntent(page)).toEqual(original.intent);
  await retry(row).click();
  await expect.poll(() => sent(page)).toEqual([previous]);
  await expect(receipt(row)).toHaveCount(0);
}

async function expectNeighborAccess(page: Page, overview: Locator) {
  const neighbor = rowFor(overview, neighborTitle);
  await neighbor.getByRole('button', { name: neighborTitle, exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.weeklyActionHost.opened))
    .toEqual([neighborId]);
  await neighbor.getByRole('button', { name: 'Связи задачи' }).click({ trial: true });
  return neighbor;
}

test('cold staleTask allows an explicit submit of the displayed priority', async ({ page }) => {
  const before = rowFor(await openPriorityFollowup(page));
  await page.evaluate((row) => {
    window.priorityFollowup.reviseOnSubmit(row);
  }, current);
  const original = await firstSubmission(page, before, 2);
  await expect(before.getByRole('status').filter({ hasText: 'Запрос отклонён' })).toBeVisible();
  const host = await snapshot(page);
  expect(host.rejected).toEqual([original.intent]);
  const overview = await openPriorityFollowup(page, host);
  const row = rowFor(overview);
  await coldReconcile(page, row, original);
  const neighbor = await expectNeighborAccess(page, overview);
  await expect(choice(neighbor)).toBeEnabled();
  await confirmFreshSubmit(page, row, original);
});

test('cold accepted then superseded allows an explicit submit of the displayed priority', async ({
  page,
}) => {
  const before = rowFor(await openPriorityFollowup(page));
  const original = await firstSubmission(page, before, 1);
  await expectPending(page, before);
  await page.evaluate(
    ({ opId, time, current }) => {
      const host = window.priorityFollowup;
      host.confirm(opId, time);
      host.revise(2, current.lifecycleToken, 'intermediate-priority');
      host.revise(current.priority, current.lifecycleToken, current.priorityToken);
    },
    { opId: firstRef.opId, time: savedAt, current },
  );
  const overview = await openPriorityFollowup(page, await snapshot(page));
  const row = rowFor(overview);
  await coldReconcile(page, row, original);
  await expect
    .poll(() => observedSaves(page))
    .toEqual([{ ref: firstRef, state: { state: 'superseded', sync: 'ok' } }]);
  const neighbor = await expectNeighborAccess(page, overview);
  await expect(choice(neighbor)).toBeEnabled();
  await confirmFreshSubmit(page, row, original);
});

test('cold accepted then unknown still retries the same accepted operation', async ({ page }) => {
  const before = rowFor(await openPriorityFollowup(page));
  const original = await firstSubmission(page, before, 1);
  await expectPending(page, before);
  const row = rowFor(await openPriorityFollowup(page, await snapshot(page)));
  await page.evaluate(() => {
    window.priorityFollowup.unknownOnNextSaveRead();
  });
  await coldReconcile(page, row, original);
  await expect
    .poll(() => observedSaves(page))
    .toEqual([{ ref: firstRef, state: { state: 'unknown', sync: 'ok' } }]);
  await expect(
    row.getByRole('status').filter({ hasText: 'Подтверждение недоступно' }),
  ).toBeVisible();
  await expect(applyCurrent(row)).toHaveCount(1);
  expect(await sent(page)).toEqual([{ mode: 'reconcile', intent: original.intent }]);
  await retry(row).click();
  await expectPending(page, row);
  await page.evaluate(
    ({ opId, time }) => {
      window.priorityFollowup.confirm(opId, time);
    },
    {
      opId: firstRef.opId,
      time: savedAt,
    },
  );
  await expect(receipt(row)).toHaveText(savedMessage());
  await expect.poll(() => storedPriorityIntent(page)).toBeUndefined();
  expect(await sent(page)).toEqual([{ ...original, mode: 'reconcile' }]);
});

test('the neighbor can submit priority while only the draft list is pending', async ({ page }) => {
  const initial = await openPriorityFollowup(page);
  await expect(choice(rowFor(initial, neighborTitle))).toBeEnabled();
  const primary = rowFor(initial);
  const original = await firstSubmission(page, primary, 1);
  await expectPending(page, primary);
  const overview = await openPriorityFollowup(page, await snapshot(page), true);
  const neighbor = await expectNeighborAccess(page, overview);
  const held = () => page.evaluate(() => window.priorityList.held);
  await expect.poll(held).toBeGreaterThan(0);
  expect(await storedPriorityIntent(page)).toEqual(original.intent);
  expect(await storedPriorityIntent(page, neighborId)).toBeUndefined();
  expect(await sent(page)).toEqual([]);
  try {
    await expect(
      choice(neighbor),
      'the neighbor can choose during the pending list read',
    ).toBeEnabled({
      timeout: 2_500,
    });
    await choice(neighbor).selectOption('3');
    await expect
      .poll(() => sent(page))
      .toEqual([submit(3, neighborId, neighborLifecycle, neighborPriorityToken)]);
    const [submission] = await sent(page);
    await expect.poll(() => storedPriorityIntent(page, neighborId)).toEqual(submission?.intent);
    expect(await held()).toBeGreaterThan(0);
    expect(await storedPriorityIntent(page)).toEqual(original.intent);
  } finally {
    await page.evaluate(() => {
      window.priorityList.release();
    });
  }
  await expect(retry(rowFor(overview))).toBeVisible();
  expect(await storedPriorityIntent(page)).toEqual(original.intent);
  expect(await sent(page)).toEqual([
    submit(3, neighborId, neighborLifecycle, neighborPriorityToken),
  ]);
});
