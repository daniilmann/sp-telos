import { expect, test, type Locator, type Page } from '@playwright/test';
import type { WeeklyIntentRequest, WeeklyReturnFact } from '../../src/platform/weekly-task-api';
import {
  currentWeek,
  laterToken,
  openReturnReasonOverview,
  previousReturn,
  returned,
  startToken,
} from './weekly-return-reason.fixture';
import { buildOverview, taskId, taskTitle, zone } from './weekly-task-overview.fixture';

test.use({ timezoneId: process.env.TZ ?? zone });
test.beforeAll(buildOverview);

const draftText = 'Поставку перенесли на четверг';
const revisedText = 'Поставку перенесли на пятницу';
const savedStatus = /^Сохранено(?:\s|$)/u;

const requests = (page: Page) => page.evaluate(() => window.returnReasonHost.requests);
const receipts = (page: Page) => page.evaluate(() => window.returnReasonHost.accepted);
const readSaveStates = (page: Page) => page.evaluate(() => window.returnReasonHost.saveReads);
const reasonAction = (row: Locator) => row.getByRole('button', { name: /причин/iu });

function reasonInput(overview: Locator) {
  const field = overview.getByRole('textbox', { name: /причин/iu });
  const form = field.locator('xpath=ancestor::form[1]');
  const submit = form.locator('button[type="submit"], button:not([type])');
  return { field, form, submit };
}

async function openReason(row: Locator, overview: Locator) {
  const action = reasonAction(row);
  await expect(action, 'the published setReturnReason opens the input in one click').toBeEnabled({
    timeout: 1_500,
  });
  await action.click();
  const input = reasonInput(overview);
  await expect(input.field).toBeVisible();
  await expect(input.submit).toHaveCount(1);
  return input;
}

async function expectReturn(row: Locator, fact: WeeklyReturnFact) {
  const date = row.locator(`time[datetime="${fact.endDate}"]`);
  await expect(date).toHaveText(fact.endDate);
  if (fact.reason) await expect(date.locator('..')).toContainText(fact.reason);
}

async function expectSubmit(
  page: Page,
  expected: Omit<WeeklyIntentRequest['intent'], 'version' | 'taskId' | 'requestId'> &
    Record<string, unknown>,
  count: number,
) {
  await expect.poll(() => requests(page)).toHaveLength(count);
  const sent = await requests(page);
  expect(sent[count - 1]).toEqual({
    messageId: expect.stringMatching(/\S/u),
    request: {
      mode: 'submit',
      intent: { version: 1, taskId, requestId: expect.stringMatching(/\S/u), ...expected },
    },
  });
  expect(new Set(sent.map(({ request }) => request.intent.requestId)).size).toBe(count);
  const accepted = await receipts(page);
  expect(accepted).toHaveLength(count);
  expect(new Set(accepted.map(({ ref }) => ref.opId)).size).toBe(count);
  expect(new Set(accepted.map(({ ref }) => ref.resultId)).size).toBe(count);
  return accepted[count - 1]!.ref;
}

async function confirmLastOperation(
  page: Page,
  row: Locator,
  ref: Awaited<ReturnType<typeof expectSubmit>>,
) {
  await expect
    .poll(() => readSaveStates(page))
    .toContainEqual({
      ref,
      value: { state: 'pending', sync: 'ok' },
    });
  await expect(row.getByRole('status').filter({ hasText: savedStatus })).toHaveCount(0);
  await page.evaluate(() => {
    window.returnReasonHost.confirmLastOperation();
  });
  await expect
    .poll(async () => (await readSaveStates(page)).at(-1))
    .toEqual({
      ref,
      value: { state: 'saved', sync: 'ok', resultId: ref.resultId, savedAt: expect.any(Number) },
    });
  await expect(row.getByRole('status').filter({ hasText: savedStatus })).toBeVisible();
}

async function deliverReturn(page: Page, fact: WeeklyReturnFact | null) {
  await page.evaluate((next) => {
    window.returnReasonHost.deliverReturn(next);
  }, fact);
  await page.getByRole('button', { name: 'Обновить', exact: true }).first().click();
}

