import { isRecordKeyOfKind, JOURNAL_ENTRY_PREFIX } from '../core/records';
import { sameDraft, type DraftStore } from '../platform/draft-store';
import { removeConfirmedDraft, type ReadSnapshot } from '../platform/facade';
import type { JournalFacade } from './journal-delivery';
import {
  baseChanged,
  baseMissing,
  journalDraft,
  journalLive,
  journalReadIssue,
  journalTarget,
  localFailure,
  memoryOnly,
  wipeChanged,
  type JournalAccess,
  type JournalDraft,
  type JournalFields,
} from './journal-model';

export interface JournalForm {
  readonly key: string;
  draft: JournalDraft | undefined;
  observed: ReturnType<typeof journalLive>;
  base: string;
  wipe: string | undefined;
  createdAt: number | undefined;
  conflict: 'changed' | 'missing' | undefined;
  issue: string | undefined;
  message: string | undefined;
  local: 'idle' | 'pending' | 'committed' | 'failed';
  memory: boolean;
  delivered?: boolean;
}

export function createJournalForms(
  drafts: DraftStore,
  facade: JournalFacade,
  now: () => number,
  newId: () => string,
) {
  function observe(
    form: JournalForm,
    state: ReadSnapshot,
    wipe: string | undefined,
    inFlight = false,
  ) {
    form.wipe = wipe;
    const target = journalTarget(state, form.key);
    const previousIssue = form.issue;
    form.issue = journalReadIssue(state, form.key);
    if (!form.issue && wipe === undefined) form.issue = wipeChanged;
    if (!form.issue && form.message === previousIssue) form.message = undefined;
    if (form.issue || inFlight) return form.issue;
    const live = journalLive(state, form.key);
    form.observed = live;
    if (!form.draft && live) {
      form.base = live.ver;
      form.createdAt = live.createdAt;
    }
    form.conflict = live && live.ver !== form.base ? 'changed' : undefined;
    if ((target && 'deleted' in target) || (!live && form.base !== 'absent'))
      form.conflict = 'missing';
    return undefined;
  }

  function edit(form: JournalForm, { text, link }: JournalFields): JournalDraft {
    const expectedWipe = form.draft ? form.draft.expectedWipe : form.wipe;
    return {
      at: now(),
      baseVer: form.base,
      intentId: newId(),
      ...(expectedWipe !== undefined && { expectedWipe }),
      fields: {
        text,
        ...(link && { link }),
        ...(form.createdAt !== undefined && { createdAt: form.createdAt }),
      },
    };
  }

  function write(form: JournalForm, draft: JournalDraft, access: JournalAccess) {
    form.draft = draft;
    form.memory = access === 'memory';
    form.local = form.memory ? 'failed' : 'pending';
    if (!form.memory) drafts.write(form.key, draft);
  }

  async function flush(form: JournalForm, expected = form.draft) {
    if (form.memory) return false;
    const result = await drafts.flush();
    if (expected && form.draft === expected) {
      form.local = result.ok ? 'committed' : 'failed';
    }
    return result.ok;
  }

  async function replace(
    form: JournalForm,
    original: JournalDraft,
    updated: JournalDraft,
    applicable: () => boolean,
  ) {
    if (!(await flush(form, original)) || form.draft !== original || !applicable()) return false;
    const stored = await drafts.read(form.key);
    if (stored.failed || form.draft !== original || !applicable()) return false;
    if (
      sameDraft(stored.value, updated) &&
      stored.value?.at === updated.at &&
      stored.value.expectedWipe === updated.expectedWipe
    ) {
      form.draft = updated;
      return true;
    }
    const replacement = drafts.markObserved(
      form.key,
      original,
      updated.baseVer,
      () => form.draft === original && applicable(),
      updated.fields,
    );
    if (!replacement || !(await flush(form, original))) return false;
    if (form.draft !== original || !applicable()) return false;
    if (replacement.state !== 'updated') {
      form.local = 'failed';
      form.message = 'Черновик изменился. Проверьте его перед повтором.';
      return false;
    }
    form.draft = updated;
    return true;
  }

  async function verifyDraft(form: JournalForm, draft: JournalDraft) {
    const stored = await drafts.read(form.key);
    if (form.draft !== draft) return false;
    if (!stored.failed && sameDraft(stored.value, draft) && stored.value?.at === draft.at)
      return true;
    form.local = 'failed';
    form.message = 'Не удалось подтвердить фиксацию текущего черновика.';
    return false;
  }

  function blank(key: string, wipe: string | undefined): JournalForm {
    return {
      key,
      wipe,
      draft: undefined,
      observed: undefined,
      base: 'absent',
      createdAt: undefined,
      local: 'idle',
      message: undefined,
      conflict: undefined,
      issue: undefined,
      memory: false,
    };
  }

  return {
    observe,
    blank,
    verifyDraft,
    edit,
    write,
    flush,
    viewEntry(form: JournalForm) {
      const fields = form.draft?.fields ?? form.observed;
      return {
        key: form.key,
        text: fields?.text ?? '',
        link: fields?.link,
        createdAt: form.createdAt,
      };
    },
    draftRows(
      listed: readonly ({ key: string } & JournalDraft['fields'])[],
      forms: Iterable<JournalForm>,
    ) {
      const rows = new Map(listed.map((row) => [row.key, row]));
      for (const form of forms) {
        if (form.draft) rows.set(form.key, { key: form.key, ...form.draft.fields });
      }
      return [...rows.values()];
    },
    async load(
      key: string,
      snapshot: ReadSnapshot,
      wipe: string | undefined,
      access: JournalAccess,
    ): Promise<JournalForm> {
      const observed = journalLive(snapshot, key);
      const read =
        access === 'memory' ? { failed: false, value: undefined } : await drafts.read(key);
      const draft = journalDraft(read.value);
      const failed = read.failed || (read.value !== undefined && !draft);
      const form: JournalForm = {
        key,
        observed,
        draft,
        wipe,
        base: draft?.baseVer ?? observed?.ver ?? 'absent',
        createdAt: draft?.fields.createdAt ?? observed?.createdAt,
        local: draft ? 'committed' : 'idle',
        message: failed ? 'Не удалось прочитать черновик.' : undefined,
        conflict: undefined,
        issue: undefined,
        memory: false,
      };
      if (failed) form.local = 'failed';
      observe(form, snapshot, wipe);
      return form;
    },
    async list(access: JournalAccess) {
      if (access === 'memory') return { rows: [], failed: false };
      const listed = await drafts.list();
      const reads = await Promise.all(
        listed.keys
          .filter((key) => isRecordKeyOfKind(key, 'journal-entry'))
          .map(async (key) => ({ key, ...(await drafts.read(key)) })),
      );
      const rows = reads.flatMap(({ key, value }) => {
        const draft = journalDraft(value);
        return draft ? [{ key, ...draft.fields }] : [];
      });
      return {
        rows,
        failed:
          listed.failed ||
          reads.some(({ failed, value }) => failed || (value && !journalDraft(value))),
      };
    },
    async fixDate(
      form: JournalForm,
      draft: JournalDraft,
      createdAt: number,
      applicable: () => boolean,
    ) {
      form.createdAt = createdAt;
      if (draft.fields.createdAt === createdAt) return true;
      return replace(form, draft, { ...draft, fields: { ...draft.fields, createdAt } }, applicable);
    },
    async advanceBase(form: JournalForm, from: string, applicable: () => boolean) {
      while (applicable() && form.draft && form.draft.baseVer === from) {
        const draft = form.draft;
        await replace(form, draft, { ...draft, baseVer: form.base }, applicable);
        if (form.draft === draft) return;
      }
    },
    async confirm(form: JournalForm, draft: JournalDraft, applicable: () => boolean) {
      const current = () => form.draft === draft && applicable();
      if (!current()) return;
      const result = await removeConfirmedDraft(drafts, form.key, draft, current);
      if (!current()) return;
      if (result === 'removed') {
        form.draft = undefined;
        form.local = 'idle';
      } else if (result === 'write-failed' || result === 'remove-failed') {
        form.message = 'Не удалось удалить подтверждённый черновик.';
      }
    },
    async discard(key: string, expected: JournalDraft | undefined, applicable: () => boolean) {
      const read = await drafts.read(key);
      const current = expected ?? journalDraft(read.value);
      if (!current || !applicable() || !sameDraft(read.value, current)) return false;
      if (read.failed) {
        drafts.remove(key);
        return (await drafts.flush()).ok;
      }
      return (await removeConfirmedDraft(drafts, key, current, applicable)) === 'removed';
    },
    async recover(form: JournalForm, draft: JournalDraft, wipe: string, applicable: () => boolean) {
      const key = JOURNAL_ENTRY_PREFIX + newId();
      const snapshot = await facade.read([key]);
      if (!applicable() || journalReadIssue(snapshot, key) || snapshot.entries[key] !== undefined)
        return;
      const recovered: JournalDraft = {
        ...draft,
        intentId: newId(),
        at: now(),
        baseVer: 'absent',
        expectedWipe: wipe,
        fields: { text: draft.fields.text, ...(draft.fields.link && { link: draft.fields.link }) },
      };
      if (!(await drafts.claim(key, recovered))) return;
      const removed =
        applicable() &&
        (await removeConfirmedDraft(drafts, form.key, draft, applicable)) === 'removed';
      return { key, removed };
    },
  };
}

export function journalFormMessage(form: JournalForm, access: JournalAccess) {
  if (form.memory) return memoryOnly;
  return (
    form.message ??
    form.issue ??
    (form.conflict === 'changed' ? baseChanged : undefined) ??
    (form.conflict === 'missing' ? baseMissing : undefined) ??
    (form.local === 'failed' && form.draft ? localFailure : undefined) ??
    (access === 'memory' ? memoryOnly : undefined)
  );
}
