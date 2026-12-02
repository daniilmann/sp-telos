import type { Page } from '@playwright/test';
import type { Task } from '@super-productivity/plugin-api';
import type { Draft } from '../../src/platform/draft-store';
import type {
  AcceptedRef,
  WeeklyActionRow,
  WeeklyReturnFact,
  WeeklyIntentMethods,
  WeeklyIntentRequest,
  WeeklyRestoreParticipant,
  WeeklyRestorePreview,
  WeeklyRestorePreviewResult,
  WeeklySaveCandidate,
  WeeklyTaskSaveState,
} from '../../src/platform/weekly-task-api';

export interface Entry {
  task: Task;
  row: WeeklyActionRow;
  young: boolean;
  old: boolean;
  lastReturn: WeeklyReturnFact | null;
  assignment?: WeeklyReturnFact & { endUtc: number };
  oldVersion?: Pick<Task, 'title'> & { lifecycleToken: string };
}

interface Operation {
  intent: WeeklyIntentRequest['intent'];
  ref: AcceptedRef['ref'];
  result: Entry[];
}

export interface Host {
  entries: Entry[];
  operations: Operation[];
  requests: {
    request: WeeklyIntentRequest;
    messageId: string;
    storedIntent: unknown;
    source: WeeklyActionRow['source'] | undefined;
  }[];
  rejections: ('ambiguousRestore' | 'staleTask')[];
  previews: WeeklyRestorePreview[];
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
      renameArchiveChild(title: string, copies: 'young' | 'both'): void;
      holdNextSubmit(): void;
      releaseSubmit(): void;
    };
  }
}

export function installArchiveHost(
  page: Page,
  host: Host,
  legacyHost: boolean,
  ids: { rootId: string; childId: string; keptId: string },
) {
  return page.evaluate(
    ({ host, legacyHost, rootId, childId, keptId }) => {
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
      let heldSubmit: Promise<void> | undefined;
      let releaseSubmit: (() => void) | undefined;

      function project({ row, assignment, lastReturn }: Entry) {
        if (!assignment) return { ...row, lastReturn };
        const ended = Date.now() >= assignment.endUtc;
        return {
          ...row,
          state: ended ? ('backlog' as const) : ('planned' as const),
          lastReturn: ended ? assignment : lastReturn,
        };
      }

      function preview(id: string): WeeklyRestorePreviewResult {
        const parent = host.entries.find(({ task }) => task.id === id);
        if (!parent || parent.row.source !== 'archive') return { ok: false, error: 'missingTask' };
        const members = host.entries.filter(
          ({ task }) =>
            task.id === id || (task.parentId === id && parent.task.subTaskIds.includes(task.id)),
        );
        if (
          members.some(
            ({ task, row, young, old, oldVersion }) =>
              young &&
              old &&
              oldVersion &&
              (task.title !== oldVersion.title || row.lifecycleToken !== oldVersion.lifecycleToken),
          )
        ) {
          return { ok: false, error: 'ambiguousRestore' };
        }
        const participants = members.map((entry): WeeklyRestoreParticipant => {
          const { row, task, young, old } = entry;
          return {
            taskId: task.id,
            parentId: task.parentId ?? null,
            state: row.source === 'archive' ? 'backlog' : row.state,
            lastReturn: project(entry).lastReturn,
            active: row.source === 'archive' ? 'set' : 'keep',
            young: young ? 'remove' : 'keep',
            old: old ? 'remove' : 'keep',
          };
        });
        return {
          ok: true,
          value: {
            rootId: id,
            token: ['restore', ...members.map(({ row }) => row.lifecycleToken)].join('.'),
            participantIds: participants.map(({ taskId }) => taskId),
            participants,
          },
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
          const submission = heldSubmit;
          heldSubmit = undefined;
          await submission;
          const result = preview(intent.taskId);
          if (!result.ok && result.error === 'ambiguousRestore') {
            host.rejections.push(result.error);
            throw new Error(result.error);
          }
          if (
            intent.kind !== 'reopen' ||
            !result.ok ||
            intent.expectedToken !== current?.row.lifecycleToken ||
            intent.restoreToken !== result.value.token
          ) {
            host.rejections.push('staleTask');
            throw new Error('staleTask');
          }
          const shown = result.value;
          const revision = String(host.operations.length + 1);
          const ref = { opId: `restore-op-${revision}`, resultId: `restore-result-${revision}` };
          for (const participant of shown.participants) {
            const member = host.entries.find(({ task }) => task.id === participant.taskId)!;
            if (participant.active === 'set') {
              member.task.isDone = false;
              member.lastReturn = participant.lastReturn;
              delete member.assignment;
              member.row = {
                ...member.row,
                source: 'active',
                state: participant.state,
                lifecycleToken: `restored-${participant.taskId}-${revision}`,
                availableActions: ['plan', 'close', 'cancel'],
              };
            }
            if (participant.young === 'remove') member.young = false;
            if (participant.old === 'remove') {
              member.old = false;
              delete member.oldVersion;
            }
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
          const rows = host.entries.map((entry) => ({
            ...project(entry),
            deadlineDay: null,
            deadlineWithTime: null,
            priority: null,
            cancellation: null,
            lastAdjustment: null,
          }));
          host.reads.push(rows);
          if (!query?.restoreTaskId) return { ...base, rows };
          const shown = preview(query.restoreTaskId);
          if (shown.ok) host.previews.push(shown.value);
          return { ...base, rows, restorePreview: shown };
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
        renameArchiveChild(title, copies) {
          const member = host.entries.find(({ task }) => task.id === childId)!;
          if (copies === 'young' && member.old) {
            member.oldVersion ??= {
              title: member.task.title,
              lifecycleToken: member.row.lifecycleToken,
            };
          } else delete member.oldVersion;
          member.task.title = title;
          member.row = { ...member.row, lifecycleToken: `${member.row.lifecycleToken}-edited` };
        },
        holdNextSubmit() {
          heldSubmit = new Promise((resolve) => {
            releaseSubmit = resolve;
          });
        },
        releaseSubmit() {
          releaseSubmit?.();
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
    { host, legacyHost, ...ids },
  );
}
