import { vi } from 'vitest';
import type { JournalFacade } from '../../src/app/journal-delivery';
import { createJournalEditor, type JournalEditor } from '../../src/app/journal-editor';
import { applyPlan, EMPTY_STATE } from '../../src/core/plan';
import { createDraftStore, type Draft } from '../../src/platform/draft-store';
import { createFakeDraftDatabase } from './fake-draft-database';
import { goalWrite, manualPlan } from './fake-facade';
import { createJournalHost } from './journal-editor-facade';

export const at = Date.UTC(2026, 10, 30, 9);
export const uuid = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const goal = goalWrite(1, 2);
export const link = `annual-goal:${uuid(1)}` as const;
export const text = 'Итог дня — проверить расчёты 📝';
export const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

export function fixture(initial = applyPlan(EMPTY_STATE, manualPlan(goal))) {
  const host = createJournalHost(initial);
  const database = createFakeDraftDatabase();
  let nextId = 100;
  const store = () => createDraftStore(database.factory);
  const editor = (facade: JournalFacade = host.facade, drafts = store()) =>
    createJournalEditor({
      facade,
      drafts,
      now: Date.now,
      newId: () => uuid(nextId++),
    });

  async function mutation() {
    await tick();
    const transaction = database.mutations.find(({ finished }) => !finished);
    if (!transaction) throw new Error('Expected an IndexedDB write');
    return transaction;
  }

  async function drain() {
    await tick();
    for (const transaction of database.mutations) {
      if (transaction.finished) continue;
      while (transaction.pendingKeys.length) {
        transaction.succeedRequest();
        await tick();
      }
      transaction.complete();
      await tick();
    }
  }

  async function open(key?: string, facade?: JournalFacade, drafts?: ReturnType<typeof store>) {
    const form = editor(facade, drafts);
    await form.open(key);
    return form;
  }

  async function save(form: JournalEditor) {
    const sending = form.save();
    await drain();
    await sending;
    await drain();
  }

  return {
    ...host,
    database,
    store,
    open,
    save,
    mutation,
    drain,
    disk: (key: string) => database.committedRows('sp-telos-drafts').get(key) as Draft | undefined,
    write: (index = 0) => host.facade.submit.mock.calls[index]![0].plan.writes[0]!,
  };
}

export const keyOf = (form: JournalEditor) => form.view().entry!.key;
