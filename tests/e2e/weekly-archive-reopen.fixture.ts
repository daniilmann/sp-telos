import type { Page } from '@playwright/test';
import type { Task } from '@super-productivity/plugin-api';
import type { Draft } from '../../src/platform/draft-store';
import type {
  AcceptedRef,
  WeeklyActionRow,
  WeeklyIntentMethods,
  WeeklyIntentRequest,
  WeeklySaveCandidate,
  WeeklyTaskSaveState,
} from '../../src/platform/weekly-task-api';
import {
  cutoff,
  openOverview,
  returnDate,
  returnReason,
  weekMs,
  zone,
} from './weekly-task-overview.fixture';

export const root = { id: 'R', title: 'Закрыть поставку' };
export const child = { id: 'S', title: 'Сверить накладную' };
export const kept = { id: 'K', title: 'Обновить адрес' };
export const neighbor = { id: 'N', title: 'Согласовать счёт' };
export const rootToken = 'archive-root';
export const returnFact = {
  assignmentId: 'original-assignment',
  endDate: returnDate,
  endUtc: cutoff - weekMs,
  zone,
  certainty: 'confirmed',
  reason: returnReason,
} as const;

interface Entry {
  task: Task;
  row: WeeklyActionRow;
  young: boolean;
  old: boolean;
  lastReturn: typeof returnFact | null;
}

interface Participant {
  taskId: string;
  parentId: string | null;
  state: WeeklyActionRow['state'];
  lastReturn: Entry['lastReturn'];
  active: 'set' | 'keep';
  young: 'remove' | 'keep';
  old: 'remove' | 'keep';
}

interface Preview {
  rootId: string;
  token: string;
  participantIds: string[];
  participants: Participant[];
}

interface Operation {
  intent: WeeklyIntentRequest['intent'];
  ref: AcceptedRef['ref'];
  result: Entry[];
}

interface Host {
  entries: Entry[];
  operations: Operation[];
  requests: {
    request: WeeklyIntentRequest;
    messageId: string;
    storedIntent: unknown;
    source: WeeklyActionRow['source'] | undefined;
  }[];
  previews: Preview[];
  reads: WeeklyActionRow[][];
}

declare global {
  interface Window {
    weeklyArchive: {
      snapshot(): Host;
      offerReceipt(): void;
      releaseReceipt(): void;
      readonly applications: number;
      rearchiveWithoutKeptChild(): void;
    };
  }
}

function entry(
  identity: Pick<Task, 'id' | 'title'>,
  source: WeeklyActionRow['source'],
  parentId?: string,
): Entry {
  const archived = source === 'archive';
  return {
    task: {
      ...identity,
      ...(parentId && { parentId }),
      projectId: null,
      isDone: archived,
      tagIds: [],
      subTaskIds: [],
      timeEstimate: 0,
      timeSpent: 0,
      created: cutoff - 3 * weekMs,
    },
    row: {
      taskId: identity.id,
      source,
      state: archived ? 'closed' : 'backlog',
      lifecycleToken: identity.id === root.id ? rootToken : `lifecycle-${identity.id}`,
      priorityToken: `priority-${identity.id}`,
      writeAvailability: { available: true },
      availableActions: archived ? ['reopen'] : ['plan', 'close', 'cancel'],
    },
    young: archived,
    old: identity.id === child.id,
    lastReturn: identity.id === root.id ? returnFact : null,
  };
}

function initialHost(tree: boolean): Host {
  const entries = [entry(root, 'archive')];
  if (tree) {
    entries[0]!.task.subTaskIds = [child.id, kept.id];
    entries.push(entry(child, 'archive', root.id), entry(kept, 'active', root.id));
    entries.push(entry(neighbor, 'active'));
  }
  return { entries, operations: [], requests: [], previews: [], reads: [] };
}

export function openArchive(
  page: Page,
  tree = false,
  snapshot = initialHost(tree),
  legacy = false,
) {
  return openOverview(
    page,
    'confirmed',
    'fresh',
    { state: 'closed', token: rootToken, ...(legacy && { priorityMode: 'legacy' }) },
    (browser) => installArchiveHost(browser, snapshot, legacy),
  );
}

