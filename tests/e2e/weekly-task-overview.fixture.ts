import { expect, type Page } from '@playwright/test';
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
export const zone = 'Europe/Moscow';
export const cutoff = Date.parse('2026-12-06T21:00:00Z');
const initialTime = cutoff - 5_000;
export const weekMs = 7 * 24 * 60 * 60 * 1_000;
export const oldEndDate = '2026-12-07';
export const newEndDate = '2026-12-14';
export const returnDate = '2026-11-30';
export const returnReason = 'Сдвинулся срок поставки';
export const taskTitle = 'Сверить список';
export const taskId = 'check-list';
export const uncertain = /предварительн|неопредел[её]н|не\s*подтвержд/iu;

type TimeStatus = 'confirmed' | 'localEstimate' | 'crossesWeekBoundary';
type BoundaryResponse = 'fresh' | 'stale' | 'error';
type ReadResult = 'old week' | 'new week' | 'read error';
type ActiveTask = { state: WeeklyState; token: string; missing?: boolean };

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
      setRowVisible(visible: boolean): void;
      reviseRow(token: string, reason: string): void;
      finishSave(confirmed?: boolean): void;
    };
  }
}

let bundle: string;
export async function buildOverview() {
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
}

export async function openOverview(
  page: Page,
  timeStatus: TimeStatus = 'confirmed',
  firstBoundaryResponse: BoundaryResponse = 'fresh',
  activeTask?: ActiveTask,
  beforeLoad?: (page: Page) => Promise<void>,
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
      let rowVisible = fixture.activeTask?.missing !== true;
      let lifecycleToken = fixture.activeTask?.token ?? 'lifecycle';
      let lastAdjustment: { transitionId: string; reason: string } | null = null;
      const writeAvailability = fixture.activeTask
        ? ({ available: true } as const)
        : ({ available: false, reason: 'writeDisabled' } as const);
      const sent: Window['weeklyActionHost']['sent'] = [];
      const opened: string[] = [];
      const saveReads: AcceptedRef['ref'][] = [];
      const ref = { opId: 'host-op', resultId: 'host-result' };
      let finishSave!: (confirmed?: boolean) => void;
      const saveState = new Promise<WeeklyTaskSaveState>((resolve) => {
        finishSave = (confirmed = false) => {
          resolve(
            confirmed
              ? { state: 'saved', sync: 'ok', resultId: ref.resultId, savedAt: Date.now() }
              : { state: 'superseded', sync: 'ok' },
          );
        };
      });
      window.weeklyActionHost = {
        sent,
        opened,
        saveReads,
        setRowVisible(visible) {
          rowVisible = visible;
        },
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
        async applyWeeklyTaskSave(candidate, attempt) {
          const guard = new AbortController();
          if ((await saveState) !== candidate || !attempt.isCurrent())
            return { state: 'unknown', reason: 'proof' };
          const probe = await attempt.prepare(guard.signal);
          if (!probe) return { state: 'unknown', reason: 'inactive' };
          return new Promise((resolve) => {
            probe(
              guard.signal,
              (draft) => {
                if (
                  draft.kind === 'absent' ||
                  (draft.kind === 'matched' && draft.enqueueDelete())
                ) {
                  attempt.applySaved(candidate);
                  resolve({
                    state: 'saved',
                    draft: draft.kind === 'absent' ? 'absent' : 'deleteQueued',
                  });
                } else resolve({ state: 'unknown', reason: 'draftChanged' });
                guard.abort();
                return undefined;
              },
              () => {
                resolve({ state: 'unknown', reason: 'storage' });
                guard.abort();
                return undefined;
              },
            );
          });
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
              rows: rowVisible
                ? [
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
                  ]
                : [],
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
  await beforeLoad?.(page);
  await page.addScriptTag({ content: bundle });
  if (!activeTask) await page.clock.runFor(250);

  const overview = page.getByRole('region', { name: 'Недельный обзор' });
  await expect(overview.getByText(oldEndDate)).toBeVisible();
  return overview;
}
