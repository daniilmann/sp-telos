import { expect, type Page } from '@playwright/test';
import type {
  AcceptedRef,
  WeeklyActionRow,
  WeeklyIntentMethods,
  WeeklyIntentReply,
  WeeklyIntentRequest,
  WeeklyReturnFact,
  WeeklySaveCandidate,
  WeeklyTaskSaveState,
  WeeklyWeek,
  WeeklyWriteAvailability,
} from '../../src/platform/weekly-task-api';
import {
  cutoff,
  neighborId,
  neighborTitle,
  oldEndDate,
  openOverview,
  taskId,
  taskTitle,
  weekMs,
  zone,
} from './weekly-task-overview.fixture';

export const currentWeek = { startUtc: cutoff - weekMs, endUtc: cutoff, endDate: oldEndDate, zone };
export const returned = {
  assignmentId: 'return-x',
  endDate: '2026-11-30',
  endUtc: currentWeek.startUtc,
  zone,
  certainty: 'confirmed',
} as const;
export const previousReturn = {
  assignmentId: 'return-y',
  endDate: '2026-11-23',
  endUtc: currentWeek.startUtc - weekMs,
  zone,
  certainty: 'confirmed',
} as const;
export const startToken = 'lifecycle-before-delivery';
export const laterToken = 'lifecycle-after-delivery';
export const neighborToken = 'neighbor-lifecycle';
export const neighborReturn = { ...previousReturn, reason: 'Ждём ответ поставщика' };

type Options = Readonly<{
  archived?: boolean;
  planned?: boolean;
  readOnly?: boolean;
  offersReason?: boolean;
  lastReturn?: WeeklyReturnFact;
  withNeighbor?: boolean;
}>;
type Intent = WeeklyIntentRequest['intent'];
type Operation = Readonly<{ intent: Intent; ref: AcceptedRef['ref']; current: () => boolean }>;
type SaveRead = Readonly<{ ref: AcceptedRef['ref']; value: WeeklyTaskSaveState }>;

declare global {
  interface Window {
    returnReasonHost: {
      readonly requests: { request: WeeklyIntentRequest; messageId: string }[];
      readonly accepted: AcceptedRef[];
      readonly saveReads: SaveRead[];
      confirmLastOperation(): void;
      deliverReturn(fact: WeeklyReturnFact | null): void;
    };
  }
}

