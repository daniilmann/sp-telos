import { expect, test, type Locator, type Page } from '@playwright/test';
import { weeklyDraftKey } from '../../src/app/weekly-task-input';
import type { Draft } from '../../src/platform/draft-store';
import type { WeeklyPriority } from '../../src/platform/weekly-task-api';
import {
  buildOverview,
  cutoff,
  firstPriorityToken,
  neighborId,
  neighborTitle,
  oldEndDate,
  openOverview,
  taskId,
  taskTitle,
  weekMs,
  zone,
} from './weekly-task-overview.fixture';

const timezoneId = process.env.TZ ?? zone;
test.use({ timezoneId });
test.beforeAll(buildOverview);

const lifecycle = 'active-lifecycle';
const otherLifecycle = 'other-owner-lifecycle';
const otherPriorityToken = 'other-owner-priority';
const saved = /^Сохранено в /u;
const pending = 'Сохраняется…';
const sent = (page: Page) => page.evaluate(() => window.weeklyActionHost.sent);
const priorityControl = (row: Locator) =>
  row.getByRole('combobox', { name: 'Приоритет', exact: true });

async function openRow(page: Page, priorityMode?: 'writable' | 'legacy' | 'missingSender') {
  const overview = await openOverview(page, 'confirmed', 'fresh', {
    state: 'backlog',
    token: lifecycle,
    ...(priorityMode && { priorityMode }),
  });
  const row = overview.getByRole('listitem').filter({ hasText: taskTitle });
  await expect(row.getByText(taskTitle, { exact: true })).toBeVisible();
  return { overview, row, choice: priorityControl(row) };
}

async function openWritableRow(page: Page) {
  const view = await openRow(page, 'writable');
  await expect(view.row.getByRole('button', { name: 'В план на эту неделю' })).toBeVisible();
  await expect(view.choice, 'the ordinary active row offers a priority choice').toBeEnabled({
    timeout: 1_000,
  });
  return view;
}

function storedIntent(page: Page): Promise<unknown> {
  return page.evaluate(
    (key) =>
      new Promise<unknown>((resolve, reject) => {
        const open = indexedDB.open('sp-telos-drafts');
        open.onerror = () => {
          reject(open.error ?? new Error('Failed to open the weekly draft database'));
        };
        open.onsuccess = () => {
          const database = open.result;
          const read: IDBRequest<Draft | undefined> = database
            .transaction('drafts', 'readonly')
            .objectStore('drafts')
            .get(key);
          database.close();
          read.onsuccess = () => {
            resolve(read.result?.fields.intent);
          };
          read.onerror = () => {
            reject(read.error ?? new Error('Failed to read the weekly draft'));
          };
        };
      }),
    weeklyDraftKey(taskId),
  );
}

function option(priority: WeeklyPriority) {
  return priority === null ? 'Без приоритета' : String(priority);
}

async function choosePriority(
  page: Page,
  row: Locator,
  value: WeeklyPriority,
  revision: number,
  expectedToken: string,
  expectedPriorityToken: string,
) {
  await priorityControl(row).selectOption({ label: option(value) });
  await expect.poll(() => sent(page)).toHaveLength(revision);
  const submissions = await sent(page);
  expect(new Set(submissions.map(({ request }) => request.intent.requestId)).size).toBe(revision);
  const submit = submissions[revision - 1]!;
  expect(submit).toEqual({
    messageId: expect.stringMatching(/\S/u),
    request: {
      mode: 'submit',
      intent: {
        version: 1,
        kind: 'setPriority',
        taskId,
        requestId: expect.stringMatching(/\S/u),
        expectedToken,
        expectedPriorityToken,
        priority: value,
      },
    },
  });

  const ref = {
    opId: `priority-op-${String(revision)}`,
    resultId: `priority-result-${String(revision)}`,
  };
  await expect
    .poll(() => page.evaluate(() => window.weeklyActionHost.saveReads.at(-1)))
    .toEqual(ref);
  await expect.poll(() => storedIntent(page)).toEqual(submit.request.intent);
  await expect(priorityControl(row).getByRole('option', { selected: true })).toHaveText(
    option(value),
  );
  await expect(row.getByRole('status').filter({ hasText: pending })).toBeVisible();
  await expect(row.getByRole('status').filter({ hasText: saved })).toHaveCount(0);
  return ref;
}

async function confirmPriority(page: Page, row: Locator, opId: string, revision: number) {
  const savedAt = cutoff - (10 + revision) * 60_000;
  await page.evaluate(
    ({ opId, savedAt }) => {
      window.weeklyPriorityHost.confirm(opId, savedAt);
    },
    { opId, savedAt },
  );
  const time = new Intl.DateTimeFormat('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: timezoneId,
  }).format(savedAt);
  await expect(row.getByRole('status').filter({ hasText: saved })).toHaveText(
    `Сохранено в ${time}`,
  );
  await expect.poll(() => storedIntent(page)).toBeUndefined();
}

