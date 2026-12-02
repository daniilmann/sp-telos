import { type Page } from '@playwright/test';
import { weeklyDraftKey } from '../../src/app/weekly-task-input';
import type { Draft } from '../../src/platform/draft-store';
import type {
  AcceptedRef,
  WeeklyActionRow,
  WeeklyIntentMethods,
  WeeklyIntentReply,
  WeeklyManualIntent,
  WeeklyPriority,
  WeeklyTaskSaveState,
} from '../../src/platform/weekly-task-api';
import {
  firstPriorityToken,
  neighborId,
  openOverview,
  taskId,
} from './weekly-task-overview.fixture';

type PriorityIntent = Extract<WeeklyManualIntent, { kind: 'setPriority' }>;
interface PriorityRow {
  priority: WeeklyPriority;
  lifecycleToken: string;
  priorityToken: string;
  currentOp?: string;
}
interface AcceptedOperation {
  intent: PriorityIntent;
  ref: AcceptedRef['ref'];
  savedAt?: number;
}
interface HostSnapshot {
  rows: Record<string, PriorityRow>;
  operations: AcceptedOperation[];
  rejected: PriorityIntent[];
}
interface ObservedSave {
  ref: AcceptedRef['ref'];
  state: WeeklyTaskSaveState;
}

declare global {
  interface Window {
    priorityFollowup: {
      snapshot(): HostSnapshot;
      revise(priority: WeeklyPriority, lifecycleToken: string, priorityToken: string): void;
      reviseOnSubmit(row: PriorityRow): void;
      confirm(opId: string, savedAt: number): void;
      interruptTokenRead(replacement?: PriorityRow): void;
      unknownOnNextSaveRead(): void;
      readonly interruptedReads: number;
      readonly saves: ObservedSave[];
    };
    priorityList: { readonly held: number; release(): void };
  }
}

export const initialLifecycle = 'active-lifecycle';
export const neighborLifecycle = 'neighbor-lifecycle';
export const neighborPriorityToken = 'neighbor-priority';

export function openPriorityFollowup(page: Page, snapshot?: HostSnapshot, holdList = false) {
  const initial: HostSnapshot = snapshot ?? {
    rows: {
      [taskId]: {
        priority: null,
        lifecycleToken: initialLifecycle,
        priorityToken: firstPriorityToken,
      },
      [neighborId]: {
        priority: null,
        lifecycleToken: neighborLifecycle,
        priorityToken: neighborPriorityToken,
      },
    },
    operations: [],
    rejected: [],
  };
  return openOverview(
    page,
    'confirmed',
    'fresh',
    { state: 'backlog', token: initialLifecycle, priorityMode: 'writable' },
    async (browser) => {
      await installPriorityHost(browser, initial);
      if (holdList) await holdDraftList(browser);
    },
  );
}