async function installReturnReasonHost(page: Page, options: Options) {
  const activeState = options.planned ? 'planned' : 'backlog';
  const initialState: WeeklyActionRow['state'] = options.archived ? 'closed' : activeState;
  await page.evaluate(
    ({
      options,
      initialState,
      currentWeek,
      returned,
      startToken,
      laterToken,
      taskId,
      neighbor,
    }) => {
      const api = PluginAPI;
      const getTasks = api.getTasks.bind(api);
      const returns = new Map<string, WeeklyReturnFact | null>([
        [taskId, options.lastReturn ?? returned],
      ]);
      if (options.withNeighbor) returns.set(neighbor.id, neighbor.lastReturn);
      let lifecycleToken: string = startToken;
      let state: WeeklyActionRow['state'] = initialState;
      let lastAdjustment: { transitionId: string; reason: string } | null = null;
      const currentNotes = new Map<string, string>();
      let currentPlan: string | undefined;
      const operations = new Map<string, Operation>();
      const confirmed = new Map<string, number>();
      const requests: Window['returnReasonHost']['requests'] = [];
      const accepted: AcceptedRef[] = [];
      const saveReads: SaveRead[] = [];
      let candidate: { value: WeeklySaveCandidate; operation: Operation } | undefined;
      const writeAvailability: WeeklyWriteAvailability = options.readOnly
        ? { available: false, reason: 'writeDisabled' }
        : { available: true };

      function actions(id: string): WeeklyActionRow['availableActions'] {
        if (!writeAvailability.available) return [];
        const reason =
          returns.get(id) && options.offersReason !== false ? (['setReturnReason'] as const) : [];
        if (id !== taskId) return reason;
        if (state === 'backlog') return [...reason, 'plan'];
        if (state === 'planned') return [...reason, 'unplan'];
        return reason;
      }

      function validReason(reason: string) {
        return (
          reason.trim().length > 0 &&
          new TextEncoder().encode(JSON.stringify(reason)).length <= 4096
        );
      }

      function isCurrentWeek(week: WeeklyWeek) {
        return (
          week.startUtc === currentWeek.startUtc &&
          week.endUtc === currentWeek.endUtc &&
          week.endDate === currentWeek.endDate &&
          week.zone === currentWeek.zone
        );
      }

      function applyIntent(intent: Intent, opId: string): Operation['current'] {
        switch (intent.kind) {
          case 'setReturnReason': {
            const lastReturn = returns.get(intent.taskId);
            if (lastReturn?.assignmentId !== intent.assignmentId) throw new Error('staleTask');
            if (!validReason(intent.reason)) throw new Error('invalidInput');
            returns.set(intent.taskId, { ...lastReturn, reason: intent.reason });
            currentNotes.set(intent.taskId, opId);
            return () =>
              returns.get(intent.taskId)?.assignmentId === intent.assignmentId &&
              currentNotes.get(intent.taskId) === opId;
          }
          case 'plan':
            if (!isCurrentWeek(intent.week)) throw new Error('staleWeek');
            state = 'planned';
            currentPlan = opId;
            lifecycleToken = `planned-${opId}`;
            return () => state === 'planned' && currentPlan === opId;
          case 'unplan':
            if (!validReason(intent.reason)) throw new Error('invalidInput');
            state = 'backlog';
            lastAdjustment = { transitionId: opId, reason: intent.reason };
            lifecycleToken = `unplanned-${opId}`;
            return () => state === 'backlog' && lastAdjustment?.transitionId === opId;
          default:
            throw new Error('unsupportedFormat');
        }
      }

      function admit({ mode, intent }: WeeklyIntentRequest): WeeklyIntentReply {
        const prior = operations.get(intent.requestId);
        if (prior) {
          if (JSON.stringify(prior.intent) !== JSON.stringify(intent))
            throw new Error('requestIdConflict');
          return { state: 'accepted', ref: prior.ref };
        }
        if (mode === 'reconcile') return { state: 'unknown' } as const;
        if (
          !returns.has(intent.taskId) ||
          intent.expectedToken !== (intent.taskId === taskId ? lifecycleToken : neighbor.token) ||
          !actions(intent.taskId).includes(intent.kind)
        ) {
          throw new Error('staleTask');
        }
        const ref = { opId: crypto.randomUUID(), resultId: crypto.randomUUID() };
        const current = applyIntent(intent, ref.opId);
        operations.set(intent.requestId, { intent, ref, current });
        const response = { state: 'accepted', ref } as const;
        accepted.push(response);
        return response;
      }

      const methods: WeeklyIntentMethods = {
        sendWeeklyTaskIntent(request, messageId) {
          requests.push({ request, messageId });
          return Promise.resolve().then(() => admit(request));
        },
        getWeeklyTaskSaveState(ref) {
          candidate = undefined;
          const operation = [...operations.values()].find(
            ({ ref: stored }) => stored.opId === ref.opId && stored.resultId === ref.resultId,
          );
          let value: WeeklyTaskSaveState;
          if (!operation) value = { state: 'unknown', sync: 'ok' };
          else if (!operation.current()) value = { state: 'superseded', sync: 'ok' };
          else {
            const savedAt = confirmed.get(ref.opId);
            if (savedAt === undefined) value = { state: 'pending', sync: 'ok' };
            else {
              value = { state: 'saved', sync: 'ok', resultId: operation.ref.resultId, savedAt };
              candidate = { value, operation };
            }
          }
          saveReads.push({ ref, value });
          return Promise.resolve(value);
        },
        async applyWeeklyTaskSave(value, attempt) {
          const proof = candidate;
          candidate = undefined;
          if (proof?.value !== value) return { state: 'unknown', reason: 'proof' };
          if (!attempt.isCurrent()) return { state: 'unknown', reason: 'inactive' };
          if (!proof.operation.current()) return { state: 'superseded' };
          const { signal } = attempt;
          const probe = await attempt.prepare(signal);
          if (!probe) return { state: 'unknown', reason: 'inactive' };
          return new Promise((resolve) => {
            probe(
              signal,
              (draft) => {
                if (!attempt.isCurrent()) resolve({ state: 'unknown', reason: 'inactive' });
                else if (!proof.operation.current()) resolve({ state: 'superseded' });
                else if (
                  draft.kind === 'absent' ||
                  (draft.kind === 'matched' && draft.enqueueDelete())
                ) {
                  attempt.applySaved(value);
                  resolve({
                    state: 'saved',
                    draft: draft.kind === 'absent' ? 'absent' : 'deleteQueued',
                  });
                } else resolve({ state: 'unknown', reason: 'draftChanged' });
                return undefined;
              },
              () => {
                resolve({ state: 'unknown', reason: 'storage' });
                return undefined;
              },
            );
          });
        },
      };

      Object.assign(api, methods, {
        async getTasks() {
          if (options.archived) return [];
          const tasks = await getTasks();
          const [task] = tasks;
          if (!options.withNeighbor || !task) return tasks;
          return [...tasks, { ...task, id: neighbor.id, title: neighbor.title, isDone: false }];
        },
        getArchivedTasks: () => (options.archived ? getTasks() : Promise.resolve([])),
        getWeeklyTaskOverview() {
          const source: WeeklyActionRow['source'] = options.archived ? 'archive' : 'active';
          const row = {
            taskId,
            source,
            state,
            lifecycleToken,
            writeAvailability,
            availableActions: actions(taskId),
            deadlineDay: null,
            deadlineWithTime: null,
            priority: null,
            cancellation: null,
            lastAdjustment,
            lastReturn: returns.get(taskId) ?? null,
          };
          const rows = [row];
          if (options.withNeighbor) {
            rows.push({
              ...row,
              taskId: neighbor.id,
              source: 'active',
              state: 'backlog',
              lifecycleToken: neighbor.token,
              availableActions: actions(neighbor.id),
              lastAdjustment: null,
              lastReturn: returns.get(neighbor.id) ?? null,
            });
          }
          return Promise.resolve({
            version: 1,
            week: currentWeek,
            timeStatus: 'confirmed',
            completeness: { active: true, young: true, old: true },
            writeAvailability,
            rows,
          });
        },
      });
      window.returnReasonHost = {
        requests,
        accepted,
        saveReads,
        confirmLastOperation() {
          const last = accepted.at(-1);
          if (!last) throw new Error('No accepted weekly operation');
          confirmed.set(last.ref.opId, Date.now());
        },
        deliverReturn(fact) {
          returns.set(taskId, fact);
          lifecycleToken = laterToken;
          currentNotes.delete(taskId);
        },
      };
    },
    {
      options,
      initialState,
      currentWeek,
      returned,
      startToken,
      laterToken,
      taskId,
      neighbor: {
        id: neighborId,
        title: neighborTitle,
        token: neighborToken,
        lastReturn: neighborReturn,
      },
    },
  );
}

export async function openReturnReasonOverview(page: Page, options: Options = {}) {
  const overview = await openOverview(
    page,
    'confirmed',
    'fresh',
    {
      state: options.archived ? 'closed' : 'backlog',
      token: startToken,
    },
    (browser) => installReturnReasonHost(browser, options),
  );
  const row = overview.getByRole('listitem').filter({ hasText: taskTitle });
  await expect(row.getByText(taskTitle, { exact: true })).toBeVisible();
  return { overview, row };
}