test('active priority submits 1 → 2 → 1 → 3 → clear with fresh tokens and exact receipts', async ({
  page,
}) => {
  const { overview, row, choice } = await openWritableRow(page);
  await expect(choice.getByRole('option')).toHaveCount(4);
  for (const name of ['Без приоритета', '1', '2', '3'])
    await expect(choice.getByRole('option', { name, exact: true })).toHaveCount(1);

  const first = await choosePriority(page, row, 1, 1, lifecycle, firstPriorityToken);
  await confirmPriority(page, row, first.opId, 1);
  await page.evaluate(
    ([lifecycleToken, priorityToken]) => {
      window.weeklyPriorityHost.revise(3, lifecycleToken, priorityToken);
    },
    [otherLifecycle, otherPriorityToken] as const,
  );
  await expect(choice.getByRole('option', { selected: true })).toHaveText('3');

  const remaining = [
    { value: 2, revision: 2, token: otherPriorityToken },
    { value: 1, revision: 3, token: 'priority-after-2' },
    { value: 3, revision: 4, token: 'priority-after-3' },
    { value: null, revision: 5, token: 'priority-after-4' },
  ] as const;
  const neighbor = overview.getByRole('listitem').filter({ hasText: neighborTitle });
  const neighborLinks = neighbor.getByRole('button', { name: 'Связи задачи' });
  for (const { value, revision, token } of remaining) {
    await test.step(`Отправка и подтверждение: ${option(value)}`, async () => {
      const { opId } = await choosePriority(page, row, value, revision, otherLifecycle, token);
      if (revision === 3) {
        await neighbor.getByRole('button', { name: neighborTitle, exact: true }).click();
        await expect
          .poll(() => page.evaluate(() => window.weeklyActionHost.opened))
          .toEqual([neighborId]);
        await neighborLinks.click({ trial: true });
        await expect(row.getByRole('status').filter({ hasText: pending })).toBeVisible();
      }
      await confirmPriority(page, row, opId, revision);
      await expect(choice.getByRole('option', { selected: true })).toHaveText(option(value));
    });
  }
  await neighborLinks.click();
  await expect(overview).toBeHidden();
  await page.getByRole('button', { name: 'К списку', exact: true }).click();
  await expect(choice.getByRole('option', { selected: true })).toHaveText('Без приоритета');
  expect(
    (await sent(page)).map(({ request }) =>
      request.intent.kind === 'setPriority' ? request.intent.priority : request.intent.kind,
    ),
  ).toEqual([1, 2, 1, 3, null]);
});

test('a same-value priority revision from another owner gets no local saved status', async ({
  page,
}) => {
  const { row, choice } = await openWritableRow(page);
  const { opId } = await choosePriority(page, row, 1, 1, lifecycle, firstPriorityToken);
  await page.evaluate(
    ({ opId, lifecycleToken, priorityToken, savedAt }) => {
      window.weeklyPriorityHost.revise(1, lifecycleToken, priorityToken);
      window.weeklyPriorityHost.confirm(opId, savedAt);
    },
    {
      opId,
      lifecycleToken: lifecycle,
      priorityToken: otherPriorityToken,
      savedAt: cutoff - 60_000,
    },
  );
  await expect(row.getByRole('status').filter({ hasText: 'Изменение заменено' })).toBeVisible();
  await expect(row.getByRole('status').filter({ hasText: saved })).toHaveCount(0);
  await expect(choice.getByRole('option', { selected: true })).toHaveText('1');
  expect(await sent(page)).toHaveLength(1);
});

test('legacy read-only overview shows the saved priority without a choice', async ({ page }) => {
  const { row, choice } = await openRow(page, 'legacy');
  await expect(row.getByText('Приоритет: 3', { exact: true })).toBeVisible();
  await expect(choice).toHaveCount(0);
  expect(await sent(page)).toEqual([]);
});

test('missing host sender leaves the weekly priority readable', async ({ page }) => {
  const { overview, row, choice } = await openRow(page, 'missingSender');
  await expect(overview.getByText('Недельный обзор доступен только для чтения.')).toBeVisible();
  await expect(row.getByText('Приоритет: 2', { exact: true })).toBeVisible();
  await expect(choice).toHaveCount(0);
  await expect(row.getByRole('button', { name: 'В план на эту неделю' })).toHaveCount(0);
  expect(await sent(page)).toEqual([]);
});

test('existing weekly plan submits once and shows the normal saved status', async ({ page }) => {
  const { row } = await openRow(page);
  await row.getByRole('button', { name: 'В план на эту неделю', exact: true }).click();
  await expect
    .poll(() => sent(page))
    .toEqual([
      {
        messageId: expect.stringMatching(/\S/u),
        request: {
          mode: 'submit',
          intent: {
            version: 1,
            kind: 'plan',
            taskId,
            requestId: expect.stringMatching(/\S/u),
            expectedToken: lifecycle,
            week: { startUtc: cutoff - weekMs, endUtc: cutoff, endDate: oldEndDate, zone },
          },
        },
      },
    ]);
  await expect(row.getByRole('status').filter({ hasText: pending })).toBeVisible();
  await page.evaluate(() => {
    window.weeklyActionHost.finishSave(true);
  });
  await expect(row.getByRole('status').filter({ hasText: saved })).toBeVisible();
});
