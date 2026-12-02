import { canonicalJson, isObject } from '../core/records';
import { matchesExactDraft, type Draft, type WeeklyDraftStore } from '../platform/draft-store';
import { newId, now } from '../platform/facade';
import { isReasonAction, type WeeklyReasonAction } from './weekly-task-command';

export interface WeeklyReasonInput {
  readonly id: string;
  readonly revision: string;
  readonly kind: WeeklyReasonAction;
  readonly expectedToken: string;
  readonly reason: string;
}

interface Form {
  input: WeeklyReasonInput;
  stored: Draft | undefined;
}

export const weeklyDraftPrefix = 'weekly:';

export function weeklyDraftKey(taskId: string): string {
  return weeklyDraftPrefix + taskId;
}

export function sameWeeklyInput(
  first: WeeklyReasonInput | undefined,
  second: WeeklyReasonInput | undefined,
): boolean {
  return canonicalJson(first) === canonicalJson(second);
}

export function weeklyReasonFromDraft(draft: Draft | undefined): WeeklyReasonInput | undefined {
  if (!draft) return;
  const { input, inputId, inputRevision, intent } = draft.fields;
  const reason = input ?? intent;
  if (
    isObject(reason) &&
    isReasonAction(reason.kind) &&
    typeof reason.expectedToken === 'string' &&
    typeof reason.reason === 'string'
  ) {
    const id = input !== undefined ? reason.id : inputId;
    const revision = input !== undefined ? reason.revision : inputRevision;
    if (typeof id === 'string' && id && typeof revision === 'string' && revision) {
      return {
        id,
        revision,
        kind: reason.kind,
        expectedToken: reason.expectedToken,
        reason: reason.reason,
      };
    }
  }
}

export function createWeeklyDraftWrites() {
  const tails = new Map<string, Promise<unknown>>();
  return function write<T>(taskId: string, work: () => Promise<T>): Promise<T> {
    const previous = tails.get(taskId);
    const next = previous ? previous.then(work, work) : work();
    tails.set(taskId, next);
    function release() {
      if (tails.get(taskId) === next) tails.delete(taskId);
    }
    void next.then(release, release);
    return next;
  };
}

export function createWeeklyReasonInputs(
  drafts: WeeklyDraftStore,
  write: ReturnType<typeof createWeeklyDraftWrites>,
  publish: (taskId: string, input: WeeklyReasonInput | undefined) => void,
  onCommit: (taskId: string, previous: Draft | undefined, next: Draft) => void,
  onWrite: (taskId: string, saved: boolean, stillEditing: boolean) => void,
) {
  const forms = new Map<string, Form>();

  function open(taskId: string, kind: WeeklyReasonAction, expectedToken: string, draft?: Draft) {
    const previous = forms.get(taskId);
    const stored = previous ? previous.stored : draft;
    const existing = [previous?.input, weeklyReasonFromDraft(stored)].find(
      (input) => input?.kind === kind,
    );
    const input = existing ?? { id: newId(), revision: newId(), kind, expectedToken, reason: '' };
    if (previous) previous.input = input;
    else forms.set(taskId, { input, stored });
    publish(taskId, input);
  }

  function edit(taskId: string, shown: WeeklyReasonInput, reason: string, draft?: Draft) {
    const form = forms.get(taskId) ?? { input: shown, stored: draft };
    if (form.input.id !== shown.id || form.input.reason === reason) return;
    const input = { ...form.input, revision: newId(), reason };
    form.input = input;
    forms.set(taskId, form);
    publish(taskId, input);
    return write(taskId, async () => {
      if (forms.get(taskId)?.input !== input) return;
      const key = weeklyDraftKey(taskId);
      await drafts.waitForWeeklyRemoval(key);
      const { failed, value } = await drafts.read(key);
      if (forms.get(taskId)?.input !== input) return;
      const replacement = {
        fields: { ...value?.fields, input },
        baseVer: input.expectedToken,
        at: now(),
      };
      const saved =
        !failed &&
        sameRecord(value, form.stored) &&
        (await drafts.claimWeekly(key, replacement, value));
      if (saved) {
        form.stored = replacement;
        onCommit(taskId, value, replacement);
      }
      onWrite(taskId, saved, forms.get(taskId)?.input === input);
    });
  }

  function committed(taskId: string, requested: WeeklyReasonInput, draft: Draft) {
    const stored = weeklyReasonFromDraft(draft);
    const form = forms.get(taskId);
    if (!form || !stored || form.input.id !== requested.id) return;
    form.stored = draft;
    if (form.input === requested && stored.expectedToken !== requested.expectedToken) {
      form.input = stored;
      publish(taskId, stored);
    }
  }

  function rebase(taskId: string, previous: Draft | undefined, next?: Draft) {
    const form = forms.get(taskId);
    if (form && sameRecord(form.stored, previous)) form.stored = next;
  }

  function removed(taskId: string, draft: Draft) {
    const previous = weeklyReasonFromDraft(draft);
    if (!previous) return;
    const form = forms.get(taskId);
    if (form && !sameWeeklyInput(form.input, previous)) return;
    forms.delete(taskId);
    publish(taskId, undefined);
  }

  return {
    open,
    edit,
    committed,
    rebase,
    removed,
    current: (taskId: string) => forms.get(taskId)?.input,
    canClaim(
      taskId: string,
      shown: WeeklyReasonInput,
      draft: Draft | undefined,
      displayed: Draft | undefined,
    ): boolean {
      const form = forms.get(taskId);
      return form
        ? sameWeeklyInput(form.input, shown) && sameRecord(form.stored, draft)
        : sameWeeklyInput(shown, weeklyReasonFromDraft(displayed)) && sameRecord(displayed, draft);
    },
  };
}

function sameRecord(first: Draft | undefined, second: Draft | undefined): boolean {
  return first === undefined ? second === undefined : matchesExactDraft(second, first);
}
