import { expect, test, type Page } from '@playwright/test';
import {
  neighborReturn,
  neighborToken,
  openReturnReasonOverview,
  returned,
  startToken,
} from './weekly-return-reason.fixture';
import { buildOverview, neighborId, neighborTitle, taskId } from './weekly-task-overview.fixture';

const editReason = 'Изменить причину возврата';
const reasonX = 'Перенесли приёмку';
const reasonY = 'Получили новый срок поставки';

test.use({ timezoneId: process.env.TZ });
test.beforeAll(buildOverview);

function holdDraftListsAfterAcceptance(page: Page) {
  return page.evaluateHandle(() => {
    const getAllKeys = IDBObjectStore.prototype.getAllKeys;
    const completions: { handler: EventListener; transaction: IDBTransaction; event: Event }[] = [];
    let released = false;
    IDBObjectStore.prototype.getAllKeys = function (this: IDBObjectStore, ...args) {
      const request = getAllKeys.apply(this, args);
      const transaction = this.transaction;
      if (
        this.name === 'drafts' &&
        transaction.db.name === 'sp-telos-drafts' &&
        transaction.mode === 'readonly' &&
        window.returnReasonHost.accepted.length > 0
      ) {
        Object.defineProperty(transaction, 'oncomplete', {
          set(handler: EventListener) {
            transaction.addEventListener('complete', (event) => {
              if (released) handler.call(transaction, event);
              else completions.push({ handler, transaction, event });
            });
          },
        });
      }
      return request;
    };
    return {
      pending: () => completions.length,
      release() {
        released = true;
        IDBObjectStore.prototype.getAllKeys = getAllKeys;
        for (const { handler, transaction, event } of completions.splice(0)) {
          handler.call(transaction, event);
        }
      },
    };
  });
}

function readHost(page: Page) {
  return page.evaluate(() => {
    const { requests, accepted, saveReads } = window.returnReasonHost;
    return { requests: requests.map(({ request }) => request), accepted, saveReads };
  });
}

async function confirmSave(page: Page) {
  await page.evaluate(() => {
    window.returnReasonHost.confirmLastOperation();
  });
}

for (const holdList of [false, true]) {
  test(`one click opens the neighbor's return reason ${holdList ? 'while the draft list is pending' : 'without a draft list delay'}`, async ({
    page,
  }) => {
    const { overview, row: x } = await openReturnReasonOverview(page, { withNeighbor: true });
    const y = overview.getByRole('listitem').filter({ hasText: neighborTitle });
    const chooseX = x.getByRole('button', { name: editReason });
    const chooseY = y.getByRole('button', { name: editReason });
    const inputX = x.getByRole('textbox', {
      name: `Фактическая причина возврата за ${returned.endDate}`,
    });
    const inputY = y.getByRole('textbox', {
      name: `Фактическая причина возврата за ${neighborReturn.endDate}`,
    });
    const returnX = x.getByText(`Возврат: ${returned.endDate} · ${reasonX}`, { exact: true });
    const savedX = x.getByText(/^Сохранено/u);

    await expect(chooseY).toBeEnabled();
    await x.getByRole('button', { name: 'Указать причину возврата' }).click();
    await inputX.fill(reasonX);
    const draftLists = holdList ? await holdDraftListsAfterAcceptance(page) : undefined;
    let originalX: Awaited<ReturnType<typeof readHost>>;
    let savedMessageX: string;
    let offeredY: boolean;
    try {
      await x.getByRole('button', { name: 'Сохранить', exact: true }).click();
      await expect.poll(async () => (await readHost(page)).accepted.length).toBe(1);
      await expect(returnX).toBeVisible();
      if (draftLists)
        await expect.poll(() => draftLists.evaluate((lists) => lists.pending())).toBeGreaterThan(0);

      await confirmSave(page);
      await expect(savedX).toBeVisible();
      savedMessageX = await savedX.innerText();
      originalX = await readHost(page);
      expect(originalX.requests).toEqual([
        expect.objectContaining({
          mode: 'submit',
          intent: expect.objectContaining({
            kind: 'setReturnReason',
            taskId,
            assignmentId: returned.assignmentId,
            expectedToken: startToken,
            reason: reasonX,
          }),
        }),
      ]);
      expect(originalX.saveReads).toContainEqual({
        ref: originalX.accepted[0]?.ref,
        value: expect.objectContaining({
          state: 'saved',
          resultId: originalX.accepted[0]?.ref.resultId,
        }),
      });

      // Resolve the action while the list is still held so the click cannot wait for release.
      offeredY = await chooseY.isVisible();
      if (offeredY) await chooseY.click();
    } finally {
      await draftLists?.evaluate((lists) => {
        lists.release();
      });
    }

    await expect(returnX).toBeVisible();
    await expect(chooseX).toBeEnabled();
    await expect(inputX).toBeHidden();
    await expect(
      y.getByText(`Возврат: ${neighborReturn.endDate} · ${neighborReturn.reason}`, { exact: true }),
    ).toBeVisible();
    await expect(
      inputY,
      `Y's form should open from one selection before release (button ${offeredY ? 'visible' : 'missing'})`,
    ).toBeVisible();
    await expect(inputY).toHaveValue(neighborReturn.reason);
    await inputY.fill(reasonY);
    expect((await readHost(page)).requests).toEqual(originalX.requests);

    await y.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect.poll(async () => (await readHost(page)).accepted.length).toBe(2);
    await confirmSave(page);
    await expect(y.getByText(/^Сохранено/u)).toBeVisible();
    await expect(
      y.getByText(`Возврат: ${neighborReturn.endDate} · ${reasonY}`, { exact: true }),
    ).toBeVisible();
    await expect(chooseY).toBeEnabled();
    await expect(returnX).toBeVisible();
    await expect(savedX).toHaveText(savedMessageX);
    await expect(chooseX).toBeEnabled();

    const final = await readHost(page);
    expect(final.requests).toEqual([
      ...originalX.requests,
      expect.objectContaining({
        mode: 'submit',
        intent: expect.objectContaining({
          kind: 'setReturnReason',
          taskId: neighborId,
          assignmentId: neighborReturn.assignmentId,
          expectedToken: neighborToken,
          reason: reasonY,
        }),
      }),
    ]);
    expect(final.accepted[0]).toEqual(originalX.accepted[0]);
    expect(final.accepted[1]).not.toEqual(originalX.accepted[0]);
    expect(final.saveReads).toEqual(expect.arrayContaining(originalX.saveReads));
    expect(final.saveReads).toContainEqual({
      ref: final.accepted[1]?.ref,
      value: expect.objectContaining({ state: 'saved', resultId: final.accepted[1]?.ref.resultId }),
    });
  });
}
