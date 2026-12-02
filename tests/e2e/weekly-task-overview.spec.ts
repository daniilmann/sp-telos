import { expect, test, type Page } from '@playwright/test';
import type { Task } from '@super-productivity/plugin-api';
import { build } from 'esbuild';
import type {
  AcceptedRef,
  WeeklyActionRow,
  WeeklyIntentMethods,
  WeeklyIntentRequest,
  WeeklyState,
  WeeklyTaskSaveState,
} from '../../src/platform/weekly-task-api';

const origin = 'https://telos.test';
const zone = 'Europe/Moscow';
const cutoff = Date.parse('2026-12-06T21:00:00Z');
const initialTime = cutoff - 5_000;
const weekMs = 7 * 24 * 60 * 60 * 1_000;
const oldEndDate = '2026-12-07';
const newEndDate = '2026-12-14';
const returnDate = '2026-11-30';
const returnReason = 'Сдвинулся срок поставки';
const taskTitle = 'Сверить список';
const taskId = 'check-list';
const uncertain = /предварительн|неопредел[её]н|не\s*подтвержд/iu;

type TimeStatus = 'confirmed' | 'localEstimate' | 'crossesWeekBoundary';
type BoundaryResponse = 'fresh' | 'stale' | 'error';
type ReadResult = 'old week' | 'new week' | 'read error';
type ActiveTask = { state: WeeklyState; token: string };

const activeActions = {
  backlog: ['plan', 'close', 'cancel'],
  planned: ['unplan', 'close', 'cancel'],
  closed: ['reopen'],
  cancelled: ['reopen'],
} as const satisfies Record<WeeklyState, WeeklyActionRow['availableActions']>;

declare global {
  interface Window {
    weeklyOverviewReads: ReadResult[];
    weeklyActionHost: {
      sent: { request: WeeklyIntentRequest; messageId: string }[];
      opened: string[];
      saveReads: AcceptedRef['ref'][];
      reviseRow(token: string, reason: string): void;
      finishSave(): void;
    };
  }
}

test.use({ timezoneId: zone });

let bundle: string;
test.beforeAll(async () => {
  const { outputFiles } = await build({
    entryPoints: ['src/ui.tsx'],
    bundle: true,
    format: 'iife',
    target: 'es2020',
    write: false,
  });
  const [ui] = outputFiles;
  if (!ui) throw new Error('The overview UI bundle was not generated');
  bundle = ui.text;
});

