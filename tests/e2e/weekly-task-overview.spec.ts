import { expect, test, type Page } from '@playwright/test';
import type { WeeklyState } from '../../src/platform/weekly-task-api';
import {
  abortNextIntentRetirement,
  abortNextReasonRead,
  readReason,
  reason as storedReason,
  seedReason,
  token as storedToken,
} from './weekly-reason-storage';
import {
  buildOverview,
  cutoff,
  newEndDate,
  oldEndDate,
  openOverview,
  returnDate,
  returnReason,
  taskId,
  taskTitle,
  uncertain,
  weekMs,
  zone,
} from './weekly-task-overview.fixture';

test.use({ timezoneId: zone });
test.beforeAll(buildOverview);

for (const timeStatus of ['confirmed', 'localEstimate', 'crossesWeekBoundary'] as const) {
  test(`shows the week and return date with the right certainty (${timeStatus})`, async ({
    page,
  }) => {
    const overview = await openOverview(page, timeStatus);
    const row = overview.getByRole('listitem').filter({ hasText: taskTitle });
    await expect(row.getByText(returnDate)).toBeVisible();
    await expect(row.getByText(returnReason)).toBeVisible();

    const weekNotice = overview.getByText(uncertain).and(overview.locator(':scope :not(li, li *)'));
    const rowNotice = row.getByText(uncertain);
    if (timeStatus === 'confirmed') {
      await expect(weekNotice).toHaveCount(0);
      await expect(rowNotice).toHaveCount(0);
    } else {
      await expect
        .soft(weekNotice, 'the week or its cutoff is visibly provisional')
        .toBeVisible({ timeout: 500 });
      await expect
        .soft(rowNotice, 'the task row marks the return date as provisional')
        .toBeVisible({ timeout: 500 });
    }
  });
}

for (const boundaryResponse of ['fresh', 'stale', 'error'] as const) {
  test(`advances the open overview at the cutoff (${boundaryResponse} first read)`, async ({
    page,
  }) => {
    const overview = await openOverview(page, 'confirmed', boundaryResponse);
    const reads = () => page.evaluate(() => window.weeklyOverviewReads);
    await page.clock.runFor(cutoff - (await page.evaluate(() => Date.now())) - 1);
    expect(await reads()).toEqual(['old week']);
    await page.clock.runFor(2);

    const firstResult = { fresh: 'new week', stale: 'old week', error: 'read error' }[
      boundaryResponse
    ];
    const expectedReads = ['old week', firstResult];
    expect((await reads()).slice(0, 2)).toEqual(expectedReads);
    if (boundaryResponse !== 'fresh') expectedReads.push('new week');

    // Allow delayed recovery under virtual time, then check for duplicate reads.
    await page.clock.runFor(60_000);
    await expect
      .soft(overview.getByText(newEndDate), 'the open overview shows the new week')
      .toBeVisible({ timeout: 500 });
    await page.clock.runFor(60_000);
    expect(await reads(), 'one retry after a stale or failed read, none after success').toEqual(
      expectedReads,
    );
  });
}

const activeGroups = {
  backlog: 'Бэклог',
  planned: 'Запланированы',
  closed: 'Закрыты',
  cancelled: 'Отменены',
} as const;

async function openActiveRow(page: Page, state: WeeklyState) {
  const token = `host-${state}-${crypto.randomUUID()}`;
  const overview = await openOverview(page, 'confirmed', 'fresh', { state, token });
  const row = overview
    .getByRole('region', { name: activeGroups[state], exact: true })
    .getByRole('listitem')
    .filter({ hasText: taskTitle });
  await expect(row.getByRole('button', { name: taskTitle, exact: true })).toBeVisible();
  return { overview, row, token, sent: () => page.evaluate(() => window.weeklyActionHost.sent) };
}

async function expectSingleSubmit(page: Page, intent: Record<string, unknown>) {
  await expect
    .poll(() => page.evaluate(() => window.weeklyActionHost.sent), {
      message: 'one weekly submit reaches the host sender',
    })
    .toEqual([
      {
        messageId: expect.stringMatching(/\S/u),
        request: {
          mode: 'submit',
          intent: { version: 1, taskId, requestId: expect.stringMatching(/\S/u), ...intent },
        },
      },
    ]);
}

test('active sender control: one ordinary plan click submits the displayed week', async ({
  page,
}) => {
  const { row, token } = await openActiveRow(page, 'backlog');
  await row.getByRole('button', { name: 'В план на эту неделю', exact: true }).click();
  await expectSingleSubmit(page, {
    kind: 'plan',
    expectedToken: token,
    week: { startUtc: cutoff - weekMs, endUtc: cutoff, endDate: oldEndDate, zone },
  });
});

