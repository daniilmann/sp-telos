import type { FrameLocator, Locator } from '@playwright/test';
import type { WeeklyIntentRequest } from '../../src/platform/weekly-task-api';
import { draft, sync } from './save-confirmation.fixtures';
import { expect, isSyncOps, SYNC_ORIGIN, test, type Stand } from './stand';

const host = process.env.SP_TELOS_E2E_WEEKLY_HOST;
const title = 'Prepare the weekly agenda';
const overviewName = 'Недельный обзор';
const planLabel = 'В план на эту неделю';

function row(frame: FrameLocator, group: string) {
  return frame
    .getByRole('region', { name: overviewName })
    .getByRole('region', { name: group })
    .getByRole('listitem')
    .filter({ hasText: title });
}

async function prepareTask(stand: Stand) {
  const profile = await stand.newProfile();
  await stand.connectSync(profile);
  const source = profile.frame.locator('body');
  const id = await source.evaluate(
    (_body, taskTitle) => PluginAPI.addTask({ title: taskTitle }),
    title,
  );
  await sync(source);
  // A fresh device with an initially empty log needs a replayed, installed basis.
  await profile.page.reload();
  const frame = await stand.openPlugin(profile.page);
  const body = frame.locator('body');
  await sync(body);
  const refresh = frame.getByRole('button', { name: 'Обновить', exact: true }).first();
  const plan = row(frame, 'Бэклог').getByRole('button', { name: planLabel, exact: true });

  await expect(async () => {
    await refresh.click();
    await expect(plan).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  return { ...profile, frame, body, plan, key: `weekly:${id}` };
}

async function observeClick(frame: FrameLocator, control: Locator) {
  type WeeklyWire = { messageId: string; message: WeeklyIntentRequest & { cmd: string } };
  const handle = await frame.owner().evaluateHandle((element) => {
    const source = (element as HTMLIFrameElement).contentWindow;
    const signal = AbortSignal.timeout(10_000);
    const wire = new Promise<WeeklyWire>((resolve, reject) => {
      signal.onabort = () => {
        reject(new Error('No weekly intent was sent.'));
      };
      function listener(event: MessageEvent<Partial<WeeklyWire> | undefined>) {
        if (event.origin !== window.location.origin || event.source !== source) return;
        const { messageId, message } = event.data ?? {};
        if (!messageId || message?.cmd !== 'weeklyTaskIntent') return;
        window.removeEventListener('message', listener);
        resolve({ messageId, message });
      }
      window.addEventListener('message', listener, { signal });
    });
    return { wire };
  });
  try {
    await control.click();
    return await handle.evaluate((holder) => holder.wire);
  } finally {
    await handle.dispose();
  }
}

if (host === 'write') {
  test('one click moves the task from backlog and the uploaded result clears its draft', async ({
    stand,
  }) => {
    const { frame, body, plan, key } = await prepareTask(stand);
    await plan.click();
    const planned = row(frame, 'Запланированы');
    await expect(planned).toBeVisible();
    await expect(plan).toHaveCount(0);

    await sync(body);
    await expect(planned.getByText(/^Сохранено в /)).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => draft(body, key)).toBeUndefined();
  });

  test('restart reconciles the original weekly intent with a new message ID', async ({ stand }) => {
    const { page, frame, body, plan, key } = await prepareTask(stand);
    await page.route(SYNC_ORIGIN + '/api/sync/ops**', (route) =>
      isSyncOps(route.request(), 'POST') ? route.abort() : route.fallback(),
    );

    const submit = await observeClick(frame, plan);
    expect(submit.message.mode).toBe('submit');
    await expect(row(frame, 'Запланированы')).toBeVisible();
    const stored = await draft(body, key);
    expect(stored?.fields.intent).toEqual(submit.message.intent);

    await page.reload();
    const reopened = await stand.openPlugin(page);
    const planned = row(reopened, 'Запланированы');
    await expect(planned.getByText('Есть локальный недельный черновик.')).toBeVisible();
    const reconcile = await observeClick(
      reopened,
      planned.getByRole('button', { name: 'Повторить' }),
    );
    expect(reconcile.message.mode).toBe('reconcile');
    expect(reconcile.message.intent).toEqual(submit.message.intent);
    expect(reconcile.messageId).not.toBe(submit.messageId);
  });
}

if (host === 'legacy')
  test('the same ZIP reads tasks in the released .6 host', async ({ stand }) => {
    const { frame } = await stand.newProfile();
    const overview = frame.getByRole('region', { name: overviewName });
    const body = frame.locator('body');
    const id = await body.evaluate(
      (_body, taskTitle) => PluginAPI.addTask({ title: taskTitle }),
      title,
    );
    const refresh = frame.getByRole('button', { name: 'Обновить', exact: true }).first();
    await refresh.click();
    await expect(overview.getByText(title, { exact: true })).toBeVisible();
    await expect(overview.getByText(/не поддерживает недельные действия/)).toBeVisible();
    await expect(overview.getByRole('button', { name: planLabel })).toHaveCount(0);
    await body.evaluate(
      (_body, taskId) => PluginAPI.updateTask(taskId, { title: 'Updated legacy task' }),
      id,
    );
    await refresh.click();
    await expect(overview.getByText('Updated legacy task', { exact: true })).toBeVisible();
  });