for (const archived of [false, true]) {
  test(`saves and edits the reason on a dated ${archived ? 'archived' : 'active'} return`, async ({
    page,
  }) => {
    const { overview, row } = await openReturnReasonOverview(page, { archived });
    await expectReturn(row, returned);
    if (archived) await expect(row.getByText('Архив', { exact: true })).toBeVisible();

    const { field, submit } = await openReason(row, overview);
    await expect(field).toHaveValue('');
    await field.fill('   ');
    if (await submit.isEnabled()) await submit.click();
    expect(await requests(page)).toEqual([]);
    await field.fill(draftText);
    expect(await requests(page)).toEqual([]);
    await submit.click();
    const first = await expectSubmit(
      page,
      {
        kind: 'setReturnReason',
        expectedToken: startToken,
        assignmentId: returned.assignmentId,
        reason: draftText,
      },
      1,
    );
    await confirmLastOperation(page, row, first);
    await expectReturn(row, { ...returned, reason: draftText });

    const edit = await openReason(row, overview);
    await expect(edit.field).toHaveValue(draftText);
    await edit.field.fill(revisedText);
    expect(await requests(page)).toHaveLength(1);
    await edit.submit.click();
    const second = await expectSubmit(
      page,
      {
        kind: 'setReturnReason',
        expectedToken: startToken,
        assignmentId: returned.assignmentId,
        reason: revisedText,
      },
      2,
    );
    await confirmLastOperation(page, row, second);
    await expectReturn(row, { ...returned, reason: revisedText });
    await expect(row.getByText(draftText, { exact: false })).toHaveCount(0);
    expect(await requests(page)).toHaveLength(2);

    if (archived) {
      await expect(row.getByText('Архив', { exact: true })).toBeVisible();
    } else {
      await row.getByRole('button', { name: 'В план на эту неделю', exact: true }).click();
      const plan = await expectSubmit(
        page,
        { kind: 'plan', expectedToken: startToken, week: currentWeek },
        3,
      );
      const planned = overview
        .getByRole('region', { name: 'Запланированы', exact: true })
        .getByRole('listitem')
        .filter({ hasText: taskTitle });
      await confirmLastOperation(page, planned, plan);
      await expectReturn(planned, { ...returned, reason: revisedText });
      expect(await requests(page)).toHaveLength(3);
    }
  });
}

for (const replacement of [previousReturn, null]) {
  test(`keeps the original input when the return ${replacement ? 'changes before submit' : 'disappears before submit'}`, async ({
    page,
  }) => {
    const { overview, row } = await openReturnReasonOverview(page);
    await expectReturn(row, returned);
    const { field, form, submit } = await openReason(row, overview);
    await field.fill(draftText);
    await deliverReturn(page, replacement);
    if (replacement) await expectReturn(row, replacement);
    await expect(row.locator(`time[datetime="${returned.endDate}"]`)).toHaveCount(0);
    await expect(field).toHaveValue(draftText);
    if ((await submit.isVisible()) && (await submit.isEnabled())) await submit.click();
    expect(await requests(page)).toEqual([]);
    await expect(field).toHaveValue(draftText);

    await form.getByRole('button', { name: /закрыть|отменить|отказаться/iu }).click();
    await expect(field).toHaveCount(0);
    if (replacement) {
      const next = await openReason(row, overview);
      await expect(next.field).toHaveValue('');
      await next.field.fill(revisedText);
      await next.submit.click();
      const ref = await expectSubmit(
        page,
        {
          kind: 'setReturnReason',
          expectedToken: laterToken,
          assignmentId: replacement.assignmentId,
          reason: revisedText,
        },
        1,
      );
      await confirmLastOperation(page, row, ref);
      await expectReturn(row, { ...replacement, reason: revisedText });
    } else {
      await expect(reasonAction(row)).toHaveCount(0);
      expect(await requests(page)).toEqual([]);
    }
  });
}

