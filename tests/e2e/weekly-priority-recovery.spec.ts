import { expect, test, type Locator, type Page } from '@playwright/test';
import { weeklyDraftKey } from '../../src/app/weekly-task-input';
import type { Draft } from '../../src/platform/draft-store';
import type { WeeklyIntentRequest, WeeklyPriority } from '../../src/platform/weekly-task-api';
import {
  buildOverview,
  cutoff,
  firstPriorityToken,
  neighborId,
  neighborTitle,
  openOverview,
  taskId,
  taskTitle,
  zone,
} from './weekly-task-overview.fixture';

const timezoneId = process.env.TZ ?? zone;
test.use({ timezoneId });
test.beforeAll(buildOverview);

const lifecycle = 'active-lifecycle';
const nextLifecycle = 'reloaded-lifecycle';
const nextPriorityToken = 'external-priority';
const unknown = 'Подтверждение недоступно';
const intentOf = (page: Page) =>
  page.evaluate(() => window.weeklyActionHost.sent.map(({ request }) => request));
const choiceOf = (row: Locator) => row.getByRole('combobox', { name: 'Приоритет', exact: true });
const savedIn = (row: Locator) => row.getByRole('status').filter({ hasText: /^Сохранено в /u });
const label = (priority: WeeklyPriority) =>
  priority === null ? 'Без приоритета' : String(priority);

declare global {
  interface Window {
    priorityDraftListing: { held: number; release(): void };
  }
}

async function holdDraftListing(page: Page) {
  await page.evaluate(() => {
    const getAllKeys = IDBObjectStore.prototype.getAllKeys;
    const completions: IDBTransaction[] = [];
    window.priorityDraftListing = {
      held: 0,
      release() {
        IDBObjectStore.prototype.getAllKeys = getAllKeys;
        for (const transaction of completions) transaction.dispatchEvent(new Event('complete'));
        completions.length = 0;
      },
    };
    IDBObjectStore.prototype.getAllKeys = function (this: IDBObjectStore, ...args) {
      const request = getAllKeys.apply(this, args);
      if (this.name === 'drafts') {
        // Let the native transaction finish while holding delivery to the list caller.
        this.transaction.addEventListener(
          'complete',
          (event) => {
            event.stopImmediatePropagation();
            completions.push(this.transaction);
            window.priorityDraftListing.held++;
          },
          { once: true },
        );
      }
      return request;
    };
  });
}

async function openRow(page: Page, beforeLoad?: (page: Page) => Promise<void>) {
  const overview = await openOverview(
    page,
    'confirmed',
    'fresh',
    { state: 'backlog', token: lifecycle, priorityMode: 'writable' },
    beforeLoad,
  );
  const row = overview.getByRole('listitem').filter({ hasText: taskTitle });
  await expect(row.getByRole('button', { name: taskTitle, exact: true })).toBeVisible();
  return { overview, row, choice: choiceOf(row) };
}

function storedIntent(page: Page) {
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

function submit(priority: WeeklyPriority, expectedToken: string, expectedPriorityToken: string) {
  return {
    mode: 'submit',
    intent: {
      version: 1,
      kind: 'setPriority',
      taskId,
      requestId: expect.stringMatching(/\S/u),
      expectedToken,
      expectedPriorityToken,
      priority,
    },
  };
}

async function confirm(page: Page, row: Locator, revision: number) {
  const ref = {
    opId: `priority-op-${String(revision)}`,
    resultId: `priority-result-${String(revision)}`,
  };
  await expect
    .poll(() => page.evaluate(() => window.weeklyActionHost.saveReads.at(-1)))
    .toEqual(ref);
  await expect(row.getByRole('status').filter({ hasText: 'Сохраняется…' })).toBeVisible();
  await expect(savedIn(row)).toHaveCount(0);
  const savedAt = cutoff - (10 + revision) * 60_000;
  await page.evaluate(
    ({ opId, savedAt }) => {
      window.weeklyPriorityHost.confirm(opId, savedAt);
    },
    { opId: ref.opId, savedAt },
  );
  const time = new Intl.DateTimeFormat('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: timezoneId,
  }).format(savedAt);
  await expect(savedIn(row)).toHaveText(`Сохранено в ${time}`);
  await expect.poll(() => storedIntent(page)).toBeUndefined();
}

async function leavePriorityDraft(page: Page) {
  const { choice } = await openRow(page);
  await choice.selectOption({ label: '1' });
  await expect.poll(() => intentOf(page)).toEqual([submit(1, lifecycle, firstPriorityToken)]);
  const [previous] = await intentOf(page);
  if (!previous) throw new Error('The previous priority submission was not recorded');
  await expect.poll(() => storedIntent(page)).toEqual(previous.intent);
  return { mode: 'reconcile', intent: previous.intent } as const satisfies WeeklyIntentRequest;
}

function reloadRow(page: Page, beforeLoad?: (page: Page) => Promise<void>) {
  return openRow(page, async (reloaded) => {
    await reloaded.evaluate(
      ([lifecycleToken, priorityToken]) => {
        window.weeklyPriorityHost.revise(1, lifecycleToken, priorityToken);
      },
      [nextLifecycle, nextPriorityToken] as const,
    );
    await beforeLoad?.(reloaded);
  });
}