for (const [state, kind, label] of [
  ['backlog', 'close', 'Завершить'],
  ['planned', 'close', 'Завершить'],
  ['closed', 'reopen', 'Открыть снова'],
  ['cancelled', 'reopen', 'Открыть снова'],
] as const) {
  test(`active direct action: one ${kind} click from ${state}`, async ({ page }) => {
    const { row, token, sent } = await openActiveRow(page, state);
    expect(await sent()).toEqual([]);
    const action = row.getByRole('button', { name: label, exact: true });
    await expect(action, `the active ${state} row offers ${label}`).toBeEnabled({ timeout: 1_000 });
    await action.click();
    await expectSingleSubmit(page, { kind, expectedToken: token });
  });
}

for (const [state, kind, label, reason] of [
  ['planned', 'unplan', 'Снять с плана', '  Поставку перенесли до среды  '],
  ['planned', 'cancel', 'Отменить задачу', '  Заказчик отменил встречу  '],
  ['backlog', 'cancel', 'Отменить задачу', '  Встречу уже провела коллега  '],
] as const) {
  test(`active reason form: ${kind} from ${state} keeps the input on a late result`, async ({
    page,
  }) => {
    const { overview, row, token, sent } = await openActiveRow(page, state);
    const action = row.getByRole('button', { name: label, exact: true });
    await expect(action, `the active ${state} row offers ${label}`).toBeEnabled({ timeout: 1_000 });
    await action.click();

    const reasonField = overview.getByRole('textbox', { name: /причин/iu });
    const form = overview.locator('form').filter({
      has: page.getByRole('textbox', { name: /причин/iu }),
    });
    const submit = form.locator('button[type="submit"], button:not([type])');
    await expect(form).toHaveCount(1);
    await expect(reasonField).toHaveValue('');
    await expect(submit).toHaveCount(1);
    if (kind === 'cancel') {
      await expect(
        form.getByText(/обязательств|перед кем|кому.*(?:сообщить|предупредить)/iu),
      ).toBeVisible();
    }
    expect(await sent()).toEqual([]);
    await reasonField.fill('   ');
    if (await submit.isEnabled()) await submit.click();
    expect(await sent()).toEqual([]);
    await reasonField.fill(reason);
    await submit.click();
    await expectSingleSubmit(page, { kind, expectedToken: token, reason });

    await expect
      .poll(() => page.evaluate(() => window.weeklyActionHost.saveReads))
      .toEqual([{ opId: 'host-op', resultId: 'host-result' }]);
    const currentReason = 'Другой клиент пересмотрел недельный план';
    await page.evaluate(
      ({ token, reason }) => {
        window.weeklyActionHost.reviseRow(token, reason);
      },
      {
        token: `${token}-revised`,
        reason: currentReason,
      },
    );
    await page.getByRole('button', { name: 'Обновить', exact: true }).first().click();
    await expect(row.getByText(currentReason, { exact: false })).toBeVisible();
    await page.evaluate(() => {
      window.weeklyActionHost.finishSave();
    });

    await row.getByRole('button', { name: taskTitle, exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.weeklyActionHost.opened)).toEqual([taskId]);
    if (!(await reasonField.isVisible())) await action.click();
    await expect(reasonField).toHaveValue(reason);
    await expect(row.getByText(returnDate, { exact: true })).toBeVisible();
    await expect(row.getByText(returnReason, { exact: false })).toBeVisible();
    await expectSingleSubmit(page, { kind, expectedToken: token, reason });
  });
}

test('cold reason form waits for its draft while the row, plan and navigation are ready', async ({
  page,
}) => {
  const overview = await openOverview(
    page,
    'confirmed',
    'fresh',
    { state: 'backlog', token: storedToken },
    (browser) => seedReason(browser, taskId, true),
  );
  const cancel = overview.getByRole('button', { name: 'Отменить задачу', exact: true });
  const form = overview.getByRole('textbox', { name: /причин/iu });
  await expect(overview.getByRole('button', { name: 'В план на эту неделю' })).toBeEnabled();
  await overview.getByRole('button', { name: taskTitle }).click();
  await expect.poll(() => page.evaluate(() => window.weeklyActionHost.opened)).toEqual([taskId]);
  await expect(cancel).toHaveCount(0);
  await expect(form).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event('release-draft-read')));
  await expect(form).toHaveValue(storedReason);
  await form.fill('Изменённая причина');
  await expect
    .poll(() => readReason(page, taskId))
    .toMatchObject({
      fields: {
        input: { id: 'existing', expectedToken: storedToken, reason: 'Изменённая причина' },
      },
    });
  expect(await page.evaluate(() => window.weeklyActionHost.sent)).toEqual([]);
});