test('keeps X input when its own accepted result is superseded by a later return delivery', async ({
  page,
}) => {
  const { overview, row } = await openReturnReasonOverview(page);
  await expectReturn(row, returned);
  const { field, submit } = await openReason(row, overview);
  await field.fill(draftText);
  await submit.click();
  const ref = await expectSubmit(
    page,
    {
      kind: 'setReturnReason',
      expectedToken: startToken,
      assignmentId: returned.assignmentId,
      reason: draftText,
    },
    1,
  );
  await expect
    .poll(() => readSaveStates(page))
    .toContainEqual({
      ref,
      value: { state: 'pending', sync: 'ok' },
    });

  const actual = { ...previousReturn, reason: 'Исходную поставку отложили' };
  await deliverReturn(page, actual);
  await expectReturn(row, actual);
  await expect
    .poll(async () => (await readSaveStates(page)).at(-1))
    .toEqual({
      ref,
      value: { state: 'superseded', sync: 'ok' },
    });
  await expect(row.getByRole('status').filter({ hasText: 'Изменение заменено' })).toBeVisible();
  await expect(field).toHaveValue(draftText);
  await expect(row.getByText(draftText, { exact: false })).toHaveCount(0);
  await expect(row.getByRole('status').filter({ hasText: savedStatus })).toHaveCount(0);
  expect(await requests(page)).toHaveLength(1);
});

test('read-only overview keeps the dated return without edit or save actions', async ({ page }) => {
  const { overview, row } = await openReturnReasonOverview(page, {
    readOnly: true,
    lastReturn: { ...returned, reason: draftText },
  });
  await expect(overview.getByText(/доступен только для чтения/iu)).toBeVisible();
  await expectReturn(row, { ...returned, reason: draftText });
  await expect(reasonAction(row)).toHaveCount(0);
  await expect(reasonInput(overview).field).toHaveCount(0);
  await expect(row.getByRole('button', { name: /^Сохранить/u })).toHaveCount(0);
  expect(await requests(page)).toEqual([]);
});

test('writable overview without setReturnReason keeps the dated return read-only', async ({
  page,
}) => {
  const { row } = await openReturnReasonOverview(page, { offersReason: false });
  await expectReturn(row, returned);
  await expect(
    row.getByRole('button', { name: 'В план на эту неделю', exact: true }),
  ).toBeEnabled();
  await expect(reasonAction(row)).toHaveCount(0);
  expect(await requests(page)).toEqual([]);
});

test('ordinary plan preserves the previous dated return and its saved reason', async ({ page }) => {
  const previous = { ...returned, reason: draftText };
  const { overview, row } = await openReturnReasonOverview(page, { lastReturn: previous });
  await expectReturn(row, previous);
  await row.getByRole('button', { name: 'В план на эту неделю', exact: true }).click();
  const ref = await expectSubmit(
    page,
    { kind: 'plan', expectedToken: startToken, week: currentWeek },
    1,
  );
  const planned = overview
    .getByRole('region', { name: 'Запланированы', exact: true })
    .getByRole('listitem')
    .filter({ hasText: taskTitle });
  await confirmLastOperation(page, planned, ref);
  await expectReturn(planned, previous);
  expect(await requests(page)).toHaveLength(1);
});

test('ordinary manual unplan reason stays separate from the previous return reason', async ({
  page,
}) => {
  const previous = { ...returned, reason: draftText };
  const { overview, row } = await openReturnReasonOverview(page, {
    planned: true,
    lastReturn: previous,
  });
  await row.getByRole('button', { name: 'Снять с плана', exact: true }).click();
  const { field, submit } = reasonInput(overview);
  await field.fill('   ');
  if (await submit.isEnabled()) await submit.click();
  expect(await requests(page)).toEqual([]);
  await field.fill('Срок согласования изменился');
  await submit.click();
  const ref = await expectSubmit(
    page,
    { kind: 'unplan', expectedToken: startToken, reason: 'Срок согласования изменился' },
    1,
  );
  await confirmLastOperation(page, row, ref);
  await expectReturn(row, previous);
  await expect(row.getByText('Срок согласования изменился')).toBeVisible();
  expect(await requests(page)).toHaveLength(1);
});