function installArchiveHost(page: Page, snapshot: Host, legacy: boolean) {
  return page.evaluate(
    ({ host, legacyHost, rootId, keptId }) => {
      const tasks = (source: WeeklyActionRow['source']) =>
        host.entries.filter(({ row }) => row.source === source).map(({ task }) => task);
      Object.assign(PluginAPI, {
        getTasks: () => Promise.resolve(tasks('active')),
        getArchivedTasks: () => Promise.resolve(tasks('archive')),
      });
      if (legacyHost) {
        Reflect.deleteProperty(PluginAPI, 'sendWeeklyTaskIntent');
        Reflect.deleteProperty(PluginAPI, 'getWeeklyTaskSaveState');
        Reflect.deleteProperty(PluginAPI, 'applyWeeklyTaskSave');
        return;
      }

      const api = PluginAPI as typeof PluginAPI &
        WeeklyIntentMethods & {
          getWeeklyTaskOverview(query?: { restoreTaskId: string }): Promise<object>;
        };
      const readOverview = api.getWeeklyTaskOverview.bind(api);
      let receiptOffered = false;
      let applications = 0;
      let releaseReceipt!: () => void;
      const receipt = new Promise<void>((resolve) => {
        releaseReceipt = resolve;
      });
      let candidate: WeeklySaveCandidate | undefined;

      function preview(id: string): Preview | undefined {
        const parent = host.entries.find(({ task }) => task.id === id);
        if (!parent || parent.row.source !== 'archive') return;
        const members = host.entries.filter(
          ({ task }) =>
            task.id === id || (task.parentId === id && parent.task.subTaskIds.includes(task.id)),
        );
        const participants = members.map(
          ({ row, task, lastReturn, young, old }): Participant => ({
            taskId: task.id,
            parentId: task.parentId ?? null,
            state: row.source === 'archive' ? 'backlog' : row.state,
            lastReturn,
            active: row.source === 'archive' ? 'set' : 'keep',
            young: young ? 'remove' : 'keep',
            old: old ? 'remove' : 'keep',
          }),
        );
        return {
          rootId: id,
          token: ['restore', ...members.map(({ row }) => row.lifecycleToken)].join('.'),
          participantIds: participants.map(({ taskId }) => taskId),
          participants,
        };
      }

      async function readPersistedIntent(id: string): Promise<unknown> {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const open = indexedDB.open('sp-telos-drafts');
          open.onerror = () => {
            reject(open.error ?? new Error('Cannot open the weekly draft database'));
          };
          open.onsuccess = () => {
            resolve(open.result);
          };
        });
        try {
          return await new Promise((resolve, reject) => {
            const tx = db.transaction('drafts', 'readonly');
            const read: IDBRequest<Draft | undefined> = tx
              .objectStore('drafts')
              .get(`weekly:${id}`);
            tx.oncomplete = () => {
              resolve(read.result?.fields.intent);
            };
            tx.onabort = () => {
              reject(tx.error ?? new Error('Cannot read the weekly draft'));
            };
          });
        } finally {
          db.close();
        }
      }

      function isCurrentResult(operation: Operation): boolean {
        return operation.result.every((expected) => {
          const entry = host.entries.find(({ task }) => task.id === expected.task.id);
          return JSON.stringify(entry) === JSON.stringify(expected);
        });
      }

      const methods: WeeklyIntentMethods = {
        async sendWeeklyTaskIntent(request, messageId) {
          const { intent, mode } = request;
          const current = host.entries.find(({ row }) => row.taskId === intent.taskId);
          const storedIntent = await readPersistedIntent(intent.taskId);
          host.requests.push({ request, messageId, storedIntent, source: current?.row.source });
          const accepted = host.operations.find(
            ({ intent: stored }) => stored.requestId === intent.requestId,
          );
          if (accepted) {
            if (JSON.stringify(accepted.intent) !== JSON.stringify(intent))
              throw new Error('requestIdConflict');
            return { state: 'accepted', ref: accepted.ref };
          }
          if (mode === 'reconcile') return { state: 'unknown' };
          const shown = preview(intent.taskId);
          if (
            intent.kind !== 'reopen' ||
            !shown ||
            intent.expectedToken !== current?.row.lifecycleToken ||
            intent.restoreToken !== shown.token
          )
            throw new Error('staleTask');
          const revision = String(host.operations.length + 1);
          const ref = { opId: `restore-op-${revision}`, resultId: `restore-result-${revision}` };
          for (const participant of shown.participants) {
            const member = host.entries.find(({ task }) => task.id === participant.taskId)!;
            if (participant.active === 'set') {
              member.task.isDone = false;
              member.row = {
                ...member.row,
                source: 'active',
                state: participant.state,
                lifecycleToken: `restored-${participant.taskId}-${revision}`,
                availableActions: ['plan', 'close', 'cancel'],
              };
            }
            if (participant.young === 'remove') member.young = false;
            if (participant.old === 'remove') member.old = false;
          }
          host.operations.push({
            intent,
            ref,
            result: structuredClone(
              host.entries.filter(({ task }) => shown.participantIds.includes(task.id)),
            ),
          });
          return { state: 'accepted', ref };
        },
        getWeeklyTaskSaveState(ref): Promise<WeeklyTaskSaveState> {
          const operation = host.operations.find(
            ({ ref: stored }) => stored.opId === ref.opId && stored.resultId === ref.resultId,
          );
          if (!operation) return Promise.resolve({ state: 'unknown', sync: 'ok' });
          if (!isCurrentResult(operation))
            return Promise.resolve({ state: 'superseded', sync: 'ok' });
          if (!receiptOffered) return Promise.resolve({ state: 'pending', sync: 'ok' });
          candidate = { state: 'saved', sync: 'ok', resultId: ref.resultId, savedAt: Date.now() };
          return Promise.resolve(candidate);
        },
        async applyWeeklyTaskSave(saved, attempt) {
          if (saved !== candidate) return { state: 'unknown', reason: 'proof' };
          const operation = host.operations.find(({ ref }) => ref.resultId === saved.resultId);
          if (!operation) return { state: 'unknown', reason: 'proof' };
          candidate = undefined;
          applications++;
          await receipt;
          const { signal } = attempt;
          if (!attempt.isCurrent()) return { state: 'unknown', reason: 'inactive' };
          if (!isCurrentResult(operation)) return { state: 'superseded' };
          const probe = await attempt.prepare(signal);
          if (!probe) return { state: 'unknown', reason: 'inactive' };
          return new Promise((resolve) => {
            probe(
              signal,
              (draft) => {
                if (!attempt.isCurrent()) resolve({ state: 'unknown', reason: 'inactive' });
                else if (!isCurrentResult(operation)) resolve({ state: 'superseded' });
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
        async getWeeklyTaskOverview(query?: { restoreTaskId: string }) {
          const base = await readOverview();
          const rows = host.entries.map(({ row, lastReturn }) => ({
            ...row,
            lastReturn,
            deadlineDay: null,
            deadlineWithTime: null,
            priority: null,
            cancellation: null,
            lastAdjustment: null,
          }));
          host.reads.push(rows);
          if (!query?.restoreTaskId) return { ...base, rows };
          const shown = preview(query.restoreTaskId);
          if (shown) host.previews.push(shown);
          return {
            ...base,
            rows,
            restorePreview: shown
              ? { ok: true, value: shown }
              : { ok: false, error: 'missingTask' },
          };
        },
      });
      window.weeklyArchive = {
        snapshot: () => structuredClone(host),
        offerReceipt() {
          receiptOffered = true;
        },
        releaseReceipt,
        get applications() {
          return applications;
        },
        rearchiveWithoutKeptChild() {
          const parent = host.entries.find(({ task }) => task.id === rootId)!;
          const kept = host.entries.find(({ task }) => task.id === keptId)!;
          delete kept.task.parentId;
          parent.task.subTaskIds = parent.task.subTaskIds.filter((id) => id !== keptId);
          for (const member of host.entries.filter(
            ({ task }) => task.id === rootId || task.parentId === rootId,
          )) {
            member.task.isDone = true;
            member.young = true;
            member.row = {
              ...member.row,
              source: 'archive',
              state: 'closed',
              availableActions: ['reopen'],
              lifecycleToken: `new-archive-${member.task.id}`,
            };
          }
        },
      };
    },
    { host: snapshot, legacyHost: legacy, rootId: root.id, keptId: kept.id },
  );
}
