import { expect, test, type Locator, type Page } from '@playwright/test';
import type { WeeklyIntentRequest, WeeklyReturnFact } from '../../src/platform/weekly-task-api';
import { readReason } from './weekly-reason-storage';
import {
  currentWeek,
  openReturnReasonOverview,
  previousReturn,
  returned,
  startToken,
} from './weekly-return-reason.fixture';
import { buildOverview, taskId, taskTitle, zone } from './weekly-task-overview.fixture';

test.use({ timezoneId: process.env.TZ ?? zone });
test.beforeAll(buildOverview);

const draftText = 'Поставку перенесли на четверг';
const savedStatus = /^Сохранено(?:\s|$)/u;

const requests = (page: Page) => page.evaluate(() => window.returnReasonHost.requests);
const receipts = (page: Page) => page.evaluate(() => window.returnReasonHost.accepted);
const readSaveStates = (page: Page) => page.evaluate(() => window.returnReasonHost.saveReads);

function reasonInput(overview: Locator) {
  const field = overview.getByRole('textbox', { name: /причин/iu });
  const form = field.locator('xpath=ancestor::form[1]');
  const submit = form.locator('button[type="submit"], button:not([type])');
  return { field, submit };
}

async function expectNoReturnEditor(row: Locator) {
  await expect(row.getByRole('button', { name: /причин[ау] возврата/iu })).toHaveCount(0);
  await expect(row.getByRole('textbox')).toHaveCount(0);
  await expect(row.getByRole('button', { name: 'Сохранить', exact: true })).toHaveCount(0);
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
  test(`shows the dated ${archived ? 'archived' : 'active'} return without a reason editor`, async ({
    page,
  }) => {
    const lastReturn = archived ? { ...returned, reason: draftText } : returned;
    const { row } = await openReturnReasonOverview(page, { archived, lastReturn });
    await expectReturn(row, lastReturn);
    if (archived) await expect(row.getByText('Архив', { exact: true })).toBeVisible();
    await expectNoReturnEditor(row);
    expect(await requests(page)).toEqual([]);
    expect(await readReason(page, taskId)).toBeUndefined();
  });
}

async function seedReturnDraft(page: Page) {
  const draft = {
    fields: {
      input: {
        id: 'existing-return-input',
        revision: 'original',
        kind: 'setReturnReason',
        assignmentId: returned.assignmentId,
        endDate: returned.endDate,
        expectedToken: startToken,
        reason: draftText,
      },
    },
    at: 1,
    baseVer: startToken,
  };
  await page.evaluate(
    async ({ key, value }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('sp-telos-drafts');
        open.onsuccess = () => {
          resolve(open.result);
        };
        open.onerror = () => {
          reject(open.error ?? new Error('Cannot open the weekly draft database'));
        };
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('drafts', 'readwrite');
          tx.oncomplete = () => {
            resolve();
          };
          tx.onabort = () => {
            reject(tx.error ?? new Error('Cannot seed the return reason draft'));
          };
          tx.objectStore('drafts').put(value, key);
        });
      } finally {
        db.close();
      }
    },
    { key: `weekly:${taskId}`, value: draft },
  );
  return draft;
}

for (const replacement of [previousReturn, null]) {
  test(`keeps the old reason draft readable when its return ${replacement ? 'is replaced' : 'disappears'}`, async ({
    page,
  }) => {
    const previous = { ...returned, reason: 'Исходную поставку отложили' };
    await openReturnReasonOverview(page, { lastReturn: previous });
    const stored = await seedReturnDraft(page);
    const { row } = await openReturnReasonOverview(page, { lastReturn: previous });
    await expectReturn(row, previous);
    const summary = row.getByText(`Черновик причины возврата за ${returned.endDate}`, {
      exact: true,
    });
    await summary.click();
    const draft = row.getByText(draftText, { exact: true });
    await expect(draft).toBeVisible();
    await expectNoReturnEditor(row);

    await deliverReturn(page, replacement);
    if (replacement) await expectReturn(row, replacement);
    await expect(row.locator(`time[datetime="${returned.endDate}"]`)).toHaveCount(0);
    await expect(draft).toBeVisible();
    await expectNoReturnEditor(row);
    expect(await requests(page)).toEqual([]);
    expect(await readReason(page, taskId)).toEqual(stored);
  });
}

test('read-only overview keeps the dated return without edit or save actions', async ({ page }) => {
  const { overview, row } = await openReturnReasonOverview(page, {
    readOnly: true,
    lastReturn: { ...returned, reason: draftText },
  });
  await expect(overview.getByText(/доступен только для чтения/iu)).toBeVisible();
  await expectReturn(row, { ...returned, reason: draftText });
  await expectNoReturnEditor(row);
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
  await expectNoReturnEditor(row);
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