test('cold local reason is shown by task ID and follows the returning row', async ({ page }) => {
  const overview = await openOverview(
    page,
    'confirmed',
    'fresh',
    { state: 'backlog', token: storedToken, missing: true },
    (browser) => seedReason(browser, taskId),
  );
  const local = overview.getByRole('region', { name: 'Локальные недельные черновики' });
  await expect(local.getByText(taskId, { exact: true })).toBeVisible();
  await expect(local.getByText(storedReason.trim(), { exact: true })).toBeVisible();
  await expect(local.getByRole('button')).toHaveCount(0);
  await page.evaluate(() => {
    window.weeklyActionHost.setRowVisible(true);
  });
  await page.getByRole('button', { name: 'Обновить', exact: true }).first().click();
  await expect(overview.getByRole('textbox', { name: /причин/iu })).toHaveValue(storedReason);
  await expect(local).toHaveCount(0);
  expect(await page.evaluate(() => window.weeklyActionHost.sent)).toEqual([]);
});

test('cold reason form waits through a temporary draft read failure', async ({ page }) => {
  const overview = await openOverview(
    page,
    'confirmed',
    'fresh',
    { state: 'backlog', token: storedToken },
    async (browser) => {
      await seedReason(browser, taskId);
      await abortNextReasonRead(browser, taskId);
    },
  );
  const cancel = overview.getByRole('button', { name: 'Отменить задачу', exact: true });
  const form = overview.getByRole('textbox', { name: /причин/iu });
  await expect(overview.getByText('Не удалось прочитать локальные черновики.')).toBeVisible();
  await expect(overview.getByRole('button', { name: 'В план на эту неделю' })).toBeEnabled();
  await overview.getByRole('button', { name: taskTitle }).click();
  await expect.poll(() => page.evaluate(() => window.weeklyActionHost.opened)).toEqual([taskId]);
  await expect.soft(cancel).toHaveCount(0, { timeout: 500 });
  await expect(form).toHaveCount(0);

  await page.getByRole('button', { name: 'Обновить', exact: true }).first().click();
  await expect(form).toHaveValue(storedReason);
  await form.fill('Причина после сбоя чтения');
  await expect
    .poll(() => readReason(page, taskId))
    .toMatchObject({
      fields: {
        input: { id: 'existing', expectedToken: storedToken, reason: 'Причина после сбоя чтения' },
      },
    });
});

test('aborted intent retirement shows an actionable retry for the same command', async ({
  page,
}) => {
  const { row, sent } = await openActiveRow(page, 'planned');
  await row.getByRole('button', { name: 'Отменить задачу', exact: true }).click();
  const field = row.getByRole('textbox', { name: /причин/iu });
  await field.fill('Первоначальная причина');
  await row.getByRole('button', { name: 'Отменить задачу', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.weeklyActionHost.saveReads)).toHaveLength(1);
  const original = await sent();
  await field.fill('Уточнённая причина');
  await expect
    .poll(() => readReason(page, taskId))
    .toMatchObject({
      fields: {
        intent: original[0]?.request.intent,
        input: { reason: 'Уточнённая причина' },
      },
    });
  const before = await readReason(page, taskId);
  await abortNextIntentRetirement(page, taskId);
  await page.evaluate(() => {
    window.weeklyActionHost.finishSave(true);
  });

  const warning = row.getByText('Не удалось удалить локальный черновик.');
  const retry = row.getByRole('button', { name: 'Повторить', exact: true });
  await expect(warning).toBeVisible({ timeout: 2_000 });
  await expect(retry).toBeEnabled();
  expect(await readReason(page, taskId)).toEqual(before);
  await retry.click();
  await expect
    .poll(() => readReason(page, taskId))
    .toMatchObject({
      fields: { input: { reason: 'Уточнённая причина' } },
    });
  expect(await readReason(page, taskId)).not.toHaveProperty('fields.intent');
  await expect(field).toHaveValue('Уточнённая причина');
  await expect(warning).toHaveCount(0);
  await expect(row.getByText(/^Сохранено/u)).toHaveCount(0);
  expect(await sent()).toEqual(original);
});
