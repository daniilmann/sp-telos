import { matchesWipeDraft } from './draft-wipe';
import { EMPTY_STATE } from '../core/plan';
import { isRecordKeyOfKind, JOURNAL_ENTRY_PREFIX } from '../core/records';
import type { Draft, DraftStore } from '../platform/draft-store';
import type { ReadSnapshot } from '../platform/facade';
import type { LeaveChoice } from './commands';
import { createJournalAutosave, type JournalSession, type JournalRead } from './journal-autosave';
import type { JournalFacade } from './journal-delivery';
import {
  incompleteSnapshot,
  journalRowsFrom,
  localFailure,
  memoryOnly,
  wipeChanged,
  type JournalAccess,
  type JournalDraft,
} from './journal-model';
import { createJournalForms, journalFormMessage } from './journal-forms';

const leaveChoices: readonly LeaveChoice[] = ['retry', 'stay', 'discard'];

interface Options {
  readonly facade: JournalFacade;
  readonly drafts: DraftStore;
  readonly now: () => number;
  readonly newId: () => string;
  readonly onChange?: () => void;
  readonly readAccess?: () => Promise<JournalAccess>;
  readonly wipeBlocks?: (expected: string | undefined) => boolean;
}

export function createJournalEditor({
  facade,
  drafts,
  now,
  newId,
  readAccess,
  wipeBlocks,
  onChange,
}: Options) {
  const sessions = new Map<string, JournalSession>();
  const forms = createJournalForms(drafts, facade, now, newId);
  let snapshot: ReadSnapshot = EMPTY_STATE;
  let entries = journalRowsFrom(snapshot);
  let latestWipe: string | undefined;
  let resolving = false;
  let listed: Awaited<ReturnType<typeof forms.list>> = { rows: [], failed: false };
  let selected: JournalSession | undefined;
  let access: JournalAccess = readAccess ? 'memory' : 'ready';
  let checkingAccess = false;
  let opening = false;
  let leaving = false;
  let exitPrompt = false;
  let closed = false;
  let loaded = false;
  let selection = 0;
  let readNumber = 0;
  let displayed = 0;
  let draftRead = 0;
  const autosave = createJournalAutosave({
    forms,
    facade,
    now,
    newId,
    read,
    access: () => access,
    selected: () => selected,
    owns: (form) => !closed && sessions.get(form.key) === form,
    mayPrepare: (form) => !closed && !leaving && selected === form && !wipeBlocks?.(form.wipe),
    paused: () => leaving || exitPrompt,
    onChange: changed,
    refresh,
    refreshDrafts,
    afterDelete(form) {
      if (selected === form && !form.draft && !leaving) selected = undefined;
    },
  });

  function changed() {
    if (!closed) onChange?.();
  }

  async function read(key?: string): Promise<JournalRead> {
    const stamp = ++readNumber;
    const [state, wipe, availability] = await Promise.all([
      facade.read(key ? [key] : []).catch(() => ({
        entries: {},
        journalIncomplete: true as const,
        readOnlyReason: incompleteSnapshot,
      })),
      facade.readWipe().catch(() => undefined),
      readAccess?.().catch((): JournalAccess => 'memory') ?? ('ready' as const),
    ]);
    if (!closed && stamp >= displayed) {
      displayed = stamp;
      snapshot = state;
      entries = journalRowsFrom(state);
      if (latestWipe !== wipe) {
        for (const form of sessions.values()) {
          form.manual = form.due = form.preparingDue = undefined;
          if (!form.attempt && !form.preparing) form.deletion = undefined;
        }
      }
      latestWipe = wipe;
      access = availability;
      loaded = true;
      changed();
    }
    return { state, wipe, availability, stamp };
  }

  async function refresh() {
    const form = selected;
    const requested = selection;
    const fresh = await read(form?.key);
    if (closed || fresh.stamp !== displayed) return;
    if (form && selected === form && selection === requested && !leaving) {
      forms.observe(form, fresh.state, fresh.wipe, Boolean(form.attempt));
      if (fresh.availability !== 'memory' && form.memory && form.draft)
        autosave.persist(form, form.draft);
      if (form.message === memoryOnly && !form.memory) form.message = undefined;
      void form.attempt?.check();
      autosave.schedule();
    }
    await refreshDrafts();
  }

  async function refreshDrafts() {
    const requested = ++draftRead;
    const result = await forms.list(access);
    if (closed || requested !== draftRead) return;
    listed = result;
    changed();
  }

  async function open(key?: string) {
    const target = key ?? JOURNAL_ENTRY_PREFIX + newId();
    if (!isRecordKeyOfKind(target, 'journal-entry') || closed) return;
    const requested = ++selection;
    if (selected && !(await leave())) return;
    if (isObsolete(requested)) return;
    if (!key) {
      select({ ...forms.blank(target, latestWipe), delivery: { state: 'changed' } });
      await refresh();
      return;
    }
    opening = true;
    changed();
    const fresh = await read(target);
    const existing = sessions.get(target);
    const loadedDraft =
      !existing || existing.reloadDraft
        ? await forms.load(target, fresh.state, fresh.wipe, fresh.availability)
        : undefined;
    if (isObsolete(requested)) return;
    const form: JournalSession = existing ?? {
      ...(loadedDraft ?? forms.blank(target, fresh.wipe)),
      delivery: { state: 'changed' },
    };
    if (existing && loadedDraft) {
      Object.assign(form, loadedDraft);
      form.reloadDraft = false;
    }
    forms.observe(form, fresh.state, fresh.wipe, Boolean(form.attempt));
    select(form);
    await refreshDrafts();
  }

  function select(form: JournalSession) {
    sessions.set(form.key, form);
    selected = form;
    opening = false;
    changed();
    autosave.schedule();
  }

  function isObsolete(requested: number) {
    return closed || requested !== selection;
  }

  async function leave(choice?: LeaveChoice) {
    if (choice === 'stay') {
      exitPrompt = false;
      changed();
      autosave.schedule();
      return false;
    }
    const form = selected;
    if (!form) {
      if (opening) {
        ++selection;
        opening = false;
        changed();
      }
      return true;
    }
    if (leaving) return false;
    leaving = true;
    autosave.pause();
    let allowed = choice === 'discard' || form.memory;
    if (!allowed) {
      let settled: JournalDraft | undefined;
      do {
        settled = form.draft;
        allowed = await forms.flush(form, settled);
      } while (form.draft !== settled && selected === form && !closed);
    } else if (choice === 'discard') {
      if (form.draft) drafts.abandon(form.key, form.draft.intentId);
      resetDraft(form);
      // Reopening must not revive preparation waiting on a read or local flush.
      if (form.preparing && !form.attempt)
        sessions.set(form.key, {
          ...form,
          reloadDraft: true,
          preparing: undefined,
          deletion: undefined,
        });
      else form.reloadDraft = true;
      listed = { ...listed, rows: listed.rows.filter(({ key }) => key !== form.key) };
    }
    leaving = false;
    if (closed || selected !== form) return false;
    exitPrompt = !allowed;
    if (allowed) {
      form.manual = undefined;
      if (!form.attempt) form.deletion = undefined;
      selected = undefined;
      void refreshDrafts();
    } else form.message = form.memory ? memoryOnly : localFailure;
    changed();
    return allowed;
  }

  async function discard(key: string) {
    const form = sessions.get(key);
    const current = form?.draft;
    const applicable = () => !closed && (!form || form.draft === current);
    const removed = form?.memory || (await forms.discard(key, current, applicable));
    if (closed) return;
    if (removed && applicable() && form) {
      resetDraft(form);
      if (selected === form && !form.observed) selected = undefined;
      if (form.attempt === undefined && selected !== form) sessions.delete(key);
    }
    if (!removed && selected?.key === key) selected.message = 'Не удалось удалить черновик.';
    await refreshDrafts();
    if (!removed) listed = { ...listed, failed: true };
    changed();
  }

  function resetDraft(form: JournalSession) {
    autosave.stopReceipt(form);
    form.draft = undefined;
    form.local = 'idle';
    form.memory = false;
    form.due = undefined;
    form.preparingDue = undefined;
    form.rejected = false;
    form.manual = undefined;
    form.referenceRejected = false;
    form.delivered = false;
    form.delivery = { state: 'changed' };
    form.base = form.observed?.ver ?? 'absent';
    form.createdAt = form.observed?.createdAt;
    form.conflict = undefined;
    form.message = undefined;
  }

  async function resolveConflict(choice: 'saved' | 'apply' | 'restore') {
    if (resolving) return;
    resolving = true;
    try {
      await applyConflictChoice(choice);
    } catch {
      if (selected) selected.message = 'Не удалось разрешить конфликт черновика.';
    } finally {
      resolving = false;
      changed();
    }
  }

  async function applyConflictChoice(choice: 'saved' | 'apply' | 'restore') {
    const form = selected;
    const draft = form?.draft;
    if (!form || !draft || form.attempt || wipeBlocks?.(form.wipe)) return;
    const fresh = await read(form.key);
    const applicable = () => !closed && selected === form && form.draft === draft;
    if (!applicable() || wipeBlocks?.(fresh.wipe)) return;
    if (forms.observe(form, fresh.state, fresh.wipe) || !form.conflict) return;
    if (choice === 'saved') {
      if (form.conflict === 'changed') await discard(form.key);
    } else if (
      choice === 'apply' &&
      form.conflict === 'changed' &&
      form.observed &&
      fresh.wipe !== undefined
    ) {
      form.base = form.observed.ver;
      form.createdAt = form.observed.createdAt;
      form.conflict = undefined;
      autosave.input(draft.fields);
      await autosave.save();
    } else if (
      choice === 'restore' &&
      form.conflict === 'missing' &&
      fresh.wipe !== undefined &&
      access !== 'memory'
    ) {
      const recovered = await forms.recover(form, draft, fresh.wipe, applicable);
      if (!applicable()) return;
      if (!recovered) {
        form.message = 'Не удалось завершить восстановление черновика.';
        await refreshDrafts();
        return;
      }
      selected = undefined;
      if (recovered.removed) sessions.delete(form.key);
      await open(recovered.key);
      if (!recovered.removed) {
        const restored = sessions.get(recovered.key);
        if (restored)
          restored.message = 'Новый черновик создан. Исходный черновик остался в списке.';
        changed();
      }
    }
  }

  return {
    open,
    refresh,
    async checkAccess(probe: (access: Exclude<JournalAccess, 'ready'>) => Promise<boolean>) {
      const form = selected;
      const requested = selection;
      const stamp = readNumber;
      const current = () => !isObsolete(requested) && !leaving && !exitPrompt && selected === form;
      if (checkingAccess || !form || access === 'ready' || stamp !== displayed || !current())
        return;
      checkingAccess = true;
      try {
        if ((await probe(access)) && stamp === readNumber && current()) await refresh();
      } finally {
        checkingAccess = false;
      }
    },
    refreshDrafts,
    input: autosave.input,
    save: autosave.save,
    retry: autosave.save,
    leave,
    discard,
    resolveConflict,
    removeEntry: autosave.removeEntry,
    saveWithoutNewLink: autosave.saveWithoutNewLink,
    protectsDraft(key: string) {
      const session = sessions.get(key);
      return Boolean(session?.draft && (session.memory || session.local === 'failed'));
    },
    forgetWipedDraft(key: string, removed: Draft) {
      listed = { ...listed, rows: listed.rows.filter((row) => row.key !== key) };
      ++draftRead;
      const session = sessions.get(key);
      if (session?.draft && matchesWipeDraft(session.draft, removed)) {
        session.draft = undefined;
        session.due = undefined;
        session.preparingDue = undefined;
        session.local = 'idle';
        if (!session.attempt && !session.preparing) {
          autosave.stopReceipt(session);
          sessions.delete(key);
          if (selected === session) selected = undefined;
        }
      }
      changed();
    },
    close() {
      closed = true;
      autosave.pause();
      for (const form of sessions.values()) {
        autosave.stopReceipt(form);
        form.attempt?.close();
      }
      sessions.clear();
    },
    view() {
      const form = selected;
      const conflict = form?.issue ? undefined : form?.conflict;
      const canDelete = form && autosave.canDelete(form);
      return {
        entry: form && forms.viewEntry(form),
        entries,
        drafts: forms.draftRows(listed.rows, sessions.values()),
        local: form?.local ?? ('idle' as const),
        delivery: form?.delivery ?? { state: 'changed' as const },
        delivered: form?.delivered ?? false,
        transferring: Boolean(form?.attempt),
        message: form && journalFormMessage(form, access),
        access,
        snapshot,
        loaded,
        opening,
        incomplete: snapshot.journalIncomplete,
        readOnly:
          snapshot.readOnlyReason ?? (loaded && latestWipe === undefined ? wipeChanged : undefined),
        draftListFailed: listed.failed,
        leaveChoices: exitPrompt ? leaveChoices : undefined,
        conflict,
        savedEntry: conflict === 'changed' ? form?.observed : undefined,
        canDelete: canDelete ?? false,
        deleting: Boolean(form?.deletion),
        canSaveText: form?.referenceRejected ?? false,
        canRetry: form ? autosave.canRetry(form) : false,
      };
    },
  };
}

export type JournalEditor = ReturnType<typeof createJournalEditor>;
export type JournalViewState = ReturnType<JournalEditor['view']>;