async function openOverview(
  page: Page,
  timeStatus: TimeStatus = 'confirmed',
  firstBoundaryResponse: BoundaryResponse = 'fresh',
  activeTask?: ActiveTask,
) {
  if (activeTask) {
    await page.clock.setFixedTime(initialTime);
  } else {
    await page.clock.install({ time: initialTime - 1_000 });
    await page.clock.pauseAt(initialTime);
  }
  await page.route('**/*', (route) =>
    route.request().url() === `${origin}/`
      ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' })
      : route.abort(),
  );
  await page.goto(origin);
  await page.evaluate(
    (fixture) => {
      const task: Task = {
        id: fixture.taskId,
        title: fixture.taskTitle,
        projectId: null,
        isDone: fixture.activeTask?.state === 'closed' || fixture.activeTask?.state === 'cancelled',
        tagIds: [],
        subTaskIds: [],
        timeEstimate: 0,
        timeSpent: 0,
        created: fixture.cutoff - 3 * fixture.weekMs,
      };
      const reads: ReadResult[] = [];
      const hookEvents = new EventTarget();
      window.weeklyOverviewReads = reads;
      let hasReadPastCutoff = false;
      const state = fixture.activeTask?.state ?? 'backlog';
      let lifecycleToken = fixture.activeTask?.token ?? 'lifecycle';
      let lastAdjustment: { transitionId: string; reason: string } | null = null;
      const writeAvailability = fixture.activeTask
        ? ({ available: true } as const)
        : ({ available: false, reason: 'writeDisabled' } as const);
      const sent: Window['weeklyActionHost']['sent'] = [];
      const opened: string[] = [];
      const saveReads: AcceptedRef['ref'][] = [];
      const ref = { opId: 'host-op', resultId: 'host-result' };
      let finishSave!: () => void;
      const saveState = new Promise<WeeklyTaskSaveState>((resolve) => {
        finishSave = () => {
          resolve({ state: 'superseded', sync: 'ok' });
        };
      });
      window.weeklyActionHost = {
        sent,
        opened,
        saveReads,
        reviseRow(token, reason) {
          lifecycleToken = token;
          lastAdjustment = { transitionId: 'external-unplan', reason };
        },
        finishSave,
      };
      const weeklyWrites: WeeklyIntentMethods = {
        sendWeeklyTaskIntent(request, messageId) {
          sent.push({ request, messageId });
          return Promise.resolve({ state: 'accepted', ref });
        },
        async getWeeklyTaskSaveState(acceptedRef) {
          saveReads.push(acceptedRef);
          return saveState;
        },
        applyWeeklyTaskSave() {
          return Promise.resolve({ state: 'unknown', reason: 'proof' });
        },
      };
      Object.assign(window, {
        PluginAPI: {
          ...(fixture.activeTask && weeklyWrites),
          getTasks: () => Promise.resolve([task]),
          getArchivedTasks: () => Promise.resolve([]),
          selectTask: (id: string) => {
            opened.push(id);
            return Promise.resolve();
          },
          getAppState: () => Promise.resolve({ projects: {}, tags: {} }),
          listSyncedDataKeys: () => Promise.resolve([]),
          loadSyncedData: () => Promise.resolve(null),
          registerHook(hook: string, handler: EventListener) {
            hookEvents.addEventListener(hook, handler);
          },
          getWeeklyTaskOverview() {
            const pastCutoff = Date.now() >= fixture.cutoff;
            const firstAfterCutoff = pastCutoff && !hasReadPastCutoff;
            hasReadPastCutoff ||= pastCutoff;
            if (firstAfterCutoff && fixture.firstBoundaryResponse === 'error') {
              reads.push('read error');
              return Promise.reject(new Error('Temporary weekly overview read failure'));
            }
            const next =
              pastCutoff && !(firstAfterCutoff && fixture.firstBoundaryResponse === 'stale');
            reads.push(next ? 'new week' : 'old week');
            const startUtc = next ? fixture.cutoff : fixture.cutoff - fixture.weekMs;
            return Promise.resolve({
              version: 1,
              week: {
                startUtc,
                endUtc: startUtc + fixture.weekMs,
                endDate: next ? fixture.newEndDate : fixture.oldEndDate,
                zone: fixture.zone,
              },
              timeStatus: fixture.timeStatus,
              completeness: { active: true, young: true, old: true },
              writeAvailability,
              rows: [
                {
                  taskId: task.id,
                  source: 'active',
                  state,
                  deadlineDay: null,
                  deadlineWithTime: null,
                  priority: null,
                  cancellation:
                    state === 'cancelled'
                      ? { transitionId: 'host-cancellation', reason: 'Поставка отменена' }
                      : null,
                  lastAdjustment,
                  lastReturn: {
                    assignmentId: 'previous-plan',
                    endDate: fixture.returnDate,
                    endUtc: fixture.cutoff - fixture.weekMs,
                    zone: fixture.zone,
                    certainty: fixture.timeStatus === 'confirmed' ? 'confirmed' : 'provisional',
                    reason: fixture.returnReason,
                  },
                  lifecycleToken,
                  priorityToken: 'priority',
                  writeAvailability,
                  availableActions: fixture.activeTask ? fixture.activeActions[state] : [],
                },
              ],
            });
          },
        },
      });
      window.addEventListener('message', ({ data }) => {
        if (data?.type === 'PLUGIN_MESSAGE' && data.message.cmd === 'compatibility') {
          window.postMessage(
            { type: 'PLUGIN_MESSAGE_RESPONSE', messageId: data.messageId, result: null },
            location.origin,
          );
        }
      });
    },
    {
      cutoff,
      weekMs,
      zone,
      taskTitle,
      taskId,
      oldEndDate,
      newEndDate,
      returnDate,
      returnReason,
      timeStatus,
      firstBoundaryResponse,
      activeActions,
      activeTask,
    },
  );
  await page.addScriptTag({ content: bundle });
  if (!activeTask) await page.clock.runFor(250);

  const overview = page.getByRole('region', { name: 'Недельный обзор' });
  await expect(overview.getByText(oldEndDate)).toBeVisible();
  return overview;
}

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