function installPriorityHost(page: Page, snapshot: HostSnapshot) {
  return page.evaluate(
    ({ host, primaryId, secondaryId }) => {
      type OverviewRow = WeeklyActionRow & { priority: WeeklyPriority };
      type Overview = { rows: OverviewRow[] };
      const api = PluginAPI as typeof PluginAPI &
        WeeklyIntentMethods & {
          getWeeklyTaskOverview(): Promise<Overview>;
        };
      const originalRead = api.getWeeklyTaskOverview.bind(api);
      const reviseOverview = window.weeklyPriorityHost.revise;
      const { sent } = window.weeklyActionHost;
      let candidate: ObservedSave | undefined;
      let beforeSubmit: PriorityRow | undefined;
      let interrupt: { replacement: PriorityRow | undefined } | undefined;
      let unknownRead = false;
      let interruptedReads = 0;
      const saves: ObservedSave[] = [];

      function publish() {
        const row = host.rows[primaryId];
        if (row) reviseOverview(row.priority, row.lifecycleToken, row.priorityToken);
      }

      function revise(row: PriorityRow) {
        host.rows[primaryId] = row;
        publish();
      }

      function operationFor(ref: AcceptedRef['ref']) {
        return host.operations.find(
          ({ ref: stored }) => stored.opId === ref.opId && stored.resultId === ref.resultId,
        );
      }

      function saveState(ref: AcceptedRef['ref']): WeeklyTaskSaveState {
        const operation = operationFor(ref);
        if (!operation) return { state: 'unknown', sync: 'ok' };
        const row = host.rows[operation.intent.taskId];
        if (row?.currentOp !== ref.opId) return { state: 'superseded', sync: 'ok' };
        if (operation.savedAt === undefined) return { state: 'pending', sync: 'ok' };
        return { state: 'saved', sync: 'ok', resultId: ref.resultId, savedAt: operation.savedAt };
      }

      function lookup(intent: PriorityIntent): Promise<WeeklyIntentReply> {
        const operation = host.operations.find(
          (entry) => entry.intent.requestId === intent.requestId,
        );
        const rejection = host.rejected.find((entry) => entry.requestId === intent.requestId);
        const known = operation?.intent ?? rejection;
        if (
          known &&
          (known.taskId !== intent.taskId ||
            known.expectedToken !== intent.expectedToken ||
            known.expectedPriorityToken !== intent.expectedPriorityToken ||
            known.priority !== intent.priority)
        ) {
          return Promise.reject(new Error('requestIdConflict'));
        }
        if (rejection) return Promise.reject(new Error('staleTask'));
        return Promise.resolve(
          operation ? { state: 'accepted', ref: operation.ref } : { state: 'unknown' },
        );
      }

      const methods: WeeklyIntentMethods = {
        async sendWeeklyTaskIntent(request, messageId) {
          sent.push({ request, messageId });
          const { intent, mode } = request;
          if (intent.kind !== 'setPriority') throw new Error('Expected a priority command');
          const known = await lookup(intent);
          if (mode === 'reconcile' || known.state === 'accepted') return known;
          if (beforeSubmit) {
            revise(beforeSubmit);
            beforeSubmit = undefined;
          }
          const row = host.rows[intent.taskId];
          if (
            intent.expectedToken !== row?.lifecycleToken ||
            intent.expectedPriorityToken !== row.priorityToken
          ) {
            host.rejected.push(intent);
            throw new Error('staleTask');
          }
          const revision = String(host.operations.length + 1);
          const ref = { opId: `priority-op-${revision}`, resultId: `priority-result-${revision}` };
          host.operations.push({ intent, ref });
          Object.assign(row, {
            priority: intent.priority,
            priorityToken: `priority-after-${revision}`,
            currentOp: ref.opId,
          });
          publish();
          return { state: 'accepted', ref };
        },
        getWeeklyTaskSaveState(ref) {
          const state = unknownRead ? ({ state: 'unknown', sync: 'ok' } as const) : saveState(ref);
          unknownRead = false;
          const observed = { ref, state };
          saves.push(observed);
          candidate = state.state === 'saved' ? observed : undefined;
          return Promise.resolve(state);
        },
        async applyWeeklyTaskSave(saved, attempt) {
          const slot = candidate;
          candidate = undefined;
          if (slot?.state !== saved) return { state: 'unknown', reason: 'proof' };
          const guard = new AbortController();
          const current = () => {
            const state = saveState(slot.ref);
            if (state.state === 'superseded') return { state: 'superseded' } as const;
            if (!attempt.isCurrent()) return { state: 'unknown', reason: 'inactive' } as const;
            if (state.state !== 'saved' || state.savedAt !== saved.savedAt) {
              return { state: 'unknown', reason: 'proof' } as const;
            }
          };
          const initial = current();
          if (initial) return initial;
          const probe = await attempt.prepare(guard.signal);
          if (!probe) return { state: 'unknown', reason: 'inactive' };
          return new Promise((resolve) => {
            probe(
              guard.signal,
              (draft) => {
                const error = current();
                if (error) resolve(error);
                else if (
                  draft.kind === 'absent' ||
                  (draft.kind === 'matched' && draft.enqueueDelete())
                ) {
                  attempt.applySaved(saved);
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

      Object.assign(api, methods, {
        async getWeeklyTaskOverview() {
          if (candidate && interrupt) {
            const { replacement } = interrupt;
            interrupt = undefined;
            interruptedReads++;
            if (replacement) revise(replacement);
            throw new Error('Temporary overview read failure after saved candidate');
          }
          const overview = await originalRead();
          return {
            ...overview,
            rows: overview.rows.map((row) => {
              const { priority, lifecycleToken, priorityToken } = host.rows[row.taskId] ?? row;
              return {
                ...row,
                priority,
                lifecycleToken,
                priorityToken,
                ...(row.taskId === secondaryId && {
                  availableActions: [...row.availableActions, 'setPriority'],
                }),
              };
            }),
          };
        },
      });

      window.priorityFollowup = {
        snapshot: () => structuredClone(host),
        revise(priority, lifecycleToken, priorityToken) {
          revise({ priority, lifecycleToken, priorityToken });
        },
        reviseOnSubmit(row) {
          beforeSubmit = row;
        },
        confirm(opId, savedAt) {
          const operation = host.operations.find(({ ref }) => ref.opId === opId);
          if (!operation) throw new Error(`Unknown priority operation: ${opId}`);
          operation.savedAt = savedAt;
        },
        interruptTokenRead(replacement) {
          interrupt = { replacement };
        },
        unknownOnNextSaveRead() {
          unknownRead = true;
        },
        get interruptedReads() {
          return interruptedReads;
        },
        saves,
      };
    },
    { host: snapshot, primaryId: taskId, secondaryId: neighborId },
  );
}

function holdDraftList(page: Page) {
  return page.evaluate(() => {
    const getAllKeys = IDBObjectStore.prototype.getAllKeys;
    const completions: IDBTransaction[] = [];
    let holding = true;
    window.priorityList = {
      get held() {
        return completions.length;
      },
      release() {
        holding = false;
        IDBObjectStore.prototype.getAllKeys = getAllKeys;
        for (const transaction of completions.splice(0))
          transaction.dispatchEvent(new Event('complete'));
      },
    };
    IDBObjectStore.prototype.getAllKeys = function (this: IDBObjectStore, ...args) {
      const request = getAllKeys.apply(this, args);
      if (this.name === 'drafts') {
        // The native transaction finishes. Reads and writes of individual keys remain available.
        this.transaction.addEventListener(
          'complete',
          (event) => {
            if (!holding) return;
            event.stopImmediatePropagation();
            completions.push(this.transaction);
          },
          { once: true },
        );
      }
      return request;
    };
  });
}

export function storedPriorityIntent(page: Page, id = taskId) {
  return page.evaluate(
    (key) =>
      new Promise<unknown>((resolve, reject) => {
        const open = indexedDB.open('sp-telos-drafts');
        open.onerror = () => {
          reject(open.error ?? new Error('Failed to open the weekly draft database'));
        };
        open.onsuccess = () => {
          const database = open.result;
          const request: IDBRequest<Draft | undefined> = database
            .transaction('drafts', 'readonly')
            .objectStore('drafts')
            .get(key);
          database.close();
          request.onsuccess = () => {
            resolve(request.result?.fields.intent);
          };
          request.onerror = () => {
            reject(request.error ?? new Error('Failed to read the weekly draft'));
          };
        };
      }),
    weeklyDraftKey(id),
  );
}
