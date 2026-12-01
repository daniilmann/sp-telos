import type { ReadSnapshot } from '../platform/facade';
import type { JournalRejectCode } from './journal-apply';
import {
  matchesJournalEffect,
  startJournalTransfer,
  watchJournalReceipt,
  type JournalEffect,
  type JournalFacade,
  type JournalPlan,
  type JournalTransfer,
} from './journal-delivery';
import type { createJournalForms, JournalForm } from './journal-forms';
import {
  baseChanged,
  blankText,
  journalLive,
  journalPlan,
  journalTarget,
  localFailure,
  memoryOnly,
  referenceMissing,
  syncPaused,
  validateJournalPlan,
  wipeChanged,
  type JournalAccess,
  type JournalDraft,
  type JournalFields,
} from './journal-model';
import type { SaveStatus } from './save-status';

const EDIT_INTERVAL_MS = 2000;

export interface JournalRead {
  readonly state: ReadSnapshot;
  readonly wipe: string | undefined;
  readonly availability: JournalAccess;
  readonly stamp: number;
}

interface Deletion {
  readonly ver: string;
  readonly draft: JournalDraft | undefined;
}

export interface JournalSession extends JournalForm {
  due?: number | undefined;
  preparingDue?: number | undefined;
  lastSent?: number;
  lastApplied?: JournalEffect;
  preparing?: Promise<void> | undefined;
  attempt?: JournalTransfer | undefined;
  stopReceipt?: (() => void) | undefined;
  deletion?: Deletion | undefined;
  manual?: boolean | undefined;
  rejected?: boolean;
  referenceRejected?: boolean;
  reloadDraft?: boolean;
  delivery: SaveStatus;
}

interface Dependencies {
  readonly forms: ReturnType<typeof createJournalForms>;
  readonly facade: JournalFacade;
  readonly now: () => number;
  readonly newId: () => string;
  readonly read: (key: string) => Promise<JournalRead>;
  readonly access: () => JournalAccess;
  readonly selected: () => JournalSession | undefined;
  readonly owns: (form: JournalSession) => boolean;
  readonly mayPrepare: (form: JournalSession) => boolean;
  readonly paused: () => boolean;
  readonly onChange: () => void;
  readonly refresh: () => Promise<void>;
  readonly refreshDrafts: () => Promise<void>;
  readonly afterDelete: (form: JournalSession) => void;
}

