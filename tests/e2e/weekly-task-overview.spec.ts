import { expect, test, type Page } from '@playwright/test';
import type { Task } from '@super-productivity/plugin-api';
import { build } from 'esbuild';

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
const uncertain = /предварительн|неопредел[её]н|не\s*подтвержд/iu;

type TimeStatus = 'confirmed' | 'localEstimate' | 'crossesWeekBoundary';
type BoundaryResponse = 'fresh' | 'stale' | 'error';
type ReadResult = 'old week' | 'new week' | 'read error';

declare global {
  interface Window {
    weeklyOverviewReads: ReadResult[];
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
) {
  await page.clock.install({ time: initialTime - 1_000 });
  await page.clock.pauseAt(initialTime);
  await page.route('**/*', (route) =>
    route.request().url() === `${origin}/`
      ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' })
      : route.abort(),
  );
  await page.goto(origin);
  await page.evaluate(
    (fixture) => {
      const task: Task = {
        id: 'check-list',
        title: fixture.taskTitle,
        projectId: null,
        isDone: false,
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
      const writeAvailability = { available: false, reason: 'writeDisabled' } as const;
      Object.assign(window, {
        PluginAPI: {
          getTasks: () => Promise.resolve([task]),
          getArchivedTasks: () => Promise.resolve([]),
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
                  state: 'backlog',
                  deadlineDay: null,
                  deadlineWithTime: null,
                  priority: null,
                  cancellation: null,
                  lastAdjustment: null,
                  lastReturn: {
                    assignmentId: 'previous-plan',
                    endDate: fixture.returnDate,
                    endUtc: fixture.cutoff - fixture.weekMs,
                    zone: fixture.zone,
                    certainty: fixture.timeStatus === 'confirmed' ? 'confirmed' : 'provisional',
                    reason: fixture.returnReason,
                  },
                  lifecycleToken: 'lifecycle',
                  priorityToken: 'priority',
                  writeAvailability,
                  availableActions: [],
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
      oldEndDate,
      newEndDate,
      returnDate,
      returnReason,
      timeStatus,
      firstBoundaryResponse,
    },
  );
  await page.addScriptTag({ content: bundle });
  await page.clock.runFor(250);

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