async function reconcileCold(page: Page, row: Locator, previous: WeeklyIntentRequest) {
  const retry = row.getByRole('button', { name: 'Повторить', exact: true });
  const status = row.getByRole('status').filter({ hasText: unknown });
  await expect(retry.or(status).first()).toBeVisible();
  if ((await intentOf(page)).length === 0) {
    expect(await storedIntent(page)).toEqual(previous.intent);
    await retry.click();
  }
  await expect(status).toBeVisible();
  expect(await intentOf(page)).toEqual([previous]);
  expect(await storedIntent(page)).toEqual(previous.intent);
  await expect(savedIn(row)).toHaveCount(0);
}

for (const priority of [3, 1] as const) {
  test(`a new host revision of ${String(priority)} never displays the receipt for the old 1`, async ({
    page,
  }) => {
    const { row, choice } = await openRow(page);
    await choice.selectOption({ label: '1' });
    const expected = [submit(1, lifecycle, firstPriorityToken)];
    await expect.poll(() => intentOf(page)).toEqual(expected);
    await confirm(page, row, 1);
    const reads = await page.evaluate(() => window.weeklyOverviewReads.length);

    await page.evaluate(
      ({ priority, lifecycleToken, priorityToken }) => {
        window.weeklyPriorityHost.revise(priority, lifecycleToken, priorityToken);
      },
      { priority, lifecycleToken: lifecycle, priorityToken: nextPriorityToken },
    );
    await expect
      .poll(() => page.evaluate(() => window.weeklyOverviewReads.length))
      .toBeGreaterThan(reads);
    await expect(choice).toHaveValue(String(priority));
    await expect(
      savedIn(row),
      'the earlier exact receipt belongs to a different priority token',
    ).toHaveCount(0, {
      timeout: 1_500,
    });
    expect(await storedIntent(page)).toBeUndefined();
    expect(await intentOf(page)).toEqual(expected);
  });
}

test('ordinary priority changes still produce five exact confirmations', async ({ page }) => {
  const { row, choice } = await openRow(page);
  const submissions = [];
  let token = firstPriorityToken;
  for (const priority of [1, 2, 1, 3, null] as const) {
    await choice.selectOption({ label: label(priority) });
    const revision = submissions.push(submit(priority, lifecycle, token));
    await expect.poll(() => intentOf(page)).toEqual(submissions);
    const requests = await intentOf(page);
    expect(new Set(requests.map(({ intent }) => intent.requestId)).size).toBe(revision);
    await expect.poll(() => storedIntent(page)).toEqual(requests.at(-1)?.intent);
    await confirm(page, row, revision);
    await expect(choice.getByRole('option', { selected: true })).toHaveText(label(priority));
    token = `priority-after-${String(revision)}`;
  }
});

test('one visible action can keep the current priority after an unknown cold reconcile', async ({
  page,
}) => {
  const previous = await leavePriorityDraft(page);
  const { row, choice } = await reloadRow(page);
  await expect(choice).toHaveValue('1');
  await reconcileCold(page, row, previous);

  const apply = row.getByRole('button', {
    name: /(?:сохранить|применить|оставить|выбрать|подтвердить).*приоритет/iu,
  });
  if (await apply.isVisible()) await apply.click();
  else if ((await choice.inputValue()) === '1') await choice.press('1');
  else await choice.selectOption({ label: '1' });
  await expect
    .poll(() => intentOf(page), {
      message: 'one explicit gesture submits 1 directly after reconciling the old request',
      timeout: 2_000,
    })
    .toEqual([previous, submit(1, nextLifecycle, nextPriorityToken)]);
  const requests = await intentOf(page);
  expect(requests[1]?.intent.requestId).not.toBe(previous.intent.requestId);
  await expect.poll(() => storedIntent(page)).toEqual(requests[1]?.intent);
  await confirm(page, row, 1);
  expect(await intentOf(page)).toEqual(requests);
});

test('loading a cold draft cannot silently consume a new priority choice', async ({ page }) => {
  const previous = await leavePriorityDraft(page);
  const { overview, row, choice } = await reloadRow(page, holdDraftListing);
  await expect.poll(() => page.evaluate(() => window.priorityDraftListing.held)).toBeGreaterThan(0);
  expect(await storedIntent(page)).toEqual(previous.intent);
  expect(await intentOf(page)).toEqual([]);

  const neighbor = overview.getByRole('listitem').filter({ hasText: neighborTitle });
  await neighbor.getByRole('button', { name: neighborTitle, exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.weeklyActionHost.opened))
    .toEqual([neighborId]);
  await neighbor.getByRole('button', { name: 'Связи задачи' }).click({ trial: true });

  const canChoose = (await choice.isVisible()) && (await choice.isEnabled());
  if (canChoose) await choice.selectOption({ label: '3' });
  await page.evaluate(() => {
    window.priorityDraftListing.release();
  });
  if (!canChoose) {
    await reconcileCold(page, row, previous);
    await choice.selectOption({ label: '3' });
  }
  const expected = submit(3, nextLifecycle, nextPriorityToken);
  await expect
    .poll(() => intentOf(page), {
      message: 'the explicit 3 reaches the host after draft loading and any old reconcile',
      timeout: 2_000,
    })
    .toEqual(expect.arrayContaining([expected]));
  const requests = await intentOf(page);
  if (!canChoose || requests.some(({ mode }) => mode === 'reconcile')) {
    expect(requests).toEqual([previous, expected]);
  } else expect(requests).toEqual([expected]);
  const next = requests.at(-1);
  expect(next?.intent.requestId).not.toBe(previous.intent.requestId);
  await expect.poll(() => storedIntent(page)).toEqual(next?.intent);
  await confirm(page, row, 1);
  await expect(choice).toHaveValue('3');
  expect(await intentOf(page)).toEqual(requests);
});