export function createJournalAutosave({
  forms,
  facade,
  now,
  newId,
  read,
  access,
  selected,
  owns: isOwned,
  mayPrepare,
  paused,
  onChange,
  refresh,
  refreshDrafts,
  afterDelete,
}: Dependencies) {
  let timer: ReturnType<typeof setTimeout> | undefined;

  function persist(form: JournalSession, draft: JournalDraft) {
    forms.write(form, draft, access());
    onChange();
    if (form.memory) return;
    void forms.flush(form, draft).then(onChange);
  }

  function input(fields: JournalFields) {
    const form = selected();
    if (!form) return;
    stopReceipt(form);
    form.delivery = { state: 'changed' };
    form.delivered = false;
    form.message = fields.text.trim() ? undefined : blankText;
    persist(form, forms.edit(form, fields));
    const at = now();
    const next = (form.lastSent ?? -Infinity) + EDIT_INTERVAL_MS;
    if (fields.text.trim()) {
      form.due ??= form.preparingDue ?? (next > at ? next : at + EDIT_INTERVAL_MS);
    } else {
      form.due = undefined;
      form.preparingDue = undefined;
    }
    schedule();
  }

  function schedule() {
    clearTimeout(timer);
    const form = selected();
    if (paused() || !form || form.attempt || form.preparing) return;
    const manual = form.manual;
    if (
      !manual &&
      (form.due === undefined ||
        form.rejected ||
        form.conflict ||
        form.issue ||
        access() !== 'ready')
    )
      return;
    const due = Math.max(
      manual ? now() : (form.due ?? now()),
      (form.lastSent ?? -Infinity) + EDIT_INTERVAL_MS,
    );
    timer = setTimeout(
      () => {
        void run(form, Boolean(manual));
      },
      Math.max(0, due - now()),
    );
  }

  function stopReceipt(form: JournalSession) {
    form.stopReceipt?.();
    form.stopReceipt = undefined;
  }

  function run(form: JournalSession, explicit: boolean, deletion?: Deletion): Promise<void> {
    if (form.preparing) return form.preparing;
    if (form.attempt || !mayPrepare(form)) return Promise.resolve();
    if (!deletion && now() < (form.lastSent ?? -Infinity) + EDIT_INTERVAL_MS) {
      if (explicit) form.manual = true;
      schedule();
      return Promise.resolve();
    }
    takeDue(form);
    form.manual = undefined;
    form.deletion = deletion;
    const pending = prepare(form, explicit, deletion)
      .catch(() => {
        form.message = 'Не удалось подготовить сохранение дневника.';
      })
      .finally(() => {
        form.preparing = undefined;
        form.preparingDue = undefined;
        if (!form.attempt) form.deletion = undefined;
        onChange();
        schedule();
      });
    form.preparing = pending;
    onChange();
    return pending;
  }

  function takeDue(form: JournalSession) {
    form.preparingDue = form.due ?? form.preparingDue;
    form.due = undefined;
  }

  async function prepare(form: JournalSession, explicit: boolean, deletion?: Deletion) {
    const fresh = await read(form.key);
    if (!canPrepare(form, explicit, fresh)) return;
    const live = journalLive(fresh.state, form.key);
    if (deletion && live?.ver !== deletion.ver) {
      form.message = baseChanged;
      return;
    }
    const draft = deletion ? undefined : form.draft;
    if (!deletion && !draft) return;
    takeDue(form);
    if (matchesJournalEffect(form.lastApplied, fresh, draft)) {
      form.message = undefined;
      form.rejected = false;
      form.referenceRejected = false;
      form.delivery = { state: 'changed' };
      return;
    }

    const createdAt = live?.createdAt ?? form.createdAt ?? now();
    const plan = journalPlan(form.key, draft, createdAt, deletion?.ver ?? form.base, now(), newId);
    const error = validateJournalPlan(fresh.state, plan);
    if (error) {
      form.message = error;
      return;
    }
    if (draft && !(await forms.fixDate(form, draft, createdAt, () => mayPrepare(form)))) return;
    const intended = form.draft;
    if (!(await forms.flush(form, intended))) return;
    if (
      draft &&
      (!intended ||
        draft.intentId !== intended.intentId ||
        !(await forms.verifyDraft(form, intended)))
    )
      return;
    if (!mayPrepare(form) || form.draft !== (deletion ? deletion.draft : intended)) return;
    const expectedWipe = deletion ? fresh.wipe : intended?.expectedWipe;
    if (expectedWipe === undefined) return;
    await submit(
      form,
      plan,
      expectedWipe,
      explicit,
      Boolean(deletion),
      deletion ? deletion.draft : intended,
    );
  }

  function canPrepare(form: JournalSession, explicit: boolean, fresh: JournalRead) {
    if (!mayPrepare(form) || (!explicit && form.rejected)) return false;
    if (fresh.availability !== 'memory' && form.memory && form.draft) persist(form, form.draft);
    const issue = forms.observe(form, fresh.state, fresh.wipe);
    if (issue || fresh.availability !== 'ready') {
      form.message = issue ?? (fresh.availability === 'memory' ? memoryOnly : syncPaused);
      if (!explicit && form.draft) form.due ??= form.preparingDue ?? now();
      return false;
    }
    if (form.deletion) return !form.conflict;
    if (!form.draft || form.conflict) return false;
    if (!form.draft.fields.text.trim()) {
      form.message = blankText;
      return false;
    }
    if (explicit && form.draft.expectedWipe !== fresh.wipe && fresh.wipe !== undefined)
      persist(form, { ...form.draft, expectedWipe: fresh.wipe });
    if (form.draft.expectedWipe === undefined || form.draft.expectedWipe !== fresh.wipe) {
      form.message = wipeChanged;
      return false;
    }
    return true;
  }

  async function submit(
    form: JournalSession,
    plan: JournalPlan,
    expectedWipe: string,
    explicit: boolean,
    deletion: boolean,
    sent: JournalDraft | undefined,
  ) {
    const version = journalTarget({ entries: { [form.key]: plan.write.value } }, form.key);
    if (!version) return;
    stopReceipt(form);
    const transfer = startJournalTransfer(
      facade,
      now,
      version.ver,
      {
        cmd: 'apply',
        plan: plan.plan,
        expectedWipe,
        paceEditing: true,
        ...(explicit && { forceSync: true }),
      },
      plan.write,
      {
        accepted: (attempt) => {
          if (owns(form, attempt)) {
            form.lastApplied = { write: plan.write, wipe: expectedWipe };
            void accepted(form, attempt, plan, sent, deletion).catch(() => {
              if (owns(form, attempt)) form.attempt = form.deletion = undefined;
              form.message = localFailure;
              onChange();
            });
          }
        },
        rejected: (attempt, code) => {
          if (owns(form, attempt)) rejected(form, code, deletion);
        },
        unsettled: (attempt, pending, applying) => {
          if (!owns(form, attempt)) return;
          form.delivery = { state: pending ? 'pending' : 'unknown' };
          form.message = applying
            ? 'Запись ещё выполняется. Ввод остаётся в черновике.'
            : undefined;
          onChange();
        },
      },
    );
    form.preparingDue = undefined;
    form.attempt = transfer;
    form.lastSent = now();
    form.rejected = false;
    form.referenceRejected = false;
    form.message = undefined;
    form.delivery = { state: 'pending' };
    onChange();
    await transfer.completion;
  }

  function owns(form: JournalSession, attempt: JournalTransfer) {
    return form.attempt === attempt && isOwned(form);
  }

  function rejected(form: JournalSession, code: JournalRejectCode, deletion: boolean) {
    form.attempt = undefined;
    form.deletion = undefined;
    form.rejected = !deletion;
    form.referenceRejected = code === 'reference-precondition';
    form.delivery = { state: 'retry' };
    form.message = form.referenceRejected
      ? referenceMissing
      : 'Запись не принята. Обновите данные и повторите действие.';
    onChange();
  }

  async function accepted(
    form: JournalSession,
    attempt: JournalTransfer,
    plan: JournalPlan,
    sent: JournalDraft | undefined,
    deletion: boolean,
  ) {
    form.base = attempt.address.ver;
    form.observed = journalLive({ entries: { [form.key]: plan.write.value } }, form.key);
    form.conflict = undefined;
    await forms.advanceBase(form, plan.write.base, () => owns(form, attempt));
    if (!owns(form, attempt)) return;
    form.attempt = undefined;
    form.deletion = undefined;
    const current = form.draft;
    form.delivered = current?.intentId === sent?.intentId;
    if (form.delivered) {
      form.due = undefined;
      form.stopReceipt = watchJournalReceipt(facade, attempt.address, plan, now, (status) => {
        if (!isOwned(form) || (!form.stopReceipt && status.state !== 'pending')) return;
        form.delivery = status;
        onChange();
        if (status.state === 'saved' && current?.baseVer === attempt.address.ver) {
          void forms
            .confirm(form, current, () => isOwned(form) && form.delivery === status)
            .then(refreshDrafts);
        }
      });
    }
    if (deletion) afterDelete(form);
    onChange();
    schedule();
    void refresh();
  }

  async function save() {
    const form = selected();
    if (!form) return;
    if (form.attempt) {
      await form.attempt.check();
      return;
    }
    if (form.delivered && form.due === undefined && !form.rejected) {
      await refresh();
      return;
    }
    await run(form, true);
  }

  function canDelete(form: JournalSession) {
    return (
      mayPrepare(form) &&
      form.observed !== undefined &&
      !form.issue &&
      !form.conflict &&
      access() === 'ready' &&
      !form.preparing &&
      !form.attempt
    );
  }

  return {
    input,
    save,
    schedule,
    stopReceipt,
    persist,
    pause() {
      clearTimeout(timer);
    },
    removeEntry: async () => {
      const form = selected();
      if (!form?.observed || !canDelete(form)) return;
      await run(form, true, { ver: form.observed.ver, draft: form.draft });
    },
    saveWithoutNewLink: async () => {
      const form = selected();
      if (!form?.draft || !form.referenceRejected) return;
      input({ text: form.draft.fields.text, link: form.observed?.link });
      await save();
    },
    canDelete,
    canRetry(form: JournalSession) {
      return Boolean(
        form.rejected ||
        form.attempt?.isUnsettled() ||
        (form.draft && (form.local === 'failed' || (!form.delivered && form.due === undefined))),
      );
    },
  };
}
